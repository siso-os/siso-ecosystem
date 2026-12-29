// SPDX-License-Identifier: MIT
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { maskCode } from '../../cachelint/index.ts';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { lexJs } from '../../scan/scan.api.ts';
import { scanSuite } from '../scan-suite.ts';
import { hasSlowRustLinker } from './rust-linker.ts';
import { git, pct, quantile } from './stats.ts';

function escapeRx(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matrixEntryCount(job: string): number {
  const lines = job.split(/\r?\n/);
  const matIdx = lines.findIndex((l) => /^\s+matrix:\s*$/.test(l));
  if (matIdx < 0) return 0;
  const matIndent = (lines[matIdx] ?? '').length - (lines[matIdx] ?? '').trimStart().length;
  const body: string[] = [];
  for (let i = matIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;
    const ind = line.length - line.trimStart().length;
    if (ind <= matIndent) break;
    body.push(line);
  }
  if (!body.length) return 0;
  const keyIndent = (body[0] ?? '').length - (body[0] ?? '').trimStart().length;
  let includeCount = 0;
  const dimSizes: number[] = [];
  let i = 0;
  while (i < body.length) {
    const line = body[i] ?? '';
    const ind = line.length - line.trimStart().length;
    const m = /^\s*([\w-]+):\s*(.*)$/.exec(line);
    if (ind !== keyIndent || !m) {
      i += 1;
      continue;
    }
    const key = m[1] ?? '';
    const val = (m[2] ?? '').trim();
    i += 1;
    let items = 0;
    if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      items = inner ? inner.split(',').filter((x) => x.trim().length > 0).length : 0;
    } else {
      let itemIndent = -1;
      while (i < body.length) {
        const sub = body[i] ?? '';
        const subInd = sub.length - sub.trimStart().length;
        if (subInd <= keyIndent) break;
        if (/^\s*-\s/.test(sub)) {
          if (itemIndent < 0) itemIndent = subInd;
          if (subInd === itemIndent) items += 1;
        }
        i += 1;
      }
    }
    if (key === 'include') includeCount += items;
    else if (key !== 'exclude' && items > 0) dimSizes.push(items);
  }
  const product = dimSizes.length > 0 ? dimSizes.reduce((a, b) => a * b, 1) : 0;
  return product > 0 ? Math.max(product, includeCount) : includeCount;
}

