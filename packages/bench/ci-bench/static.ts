// SPDX-License-Identifier: MIT
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { maskCode } from '../../cachelint/index.ts';
import { lexJs } from '../../scan/index.ts';
import { scanSuite } from '../scan-suite.ts';
import { git, pct, quantile } from './stats.ts';

function jobRules(src: string) {
  const cache = /actions\/cache|cache:\s*['"]?\w|cache-hit/.test(src);
  const legacy = [
    [/\btsc\b/, /tsgo|--incremental/],
    [/\beslint\b/, /oxlint|biome/],
    [/\bpip3? install/, /\buv\b/],
    [/\b(?:flake8|black)\b/, /\bruff\b/],
    [/cargo test/, /nextest/],
  ] as const;
  const nodeCheck = /\b(?:node\s+|(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?(?:test|check|lint|verify|ci)\b|siso-ci|bedrock-ci)/.test(src);
  const flags = {
    GHA_UNCACHED_APT_OR_TOOL_INSTALL: !cache && /apt(?:-get)?\s+(?:-\w+\s+)*install|curl[^|\n]*\|\s*(?:tar|bash|sh)\b/.test(src),
    GHA_FULL_GIT_FETCH: /fetch-depth:\s*['"]?0\b/.test(src) &&
      !/\b(?:gitleaks git|git (?:log|diff)|siso-basics\.ts["']?\s+(?:\\\s*)?--repo\s+\S+\s+(?:\\\s*)?--base)\b/.test(src),
    GHA_CONCURRENCY_CAP: /max-parallel:\s*['"]?[12]\b/.test(src),
    GHA_NO_CACHE_ENV:
      /SISO_GATES_NO_CACHE\s*[:=]\s*['"]?1\b/.test(src) ||
      (nodeCheck && !cache && !/NODE_COMPILE_CACHE/.test(src)),
    GHA_SERIAL_TEST_LOOP: /for\s+\w+\s+in[^;\n]+[;\n]\s*do\s+(?:cargo|npm) test|npm test[^&\n]*&&\s*npm test/.test(src),
    GHA_LEGACY_TOOLCHAIN: legacy.some(([old, replacement]) => old.test(src) && !replacement.test(src)),
    GHA_TIMEOUT_BLOAT: /timeout-minutes:\s*['"]?(?:[3-9]\d|\d{3,})\b/.test(src),
  };
  return Object.entries(flags)
    .filter(([, hit]) => hit)
    .map(([id]) => id);
}

function jobBlocks(src: string) {
  const marker = /^jobs:[ \t]*$/m.exec(src);
  if (!marker) return [src];
  const shared = src.slice(0, marker.index);
  const body = src.slice(marker.index + marker[0].length).split(/\n(?=\S)/)[0] ?? '';
  const indent = /^([ \t]+)[\w-]+:/m.exec(body)?.[1];
  if (!indent) return [src];
  const blocks = body.split(new RegExp('^' + indent + '(?=[\\w-]+:)', 'm')).filter(job => job.trim());
  return blocks.map(job => shared + '\n' + job);
}

function workflow(src: string, native: boolean, file: string) {
  const ids = new Set(jobBlocks(src).flatMap(jobRules));
  const cancelsPr = /(?:^|[{,])\s*cancel-in-progress:\s*(?:true\b|\$\{\{[^}]+\}\})/m.test(src);
  if (/\bpull_request(?:_target)?\b/.test(src) && !cancelsPr) ids.add('GHA_MISSING_CANCEL_IN_PROGRESS');
  const bedrock = /\b(?:siso(?:-ci|-check)?\.ts|bedrock-ci|npm (?:run )?(?:verify|check|test))\b/.test(src);
  const reusable = /^ci-fast\.ya?ml$/.test(file) || /\bworkflow_call:/.test(src);
  if (native && bedrock && !reusable && !/hydrate-native|rust-cache|cargo install --locked|target\/release|cache.*cargo/.test(src))
    ids.add('GHA_UNACTIVATED_NATIVE_CRATES');
  return [...ids].map(id => ({ file, id }));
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
  const workflows = files.flatMap((file) => {
    const src = readFileSync(join(dir, file), 'utf8').replace(/(^|\s)#.*$/gm, '');
    return workflow(src, native, file);
  });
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
