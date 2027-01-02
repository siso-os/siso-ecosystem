// ops-wiring-guard: zero-orphan operational script gate with shrink-only baseline support.
// Detects unreferenced scripts/subdirectories under configurable ops/scripts roots while ignoring
// tests, fixtures, allowlisted entrypoints, package.json scripts/bins, active CI workflows,
// systemd units, and optional docs references.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, matchesGlob, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson, writeFileWhole } from '../../contract/contract.api.ts';

export const OPS_WIRING_SCHEMA = 'siso.ops-wiring/1';

export type OpsWiringKind = 'ops-dir' | 'ops-script' | 'ops-test' | 'heavy-test';

export interface OpsWiringFinding {
  readonly kind: OpsWiringKind;
  readonly path: string;
}

export interface OpsWiringBaseline {
  readonly schema: typeof OPS_WIRING_SCHEMA;
  readonly entries: readonly OpsWiringFinding[];
}

export interface OpsWiringOptions {
  /** Operational script roots (repo-relative, default: `['ops', 'scripts']`). */
  readonly opsDirs?: readonly string[];
  /** Subdirectory names directly under an ops root to ignore (default: `['fixtures', 'testdata', '__fixtures__']`). */
  readonly ignoreDirs?: readonly string[];
  /** Repo-relative paths or globs allowlisted as known entrypoints (count as callers and are never flagged). */
  readonly allowlist?: readonly string[];
  /** Extra repo-relative paths or globs whose contents count as live callers. */
  readonly registryFiles?: readonly string[];
  /** When true, npm scripts in package.json only count if invoked by another live caller (default: false). */
  readonly requireLiveWorkflowForNpmScripts?: boolean;
  /** When true, references in markdown docs (`docs/**`, `README.md`) count as callers (default: true). */
  readonly includeDocs?: boolean;
  /** When true, unwired `*.test.*` under opsDirs and `*.heavy.ts` anywhere are also flagged (default: false). */
  readonly checkTests?: boolean;
}

export interface OpsWiringJudgement {
  readonly ok: boolean;
  readonly fresh: readonly OpsWiringFinding[];
  readonly stale: readonly OpsWiringFinding[];
}

export const DEFAULT_OPS_DIRS = ['ops', 'scripts'] as const;
export const DEFAULT_IGNORE_DIRS = ['fixtures', 'testdata', '__fixtures__'] as const;

const CODE_RE = /\.(?:tsx?|[mc]ts|[mc]?jsx?|sh|bash|py|rb|rs)$/;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures|testdata|__fixtures__)\/|\.(?:test|spec|fixture)\.[cm]?[jt]sx?$/;
const HEAVY_TEST_RE = /\.heavy\.[cm]?[jt]sx?$/;
const WORKFLOW_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const SYSTEMD_RE = /\.(?:service|timer|socket)$/;
const DOC_RE = /(?:^|\/)(?:docs\/.*\.md|README\.md)$/;
const MAKEFILE_RE = /(?:^|\/)(?:Makefile|justfile|Taskfile\.ya?ml)$/;
const SKIP_WALK = new Set(['.git', 'node_modules', '.out', 'scratch', 'coverage', 'dist', 'build']);
const VALID_KINDS: ReadonlySet<string> = new Set(['ops-dir', 'ops-script', 'ops-test', 'heavy-test']);

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const normPath = (p: string): string => p.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
const findingKey = (f: OpsWiringFinding): string => `${f.kind}\u0000${f.path}`;