function hasDeadCacheSave(job: string): boolean {
  const beforeSteps = job.split(/^\s+steps:\s*$/m)[0] ?? job;
  const jobIf = /^\s+if:\s*(.+)$/m.exec(beforeSteps)?.[1]?.trim() ?? '';
  if (!jobIf) return false;
  const excludesPush =
    /github\.event_name\s*!=\s*['"]push['"]/.test(jobIf) ||
    (/github\.event_name\s*==\s*['"](?:pull_request|pull_request_target|merge_group)['"]/.test(jobIf) &&
      !/github\.event_name\s*==\s*['"](?:push|schedule|workflow_dispatch)['"]/.test(jobIf));
  if (!excludesPush) return false;
  const stepsPart = job.split(/^\s+steps:\s*$/m)[1] ?? '';
  if (!stepsPart) return false;
  const stepBlocks = stepsPart.split(/\n(?=\s*-\s)/);
  return stepBlocks.some(
    (step) =>
      /\buses:\s*['"]?actions\/cache\/save@/i.test(step) &&
      /\bif:[^\n]*(?:refs\/heads\/main|github\.event_name\s*==\s*['"]push['"])/.test(step),
  );
}

function hasEphemeralCargoTarget(full: string): boolean {
  const ephemeral = /\bCARGO_TARGET_DIR\s*[:=]\s*['"]?(?:\$\{?RUNNER_TEMP\}?|\$\{\{\s*runner\.temp\s*\}\}|\/tmp\b)/.test(full);
  if (!ephemeral) return false;
  if (!/\bcargo\s+(?:test|nextest|build|check|clippy|run)\b/.test(full)) return false;
  if (/Swatinem\/rust-cache/i.test(full)) return false;
  const cacheSteps = full.split(/\n(?=\s*-\s)/).filter((s) => /\buses:\s*['"]?actions\/cache(?:\/save)?@/i.test(s));
  return !cacheSteps.some((s) => /\bpath:[\s\S]*(?:CARGO_TARGET_DIR|RUNNER_TEMP|runner\.temp|\/tmp|target\b)/i.test(s));
}

function hasWholeWorkflowDiffGate(full: string, file: string): boolean {
  const joined = full.replace(/\\\r?\n/g, ' ');
  if (!/\bgit\s+diff\b/.test(joined)) return false;
  const ownFile = new RegExp(`\\bgit\\s+diff\\b[^\\n]*\\.github/workflows/${escapeRx(file)}\\b`);
  if (ownFile.test(joined)) return true;
  if (/\bgit\s+diff\b[^\n]*--quiet[^\n]*\.github\/workflows\/(?:\s|$|['"])/.test(joined)) return true;
  if (/\bgit\s+diff\b[^\n]*--name-only/.test(joined) && /\.github\/workflows\//.test(joined)) return true;
  return false;
}

function hasRunnerTierPollution(job: string): boolean {
  const timeout = Number(/^\s+timeout-minutes:\s*['"]?(\d+)\b/m.exec(job)?.[1] ?? '0');
  if (!Number.isFinite(timeout) || timeout < 20) return false;
  return /^\s+runs-on:[^\n]*(?:CHECKS_RUNS_ON|\b[\w-]+-lite\b)/im.test(job);
}

/** The events that start a workflow, or none where `on:` cannot be read. */
function triggers(src: string): string[] {
  const on = /^(?:on|'on'|"on"):(.*(?:\n(?:[ \t-].*)?)*)/m.exec(src)?.[1] ?? '';
  const [head = '', ...rest] = on.split('\n');
  const body = rest.filter((line) => line.trim());
  const column = body[0]?.search(/\S/) ?? 0;
  const outer = body.filter((line) => line.search(/\S/) <= column).map((line) => line.replace(/^\s*-\s/, '').replace(/:.*$/, ''));
  return [head, ...outer].flatMap((line) => line.split(/[\s[\],'"]+/)).filter(Boolean);
}

/** True when only a clock or a person starts the workflow. Anything this cannot read counts as landing work. */
function startsOffLanding(src: string): boolean {
  const events = triggers(src);
  return events.length > 0 && events.every((event) => event === 'schedule' || event === 'workflow_dispatch');
}

/** `workflow/takes-the-machines` (packages/teeth/required-names.ts) holds every workflow no landing waits for to two machines, and such a limit
 *  says so beside itself. The workflow that earns `fast` or `certified` is the landing itself, so there the note excuses nothing.
 *  Counts the low limits that have no such excuse. */
function unexcusedLimits(text: string, src: string): number {
  if (startsOffLanding(src)) return 0;
  const earnsRequired = /^\s+(?:(?:fast|certified):\s*$|name:\s*['"]?(?:fast|certified)['"]?\s*$)/im.test(src);
  return [...text.matchAll(/\bmax-parallel:\s*['"]?[12]\b['"]?(.*)$/gm)]
    .filter((limit) => earnsRequired || !/^\s+# landings wait for the same\b/.test(limit[1] ?? '')).length;
}

function hasLowMaxParallel(job: string, src: string): boolean {
  return /^\s+runs-on:[^\n]*ubuntu-/im.test(job) && matrixEntryCount(job) >= 4 && unexcusedLimits(job, src) > 0;
}

function jobRules({ full, job }: { full: string; job: string }, file: string, src: string, repo: string) {
  const cache = /actions\/cache|cache:\s*['"]?\w|cache-hit/.test(full);
  const legacy = [
    [/\btsc\b/, /tsgo|--incremental/],
    [/\beslint\b/, /oxlint|biome/],
    [/\bpip3? install/, /\buv\b/],
    [/\b(?:flake8|black)\b/, /\bruff\b/],
    [/cargo test/, /nextest/],
  ] as const;
  const nodeCheck = /\b(?:node\s+|(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:test|check|lint|verify|ci)\b|siso-ci|bedrock-ci)/.test(full);
  const flags = {
    GHA_UNCACHED_APT_OR_TOOL_INSTALL: !cache && /apt(?:-get)?\s+(?:-\w+\s+)*install|curl[^|\n]*\|\s*(?:tar|bash|sh)\b/.test(full),
    GHA_FULL_GIT_FETCH: /fetch-depth:\s*['"]?0\b/.test(full) &&
      !/\b(?:gitleaks git|git (?:log|diff)|siso-basics\.ts["']?\s+(?:\\\s*)?--repo\s+\S+\s+(?:\\\s*)?--base)\b/.test(full),
    GHA_CONCURRENCY_CAP: unexcusedLimits(full, src) > 0,
    GHA_NO_CACHE_ENV:
      /SISO_GATES_NO_CACHE\s*[:=]\s*['"]?1\b/.test(full) ||
      (nodeCheck && !cache && !/NODE_COMPILE_CACHE/.test(full)),
    GHA_SERIAL_TEST_LOOP: /for\s+\w+\s+in[^;\n]+[;\n]\s*do\s+(?:cargo|npm) test|npm test[^&\n]*&&\s*npm test/.test(full),
    GHA_LEGACY_TOOLCHAIN: legacy.some(([old, replacement]) => old.test(full) && !replacement.test(full)),
    GHA_TIMEOUT_BLOAT: /timeout-minutes:\s*['"]?(?:[3-9]\d|\d{3,})\b/.test(full),
    GHA_WHOLE_WORKFLOW_DIFF_GATE: hasWholeWorkflowDiffGate(full, file),
    GHA_RUNNER_TIER_POLLUTION: hasRunnerTierPollution(job),
    GHA_EPHEMERAL_CARGO_TARGET: hasEphemeralCargoTarget(full),
    GHA_DEAD_CACHE_SAVE: hasDeadCacheSave(job),
    GHA_LOW_MAX_PARALLEL: hasLowMaxParallel(job, src),
    GHA_RUST_SLOW_LINKER: hasSlowRustLinker(repo, full, job),
  };
  return Object.entries(flags)
    .filter(([, hit]) => hit)
    .map(([id]) => id);
}

function jobBlocks(src: string): { full: string; job: string }[] {
  const marker = /^jobs:[ \t]*$/m.exec(src);
  if (!marker) return [{ full: src, job: src }];
  const shared = src.slice(0, marker.index);
  const body = src.slice(marker.index + marker[0].length).split(/\n(?=\S)/)[0] ?? '';
  const indent = /^([ \t]+)[\w-]+:/m.exec(body)?.[1];
  if (!indent) return [{ full: src, job: src }];
  const blocks = body.split(new RegExp('^' + indent + '(?=[\\w-]+:)', 'm')).filter((job) => job.trim());
  return blocks.map((job) => ({ full: shared + '\n' + job, job }));
}

function workflow(src: string, native: boolean, file: string, repo: string) {
  const ids = new Set(jobBlocks(src).flatMap((block) => jobRules(block, file, src, repo)));
  const cancelsPr = /(?:^|[{,])\s*cancel-in-progress:\s*(?:true\b|\$\{\{[^}]+\}\})/m.test(src);
  // One defect, one finding: a file with no group at all is told to add one, not also to switch on a field of it.
  const onPr = triggers(src).some((event) => /^pull_request(?:_target)?$/.test(event)); // a reusable workflow may name the event and not start on it
  const ungrouped = onPr && !/^(['"]?)concurrency\1:/m.test(src);
  if (onPr && !cancelsPr)
    ids.add(ungrouped ? 'GHA_MISSING_CONCURRENCY_BLOCK' : 'GHA_MISSING_CANCEL_IN_PROGRESS');
  const bedrock = /\b(?:siso(?:-ci|-check)?\.ts|bedrock-ci|npm (?:run )?(?:verify|check|test))\b/.test(src);
  const reusable = /^ci-fast\.ya?ml$/.test(file) || /\bworkflow_call:/.test(src);
  if (native && bedrock && !reusable && !/hydrate-native|rust-cache|cargo install --locked|target\/release|cache.*cargo/.test(src))
    ids.add('GHA_UNACTIVATED_NATIVE_CRATES');
  return [...ids].map((id) => ({ file, id }));
}

function walkCiTs(root: string, relDir: string, out: string[]) {
  const full = join(root, relDir);
  if (!existsSync(full)) return;
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'fixtures' || entry.name.startsWith('.')) continue;
      walkCiTs(root, rel, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !/\.(?:test|spec)\.ts$/.test(entry.name)) {
      out.push(rel);
    }
  }
}

function staleAuditedKit(repo: string): { file: string; id: string }[] {
  const lockPath = join(repo, 'kit.lock');
  if (!existsSync(lockPath)) return [];
  let doc: unknown;
  try {
    doc = parseJson(readFileSync(lockPath, 'utf8'));
  } catch {
    return [];
  }
  if (!isRecord(doc)) return [];
  const rawRef = typeof doc['bedrockRef'] === 'string'
    ? doc['bedrockRef']
    : (isRecord(doc['bedrock']) && typeof doc['bedrock']['ref'] === 'string' ? doc['bedrock']['ref'] : '');
  const lockSha = rawRef.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(lockSha)) return [];

  const ciFiles: string[] = [];
  for (const base of ['ops', 'packages']) {
    const baseDir = join(repo, base);
    if (!existsSync(baseDir)) continue;
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('ci')) walkCiTs(repo, `${base}/${entry.name}`, ciFiles);
    }
  }
  const findings: { file: string; id: string }[] = [];
  for (const rel of ciFiles.toSorted()) {
    const raw = readFileSync(join(repo, rel), 'utf8');
    const matches = [...raw.matchAll(/\bAUDITED_KIT\b(?:\s*:\s*string)?\s*=\s*['"]([0-9a-fA-F]{7,40})['"]/g)];
    const stale = matches.some((m) => {
      const sha = (m[1] ?? '').toLowerCase();
      return !(lockSha === sha || lockSha.startsWith(sha) || sha.startsWith(lockSha));
    });
    if (stale) findings.push({ file: rel, id: 'GHA_STALE_AUDITED_KIT' });
  }
  return findings;
}

export function smells(repo: string) {
  const { buckets, findings, defaultTestFiles, samples } = scanSuite(repo);
  const dir = join(repo, '.github/workflows');
  const native = ['crates', 'Cargo.toml'].some((path) => existsSync(join(repo, path)));
  const files = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true })
        .filter((f) => f.isFile() && /\.ya?ml$/.test(f.name))
        .map((f) => f.name)
        .toSorted()
    : [];
  const workflows = [
    ...files.flatMap((file) => {
      // Comments go, but for the note the machines lock's limit carries.
      const src = readFileSync(join(dir, file), 'utf8').replace(/(^|\s)#(?! landings wait for the same\b).*$/gm, '');
      return workflow(src, native, file, repo);
    }),
    ...staleAuditedKit(repo),
  ];
  return {
    defaultTestFiles,
    pureFastUnit: samples.pureFastUnit,
    buckets,
    findings: findings.map(({ id, count }) => ({ id, count })),
    workflows,
    smellCount: findings.length + workflows.length,
  };
}

export function history(repo: string, limit: number) {
  const log = git(repo, 'log', '--no-merges', '--numstat', '--no-renames', '--format=%x1e', '-n', String(limit));
  const paths = log
    .split('\x1e')
    .slice(1)
    .map((chunk) =>
      chunk
        .trim()
        .split('\n')
        .flatMap((line) => line.split('\t')[2] ?? []),
    );
  const generated = new Set(['ECOSYSTEM.json', 'site-facts.json', 'REPO-MAP.md']);
  const relevant = paths.map(files => files.filter(file => !generated.has(file)));
  const global = (file: string) => /^(?:\.github\/|[^/]*(?:lock|config|\.toml|\.json|\.ya?ml|\.mod|Makefile))/.test(file);
  const local = relevant.filter(
    (files) => files.length > 0 && !files.some(global) && files.every((f) => f.includes('/')) && new Set(files.map((f) => f.split('/')[0])).size === 1,
  );
  return {
    commitsSampled: paths.length,
    medianFilesTouched: quantile(paths.map((files) => files.length)),
    rootConfigTouchPct: pct(relevant.filter((files) => files.some(global)).length, paths.length),
    estimatedSkipCeilingPct: pct(local.length, paths.length),
  };
}

export function sources(repo: string, dir = ''): string[] {
  return readdirSync(join(repo, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory() && !/^(?:\.|node_modules$|dist$|target$|build$|vendor$|__pycache__$)/.test(entry.name))
      return sources(repo, file);
    return entry.isFile() && /\.(?:[cm]?[jt]sx?|py|rs|go)$/.test(file) ? [file] : [];
  });
}
function namedAssertion(raw: string, code: string) {
  const names = new Set<string>();
  for (const match of code.matchAll(/\bimport\s*\{([^{}]+)\}\s*from\s*['"]/g)) {
    const start = match.index + match[0].length;
    if (!/^(?:node:)?assert(?:\/strict)?['"]/.test(raw.slice(start))) continue;
    for (const part of (match[1] ?? '').split(',')) {
      const [name, alias] = part.trim().split(/\s+as\s+/);
      if (name && /^(?:ok|fail|match|doesNotMatch|throws|doesNotThrow|rejects|doesNotReject|ifError|(?:not)?(?:deep)?(?:strict)?equal)$/i.test(name))
        names.add(alias ?? name);
    }
  }
  if (!names.size) return false;
  return [...code.matchAll(/(?<![.\w$])([\w$]+)\s*\(/g)].some(m => names.has(m[1] ?? ''));
}

export function testValue(repo: string, files: string[]) {
  const touched = new Set(
    git(repo, 'log', '--since=30 days ago', '-i', '--extended-regexp', '--grep=\\b(fix|revert|bug)\\b', '--format=', '--name-only').split(
      '\n',
    ),
  );
  const candidates = files.filter(file =>
    !/(?:^|\/)(?:fixtures?|mock-[^/]*|helpers?)(?:\/|\.|$)/.test(file) &&
    /(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py|rs)$|[._](?:test|spec)\.[cm]?[jt]sx?$/.test(file));
  const zeroAssertions: string[] = [];
  let focusedOrSkipped = 0,
    tautologies = 0,
    sleeps = 0;
  const tests: string[] = [];
  for (const file of candidates) {
    const raw = readFileSync(join(repo, file), 'utf8');
    const js = /\.[cm]?[jt]sx?$/.test(file);
    const src = js ? lexJs(raw, file.endsWith('x')).code : maskCode(raw, file.endsWith('.py'));
    if (file.endsWith('.rs') && !/#\s*\[\s*(?:test|cfg\s*\(\s*test\s*\))\s*\]/.test(src)) continue;
    tests.push(file);
    const call = /\b(?:assert(?:\.[\w.]+|[A-Z]\w*|!)?|expect|self\.assert\w*|require\.\w+|t\.(?:Error|Fatal)\w*)\s*\(/;
    if (!call.test(src) && !(js && namedAssertion(raw, src)) && !(file.endsWith('.py') && /\bassert[ \t]+\S/.test(src))) zeroAssertions.push(file);
    focusedOrSkipped += [...src.matchAll(/\.(?:skip|only|todo)\b/g)].length;
    const patterns = [
      /\bexpect\(\s*([\w.]+)\s*\)\.toBe\(\s*\1\s*\)/g,
      /\bassert\.ok\(\s*true\s*\)|\bassert True\b|\bself\.assertTrue\(\s*True\s*\)/g,
      /\b(?:assert\.(?:strictEqual|deepEqual|equal)|self\.assertEqual)\(\s*([\w.]+)\s*,\s*\1\s*[,)]/g,
      /\bassert\s+([\w.]+)\s*==\s*\1(?=\s*(?:$|,|;))/gm,
    ];
    for (const pattern of patterns) tautologies += [...src.matchAll(pattern)].length;
    sleeps += [...src.matchAll(/\b(?:setTimeout|time\.sleep)\s*\(/g)].length;
  }
  return {
    testFiles: tests.length,
    focusedOrSkipped,
    zeroAssertions,
    tautologies,
    sleeps,
    protectedGoodTests: tests.filter((file) => touched.has(file)),
    deletionPolicy: 'require-mutation-or-fault-parity',
  };
}