/** Strip comments and disabled workflow blocks while preserving string literals (including globs). */
export function extractLiveCommands(file: string, source: string): string {
  if (/\.[cm]?[jt]sx?$/.test(file)) {
    return source.replace(
      /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\[\s\S])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
      (part) => (part.startsWith('/') ? ' ' : part),
    );
  }
  const withoutHashComments = source.replace(/(?:^|[ \t])#.*$/gm, '');
  if (!WORKFLOW_RE.test(file)) return withoutHashComments;
  const jobsSection = withoutHashComments.split(/^jobs:[ \t]*$/m)[1]?.split(/^\S/m)[0] ?? '';
  const disabledRe = /^\s*(?:- )?if:\s*['"]?(?:\$\{\{\s*)?false(?:\s*\}\})?['"]?\s*$/m;
  const activeRuns: string[] = [];
  for (const job of jobsSection.split(/(?=^  [\w-]+:)/m)) {
    const [header = '', ...steps] = job.split(/(?=^      - )/m);
    if (disabledRe.test(header)) continue;
    for (const step of steps) {
      if (disabledRe.test(step)) continue;
      const runMatch = /^ *(?:- )?run:[ \t]*(.*(?:\n(?: {10,}.*|[ \t]*$))*)/m.exec(step);
      if (runMatch?.[1]) activeRuns.push(runMatch[1]);
      const usesMatch = /^ *(?:- )?uses:[ \t]*(\S+)/m.exec(step);
      if (usesMatch?.[1]) activeRuns.push(usesMatch[1]);
    }
  }
  return activeRuns.join('\n');
}

function parsePackageManifest(manifest: string): { readonly scripts: Record<string, string>; readonly bins: string[] } {
  const scripts: Record<string, string> = {};
  const bins: string[] = [];
  let parsed: unknown;
  try {
    parsed = parseJson(manifest);
  } catch {
    return { scripts, bins };
  }
  if (!isRecord(parsed)) return { scripts, bins };
  const rawScripts = parsed['scripts'];
  if (isRecord(rawScripts)) {
    for (const [k, v] of Object.entries(rawScripts)) {
      if (typeof v === 'string') scripts[k] = v;
    }
  }
  const rawBin = parsed['bin'];
  if (typeof rawBin === 'string') bins.push(rawBin);
  else if (isRecord(rawBin)) {
    for (const v of Object.values(rawBin)) {
      if (typeof v === 'string') bins.push(v);
    }
  }
  return { scripts, bins };
}

/** Expand npm script references reachable from caller text (or all scripts when `includeAll` is true). */
function expandNpmScripts(source: string, manifest: string, includeAll: boolean): string {
  const { scripts, bins } = parsePackageManifest(manifest);
  const sources = [source, ...bins];
  if (includeAll) {
    for (const script of Object.values(scripts)) sources.push(script);
    return sources.join('\n');
  }
  const seen = new Set<string>();
  for (const text of sources) {
    for (const call of text.matchAll(/\bnpm\s+(?:run(?:-script)?\s+['"]?([\w:.-]+)|(?:test|t)\b)/g)) {
      const name = call[1] ?? 'test';
      const script = scripts[name];
      if (script === undefined || seen.has(name)) continue;
      seen.add(name);
      sources.push(script);
    }
  }
  return sources.join('\n');
}

function matchesAnyPattern(file: string, patterns: readonly string[]): boolean {
  const normalized = normPath(file);
  for (const raw of patterns) {
    const p = normPath(raw);
    if (p === '') continue;
    if (normalized === p || normalized.startsWith(`${p}/`)) return true;
    if (/[?*[\]{}]/.test(p) && matchesGlob(normalized, p)) return true;
  }
  return false;
}

function buildTestCoverage(source: string): (path: string) => boolean {
  const exact = new Set<string>();
  const globs = new Set<string>();
  for (const m of source.matchAll(/(?:^|[\s'"`=:,(])(?:\.\/)?([\w./*?@+-]+\.(?:test|heavy)\.[cm]?[jt]sx?)(?=$|[\s'"`,;)\]])/gm)) {
    const p = m[1];
    if (p !== undefined) (/[?*]/.test(p) ? globs : exact).add(p);
  }
  const patterns = [...globs].map((pattern) => ({ pattern, prefix: pattern.slice(0, pattern.search(/[?*]/)) }));
  return (path: string) => exact.has(path) || patterns.some(({ prefix, pattern }) => path.startsWith(prefix) && matchesGlob(path, pattern));
}

function extractOpsTargets(text: string, opsRoot: string): { readonly dirs: Set<string>; readonly files: Set<string> } {
  const dirs = new Set<string>();
  const files = new Set<string>();
  const prefix = `${opsRoot}/`;
  for (const token of text.matchAll(/[\w./@+-]+/g)) {
    const raw = token[0].replace(/^(?:\.{1,2}\/)+/, '');
    if (!raw.startsWith(prefix)) continue;
    const rest = raw.slice(prefix.length);
    if (rest === '') continue;
    const slash = rest.indexOf('/');
    if (slash < 0) {
      files.add(`${prefix}${rest}`);
      dirs.add(rest);
    } else {
      dirs.add(rest.slice(0, slash));
      files.add(`${prefix}${rest}`);
    }
  }
  return { dirs, files };
}

/** Scan a list of repo-relative files and return unwired ops directories/scripts (and optional tests). */
export function scanOpsWiring(
  files: readonly string[],
  read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
  opts: OpsWiringOptions = {},
): OpsWiringFinding[] {
  const opsDirs = (opts.opsDirs && opts.opsDirs.length > 0 ? opts.opsDirs : DEFAULT_OPS_DIRS).map(normPath).filter(Boolean);
  const ignoreDirs = new Set(opts.ignoreDirs ?? DEFAULT_IGNORE_DIRS);
  const allowlist = opts.allowlist ?? [];
  const registryFiles = opts.registryFiles ?? [];
  const includeDocs = opts.includeDocs ?? true;
  const checkTests = opts.checkTests ?? false;
  const requireLive = opts.requireLiveWorkflowForNpmScripts ?? false;

  const normalizedFiles = files.map(normPath).filter(Boolean);
  const candidateDirs = new Map<string, string>(); // key `${root}/${sub}` -> `${root}/${sub}/`
  const candidateScripts = new Set<string>(); // direct files `${root}/${file}`
  const opsScriptSources = new Map<string, string>(); // `${root}/${...}` -> file path
  const callerTexts: string[] = [];
  const testRegistryTexts: string[] = [];

  for (const file of normalizedFiles) {
    const isTest = TEST_FILE_RE.test(file) || HEAVY_TEST_RE.test(file);
    const isAllowlisted = matchesAnyPattern(file, allowlist);
    const isRegistry = matchesAnyPattern(file, registryFiles);
    const isWorkflow = WORKFLOW_RE.test(file);
    const isSystemd = SYSTEMD_RE.test(file);
    const isDoc = includeDocs && DOC_RE.test(file);
    const isMake = MAKEFILE_RE.test(file);

    if (!isTest && (isAllowlisted || isRegistry || isWorkflow || isSystemd || isDoc || isMake)) {
      const cmdText = extractLiveCommands(file, read(file));
      callerTexts.push(cmdText);
      if (isRegistry || isAllowlisted) testRegistryTexts.push(cmdText);
    }

    for (const opsRoot of opsDirs) {
      const prefix = `${opsRoot}/`;
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      if (rest === '' || !CODE_RE.test(file) || isTest) continue;
      const slash = rest.indexOf('/');
      if (slash < 0) {
        if (!isAllowlisted) {
          candidateScripts.add(file);
          opsScriptSources.set(file, file);
        }
      } else {
        const sub = rest.slice(0, slash);
        const dirPath = `${opsRoot}/${sub}/`;
        if (!ignoreDirs.has(sub) && !isAllowlisted && !matchesAnyPattern(dirPath, allowlist)) {
          candidateDirs.set(`${opsRoot}/${sub}`, dirPath);
          opsScriptSources.set(file, `${opsRoot}/${sub}`);
        }
      }
    }
  }

  const manifest = normalizedFiles.includes('package.json') ? read('package.json') : '{}';
  const combinedCallers = expandNpmScripts(callerTexts.join('\n'), manifest, !requireLive);

  const wiredDirs = new Set<string>();
  const wiredFiles = new Set<string>();
  const applyText = (text: string): boolean => {
    let changed = false;
    for (const opsRoot of opsDirs) {
      const refs = extractOpsTargets(text, opsRoot);
      for (const d of refs.dirs) {
        const key = `${opsRoot}/${d}`;
        if (!wiredDirs.has(key)) { wiredDirs.add(key); changed = true; }
      }
      for (const f of refs.files) {
        if (!wiredFiles.has(f)) { wiredFiles.add(f); changed = true; }
      }
    }
    return changed;
  };

  applyText(combinedCallers);

  // Transitive reachability: a wired ops script can call or import a sibling ops script or ops dir.
  const expandedOps = new Set<string>();
  let progress = true;
  while (progress) {
    progress = false;
    for (const [file, owner] of opsScriptSources) {
      if (expandedOps.has(file)) continue;
      if (wiredFiles.has(file) || wiredDirs.has(owner)) {
        expandedOps.add(file);
        if (applyText(extractLiveCommands(file, read(file)))) progress = true;
      }
    }
  }

  const findings: OpsWiringFinding[] = [];
  for (const [key, dirPath] of candidateDirs) {
    if (!wiredDirs.has(key)) findings.push({ kind: 'ops-dir', path: dirPath });
  }
  for (const scriptPath of candidateScripts) {
    if (!wiredFiles.has(scriptPath)) findings.push({ kind: 'ops-script', path: scriptPath });
  }

  if (checkTests) {
    const coversTest = buildTestCoverage([...testRegistryTexts, combinedCallers].join('\n'));
    for (const file of normalizedFiles) {
      if (matchesAnyPattern(file, allowlist)) continue;
      if (opsDirs.some((r) => file.startsWith(`${r}/`)) && /\.test\.[cm]?[jt]sx?$/.test(file) && !coversTest(file)) {
        findings.push({ kind: 'ops-test', path: file });
      }
      if (HEAVY_TEST_RE.test(file) && !coversTest(file)) {
        findings.push({ kind: 'heavy-test', path: file });
      }
    }
  }

  return findings.toSorted((a, b) => cmpStr(a.path, b.path) || cmpStr(a.kind, b.kind));
}

/** Compare current findings against a shrink-only baseline. */
export function judgeOpsWiring(found: readonly OpsWiringFinding[], baseline: OpsWiringBaseline): OpsWiringJudgement {
  const held = new Set(baseline.entries.map(findingKey));
  const now = new Set(found.map(findingKey));
  const fresh = found.filter((f) => !held.has(findingKey(f)));
  const stale = baseline.entries.filter((f) => !now.has(findingKey(f)));
  return { ok: fresh.length === 0 && stale.length === 0, fresh, stale };
}

/** Parse and strictly validate a `siso.ops-wiring/1` baseline JSON document. */
export function parseOpsWiringBaseline(text: string): OpsWiringBaseline {
  const parsed = parseJson(text);
  if (!isRecord(parsed) || parsed['schema'] !== OPS_WIRING_SCHEMA || !Array.isArray(parsed['entries'])) {
    throw new TypeError(`ops-wiring baseline: expected {"schema":"${OPS_WIRING_SCHEMA}","entries":[{kind,path}]}`);
  }
  const entries: OpsWiringFinding[] = [];
  const seen = new Set<string>();
  for (const item of parsed['entries'] as readonly unknown[]) {
    if (!isRecord(item) || typeof item['kind'] !== 'string' || !VALID_KINDS.has(item['kind'])
      || typeof item['path'] !== 'string' || item['path'].trim() === '') {
      throw new TypeError('ops-wiring baseline: invalid finding entry');
    }
    const finding: OpsWiringFinding = { kind: item['kind'] as OpsWiringKind, path: item['path'] };
    const k = findingKey(finding);
    if (seen.has(k)) throw new TypeError(`ops-wiring baseline: duplicate finding ${finding.kind}:${finding.path}`);
    seen.add(k);
    entries.push(finding);
  }
  return { schema: OPS_WIRING_SCHEMA, entries };
}

/** List tracked files via git, falling back to a bounded directory walk outside git repos. */
export function listRepoFiles(root: string): string[] {
  try {
    const out = execFileSync('git', ['--no-optional-locks', '-C', root, 'ls-files', '-z'], {
      encoding: 'utf8',
      maxBuffer: 128 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.split('\0').filter((p) => p !== '' && existsSync(join(root, p))).toSorted(cmpStr);
  } catch {
    const acc: string[] = [];
    const walk = (rel: string): void => {
      for (const entry of readdirSync(rel === '' ? root : join(root, rel), { withFileTypes: true })) {
        if (SKIP_WALK.has(entry.name)) continue;
        const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
        if (entry.isDirectory()) walk(child);
        else if (entry.isFile()) acc.push(child);
      }
    };
    walk('');
    return acc.toSorted(cmpStr);
  }
}

const USAGE = 'usage: ops-wiring [--repo|--root DIR] [--dir DIR]... [--ignore-dir NAME]... [--allow PATTERN]... '
  + '[--registry PATTERN]... [--baseline FILE] [--rebaseline] [--check-tests] [--no-docs] [--strict-npm] [--json]\n';

/** CLI entry point for the zero-orphan ops script gate. */
export function opsWiringMain(
  argv: readonly string[],
  out: (s: string) => void = (s) => { process.stdout.write(s); },
  err: (s: string) => void = (s) => { process.stderr.write(s); },
): number {
  let root = '.';
  let baselinePath: string | undefined;
  let rebaseline = false;
  let checkTests = false;
  let includeDocs = true;
  let requireLive = false;
  let json = false;
  const opsDirs: string[] = [];
  const ignoreDirs: string[] = [];
  const allowlist: string[] = [];
  const registryFiles: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '', next = argv[i + 1];
    if (arg === '--help' || arg === '-h') { out(USAGE); return 0; }
    if ((arg === '--repo' || arg === '--root') && next !== undefined) { root = next; i += 1; }
    else if (arg === '--dir' && next !== undefined) { opsDirs.push(next); i += 1; }
    else if (arg === '--ignore-dir' && next !== undefined) { ignoreDirs.push(next); i += 1; }
    else if (arg === '--allow' && next !== undefined) { allowlist.push(next); i += 1; }
    else if (arg === '--registry' && next !== undefined) { registryFiles.push(next); i += 1; }
    else if (arg === '--baseline' && next !== undefined) { baselinePath = next; i += 1; }
    else if (arg === '--rebaseline') rebaseline = true;
    else if (arg === '--check-tests') checkTests = true;
    else if (arg === '--no-docs') includeDocs = false;
    else if (arg === '--strict-npm') requireLive = true;
    else if (arg === '--json') json = true;
    else { err(`ops-wiring: unknown argument ${arg}\n${USAGE}`); return 2; }
  }

  const absRoot = resolve(root);
  if (!existsSync(absRoot)) { err(`ops-wiring: repo not found: ${absRoot}\n`); return 2; }

  let baseline: OpsWiringBaseline = { schema: OPS_WIRING_SCHEMA, entries: [] };
  const absBaseline = baselinePath === undefined ? undefined : resolve(absRoot, baselinePath);
  if (absBaseline !== undefined) {
    try {
      baseline = parseOpsWiringBaseline(readFileSync(absBaseline, 'utf8'));
    } catch (e) {
      err(`ops-wiring: ${e instanceof Error ? e.message : String(e)}\n`);
      return 2;
    }
  } else if (rebaseline) {
    err('ops-wiring: --rebaseline requires --baseline FILE\n');
    return 2;
  }

  const files = listRepoFiles(absRoot);
  const found = scanOpsWiring(files, (f) => readFileSync(join(absRoot, f), 'utf8'), {
    ...(opsDirs.length > 0 ? { opsDirs } : {}),
    ...(ignoreDirs.length > 0 ? { ignoreDirs } : {}),
    ...(allowlist.length > 0 ? { allowlist } : {}),
    ...(registryFiles.length > 0 ? { registryFiles } : {}),
    includeDocs,
    checkTests,
    requireLiveWorkflowForNpmScripts: requireLive,
  });
  const judgement = judgeOpsWiring(found, baseline);

  if (rebaseline && absBaseline !== undefined) {
    if (judgement.fresh.length > 0) {
      if (json) out(`${JSON.stringify({ ok: false, refused: judgement.fresh }, null, 2)}\n`);
      else for (const f of judgement.fresh) err(`ops-wiring: refusing to grandfather NEW ${f.path} [${f.kind}]\n`);
      return 1;
    }
    const nextDoc: OpsWiringBaseline = { schema: OPS_WIRING_SCHEMA, entries: found };
    writeFileWhole(absBaseline, `${JSON.stringify(nextDoc, null, 2)}\n`);
    if (json) out(`${JSON.stringify({ ok: true, entries: found.length, previous: baseline.entries.length }, null, 2)}\n`);
    else out(`ops-wiring: baseline now ${String(found.length)} entries (was ${String(baseline.entries.length)})\n`);
    return 0;
  }

  if (json) {
    out(`${JSON.stringify({ schema: OPS_WIRING_SCHEMA, ok: judgement.ok, found, fresh: judgement.fresh, stale: judgement.stale }, null, 2)}\n`);
    return judgement.ok ? 0 : 1;
  }
  for (const f of judgement.fresh) {
    err(`FAIL  ops-wiring: ${f.path} [${f.kind}] is unreferenced. Wire it into a script, workflow, or allowlist, or delete it.\n`);
  }
  for (const f of judgement.stale) {
    err(`FAIL  ops-wiring: ${f.path} [${f.kind}] is wired or gone; re-run with --rebaseline (the baseline only shrinks).\n`);
  }
  if (judgement.ok) out(`PASS  ops-wiring: ok (${String(found.length)} grandfathered, 0 new)\n`);
  return judgement.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = opsWiringMain(process.argv.slice(2));
}
