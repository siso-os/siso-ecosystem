// Zero-dependency symbol-level test selection from V8 block coverage (`NODE_V8_COVERAGE`) + `git diff --unified=0`.
//   build   runs each test file once under NODE_V8_COVERAGE (child processes inherit it) and records, per source file
//           and per test, the 1-based source lines that test executed. Uncalled functions and untaken branches have
//           count 0 in V8 block coverage, so their lines belong to no test.
//   select  maps changed old-side line hunks onto those ranges and returns only the tests that executed a changed line.
// Fail-closed: falls back to all known tests on new/deleted/untracked/binary files, manifests/configs, test edits,
// files no recorded test executed (data/fixtures/prose), changed lines no recorded test executed (an untaken branch, an
// error path), changed code files that fail to parse, or a map recorded by another Node version. Any test whose own
// recording or executed source blob differs from base, that exited non-zero during build, or that the map has never
// seen is always forced in.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, mapBounded, parseJson, writeFileWhole } from '../contract/contract.api.ts';

export type LineRange = readonly [number, number];
/** One test's recording of one source file: git blob sha at build time, and 1-based inclusive executed line runs. */
export interface CoverEntry { readonly h: string; readonly r: readonly LineRange[] }
/** One test file as recorded: its own blob sha, exit code (non-zero may truncate coverage), and wall time in ms. */
export interface TestEntry { readonly h: string; readonly exit: number; readonly ms: number }
export interface SymbolMap {
  readonly schema: 'siso.symbol-map/1';
  readonly node: string;
  readonly tests: Readonly<Record<string, TestEntry>>;
  /** source path -> test path -> recording. Paths are root-relative with forward slashes. */
  readonly cover: Readonly<Record<string, Readonly<Record<string, CoverEntry>>>>;
}

export const SYMBOL_MAP_SCHEMA = 'siso.symbol-map/1';
const CODE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /(?:^|\/)(?:__tests__\/.*|[^/]*\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx))$/;
const MANIFEST = new RegExp(
  '(?:^|/)(?:package(?:-lock)?\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|yarn\\.lock|tsconfig[^/]*\\.json|'
    + 'jsconfig\\.json|\\.npmrc|\\.nvmrc|\\.node-version|kit\\.lock|kit\\.rules\\.json|rules\\.json|gates[^/]*\\.json|'
    + '[^/]*\\.config\\.[cm]?[jt]s|\\.env[^/]*)$|^(?:\\.github|\\.agents)/',
);
const GIT_TIMEOUT_MS = 60_000;

const isTestFile = (rel: string): boolean => TEST_FILE.test(rel);
const isCodeFile = (rel: string): boolean => CODE_EXT.test(rel);
const isManifest = (rel: string): boolean => MANIFEST.test(rel);
const posixRel = (root: string, abs: string): string => relative(root, abs).split(sep).join('/');
const isRange = (v: unknown): v is LineRange =>
  Array.isArray(v) && v.length === 2 && Number.isInteger(v[0]) && Number.isInteger(v[1]);

const gitEnv = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_OPTIONAL_LOCKS: '0' });

/** Git blob ids for files on disk (single `git hash-object --stdin-paths` call); absent/unreadable files omitted. */
function gitBlobShas(root: string, rels: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const present = rels.filter((r) => existsSync(join(root, r)));
  if (present.length === 0) return out;
  const r = spawnSync('git', ['--no-optional-locks', 'hash-object', '--stdin-paths'], {
    cwd: root, input: `${present.join('\n')}\n`, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, env: gitEnv(),
  });
  if (r.status !== 0) throw new Error(`git hash-object: ${r.stderr.trim()}`);
  const shas = r.stdout.trim().split('\n');
  for (const [i, rel] of present.entries()) {
    const h = shas[i];
    if (h !== undefined && h !== '') out.set(rel, h);
  }
  return out;
}

/** Git top-level worktree root when inside a git repo, else `resolve(from)`. */
export function repoRoot(from: string): string {
  const r = spawnSync('git', ['--no-optional-locks', 'rev-parse', '--show-toplevel'], {
    cwd: from, encoding: 'utf8', timeout: 15_000, env: gitEnv(),
  });
  return r.status === 0 ? r.stdout.trim() : resolve(from);
}

/** `<root>/.out/symbol-select`, created on first use with a `*` `.gitignore` so map caches stay untracked. */
export function symbolCacheDir(root: string): string {
  const dir = join(root, '.out', 'symbol-select');
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
  return dir;
}

interface V8Range { readonly startOffset: number; readonly endOffset: number; readonly count: number }
interface V8Function { readonly ranges: readonly V8Range[] }
interface V8Script { readonly url: string; readonly functions: readonly V8Function[] }

function coverageScripts(v: unknown): V8Script[] {
  if (!isRecord(v) || !Array.isArray(v['result'])) return [];
  const out: V8Script[] = [];
  for (const s of v['result']) {
    if (!isRecord(s) || typeof s['url'] !== 'string' || !Array.isArray(s['functions'])) continue;
    const functions: V8Function[] = [];
    for (const f of s['functions']) {
      if (!isRecord(f) || !Array.isArray(f['ranges'])) continue;
      const ranges = f['ranges'].filter(
        (r): r is V8Range =>
          isRecord(r) && typeof r['startOffset'] === 'number'
          && typeof r['endOffset'] === 'number' && typeof r['count'] === 'number',
      );
      functions.push({ ranges });
    }
    out.push({ url: s['url'], functions });
  }
  return out;
}

/** Collapse sorted line numbers into inclusive `[start, end]` runs. */
export function toRanges(lines: Iterable<number>): LineRange[] {
  const out: [number, number][] = [];
  for (const n of [...new Set(lines)].toSorted((a, b) => a - b)) {
    const last = out.at(-1);
    if (last !== undefined && n === last[1] + 1) last[1] = n;
    else out.push([n, n]);
  }
  return out;
}

/**
 * 1-based lines of `source` that executed. V8 ranges nest (function inside script, block inside function), so painting
 * outermost first lets inner zero-count ranges override their enclosing parent.
 */
export function executedLines(source: string, functions: readonly V8Function[]): Set<number> {
  const ranges = functions
    .flatMap((f) => f.ranges)
    .toSorted((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  const ran = new Uint8Array(source.length);
  for (const r of ranges) {
    ran.fill(r.count > 0 ? 1 : 0, Math.max(0, r.startOffset), Math.min(source.length, r.endOffset));
  }
  const out = new Set<number>();
  let line = 1;
  for (let i = 0; i < source.length; i++) {
    if (ran[i] === 1) out.add(line);
    if (source.charCodeAt(i) === 10) line++;
  }
  return out;
}

export interface BuildRun { readonly test: string; readonly exit: number; readonly ms: number; readonly sources: number }
export interface BuildOptions {
  readonly root: string;
  readonly tests: readonly string[];
  readonly concurrency?: number;
  readonly timeoutMs?: number;
}

function runCovered(root: string, test: string, timeoutMs: number): Promise<{ exit: number; ms: number; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'siso-symcov-'));
  const started = performance.now();
  return new Promise((done) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: dir, TZ: process.env['TZ'] ?? 'UTC' };
    delete env['NODE_TEST_CONTEXT'];
    const child = spawn(process.execPath, [join(root, test)], {
      cwd: root, stdio: 'ignore', env, timeout: timeoutMs, killSignal: 'SIGKILL',
    });
    let settled = false;
    const finish = (exit: number): void => {
      if (settled) return;
      settled = true;
      done({ exit, ms: Math.round(performance.now() - started), dir });
    };
    child.on('error', () => { finish(1); });
    child.on('close', (code, signal) => { finish(code ?? (signal === null ? 1 : 128)); });
  });
}

function canonicalPath(abs: string): string {
  try { return realpathSync(abs); } catch { return abs; }
}

/**
 * Record every test in `tests` (root-relative), merged over `prev`: re-recording a test replaces all its prior entries.
 * Each test runs in its own process tree and coverage directory for exact attribution under concurrency.
 */
export async function buildSymbolMap(
  opts: BuildOptions,
  prev?: SymbolMap,
): Promise<{ map: SymbolMap; runs: BuildRun[] }> {
  const root = realpathSync(opts.root);
  const tests = [...new Set(opts.tests.map((t) => posixRel(root, resolve(root, t))))];
  const cover: Record<string, Record<string, CoverEntry>> = {};
  const testEntries: Record<string, TestEntry> = { ...prev?.tests };
  const redo = new Set(tests);
  for (const [src, byTest] of Object.entries(prev?.cover ?? {})) {
    for (const [t, e] of Object.entries(byTest)) if (!redo.has(t)) (cover[src] ??= {})[t] = e;
  }
  const sourceCache = new Map<string, string | null>();
  const readSource = (abs: string): string | null => {
    if (!sourceCache.has(abs)) {
      let text: string | null = null;
      try { text = readFileSync(abs, 'utf8'); } catch { text = null; }
      sourceCache.set(abs, text);
    }
    return sourceCache.get(abs) ?? null;
  };
  const limit = Math.max(1, opts.concurrency ?? Math.max(1, availableParallelism() - 1));
  const results = await mapBounded(tests, limit, async (test) => {
    const testAbs = join(root, test);
    if (readSource(testAbs) === null) throw new Error(`${test}: no such test file`);
    const { exit, ms, dir } = await runCovered(root, test, opts.timeoutMs ?? 120_000);
    const lines = new Map<string, Set<number>>();
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        for (const s of coverageScripts(parseJson(readFileSync(join(dir, f), 'utf8')))) {
          if (!s.url.startsWith('file://')) continue;
          const abs = canonicalPath(fileURLToPath(s.url));
          const rel = posixRel(root, abs);
          if (rel.startsWith('..') || isAbsolute(rel) || rel.includes('node_modules/') || isTestFile(rel)) continue;
          const src = readSource(abs);
          if (src === null) continue;
          const set = lines.get(rel) ?? new Set<number>();
          for (const n of executedLines(src, s.functions)) set.add(n);
          lines.set(rel, set);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const items: { test: string; rel: string; r: LineRange[] }[] = [];
    for (const [rel, set] of lines) if (set.size > 0) items.push({ test, rel, r: toRanges(set) });
    return { run: { test, exit, ms, sources: lines.size }, items };
  });

  const recorded: { test: string; rel: string; r: LineRange[] }[] = [];
  const runs: BuildRun[] = [];
  for (const res of results) {
    runs.push(res.run);
    testEntries[res.run.test] = { h: '', exit: res.run.exit, ms: res.run.ms };
    for (const item of res.items) recorded.push(item);
  }
  const shas = gitBlobShas(root, [...new Set([...tests, ...recorded.map((x) => x.rel)])]);
  for (const t of tests) {
    const e = testEntries[t];
    if (e !== undefined) testEntries[t] = { ...e, h: shas.get(t) ?? '' };
  }
  for (const x of recorded) {
    const h = shas.get(x.rel);
    if (h !== undefined) (cover[x.rel] ??= {})[x.test] = { h, r: x.r };
  }
  const sortedCover: Record<string, Record<string, CoverEntry>> = {};
  for (const src of Object.keys(cover).toSorted()) {
    sortedCover[src] = Object.fromEntries(
      Object.entries(cover[src] ?? {}).toSorted(([a], [b]) => a.localeCompare(b)),
    );
  }
  const sortedTests = Object.fromEntries(Object.entries(testEntries).toSorted(([a], [b]) => a.localeCompare(b)));
  return {
    map: { schema: SYMBOL_MAP_SCHEMA, node: process.version, tests: sortedTests, cover: sortedCover },
    runs: runs.toSorted((a, b) => a.test.localeCompare(b.test)),
  };
}

function parseMap(v: unknown): SymbolMap {
  if (!isRecord(v) || v['schema'] !== SYMBOL_MAP_SCHEMA || typeof v['node'] !== 'string'
      || !isRecord(v['tests']) || !isRecord(v['cover'])) {
    throw new Error(`not a ${SYMBOL_MAP_SCHEMA} map`);
  }
  const tests: Record<string, TestEntry> = {};
  for (const [t, e] of Object.entries(v['tests'])) {
    if (!isRecord(e) || typeof e['h'] !== 'string' || typeof e['exit'] !== 'number' || typeof e['ms'] !== 'number') {
      throw new Error(`map test ${t} is malformed`);
    }
    tests[t] = { h: e['h'], exit: e['exit'], ms: e['ms'] };
  }
  const cover: Record<string, Record<string, CoverEntry>> = {};
  for (const [src, byTest] of Object.entries(v['cover'])) {
    if (!isRecord(byTest)) throw new Error(`map source ${src} is malformed`);
    const row: Record<string, CoverEntry> = {};
    for (const [t, e] of Object.entries(byTest)) {
      if (!isRecord(e) || typeof e['h'] !== 'string' || !Array.isArray(e['r']) || !e['r'].every(isRange)) {
        throw new Error(`map entry ${src} <- ${t} is malformed`);
      }
      row[t] = { h: e['h'], r: e['r'] };
    }
    cover[src] = row;
  }
  return { schema: SYMBOL_MAP_SCHEMA, node: v['node'], tests, cover };
}

export function readSymbolMap(path: string): SymbolMap | null {
  if (!existsSync(path)) return null;
  try { return parseMap(parseJson(readFileSync(path, 'utf8'))); } catch (e) {
    throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}; rebuild it`, { cause: e });
  }
}

export function writeSymbolMap(path: string, map: SymbolMap): void {
  writeFileWhole(path, `${JSON.stringify(map)}\n`);
}

/** A changed path. `lines` are old-side (base) line numbers, or `'all'` when the whole file counts as changed. */
export interface Change {
  readonly file: string;
  readonly status: 'modified' | 'added' | 'deleted' | 'untracked' | 'binary';
  readonly lines: readonly LineRange[] | 'all';
}

/** Old-side lines a unified-diff hunk touches; a pure insertion after line `a` touches neighbours `a` and `a + 1`. */
export function hunkLines(oldStart: number, oldCount: number): LineRange {
  return oldCount === 0 ? [Math.max(1, oldStart), oldStart + 1] : [oldStart, oldStart + oldCount - 1];
}

/** Parse `git diff --unified=0 --no-renames` output into changes. */
export function parseUnifiedDiff(patch: string): Change[] {
  const out = new Map<string, { status: Change['status']; lines: LineRange[] }>();
  let cur: { status: Change['status']; lines: LineRange[] } | null = null;
  let status: Change['status'] = 'modified';
  let oldPath: string | null = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { cur = null; status = 'modified'; oldPath = null; continue; }
    if (line.startsWith('new file mode')) { status = 'added'; continue; }
    if (line.startsWith('deleted file mode')) { status = 'deleted'; continue; }
    if (line.startsWith('Binary files ')) {
      const m = /^Binary files (?:a\/(.+?)|\/dev\/null) and (?:b\/(.+?)|\/dev\/null) differ$/.exec(line);
      const p = m?.[2] ?? m?.[1];
      if (p !== undefined) out.set(p, { status: 'binary', lines: [] });
      continue;
    }
    if (line.startsWith('--- ')) {
      oldPath = line === '--- /dev/null' ? null : line.slice(6).replace(/\t$/, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = line === '+++ /dev/null' ? oldPath : line.slice(6).replace(/\t$/, '');
      if (p === null) continue;
      cur = out.get(p) ?? { status, lines: [] };
      out.set(p, cur);
      continue;
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (h !== null && cur !== null) cur.lines.push(hunkLines(Number(h[1]), h[2] === undefined ? 1 : Number(h[2])));
  }
  return [...out].map(([file, v]) => ({
    file,
    status: v.status,
    lines: v.status === 'modified' && v.lines.length === 0 ? 'all' : v.lines,
  }));
}

const git = (root: string, args: readonly string[]): string => {
  const r = spawnSync('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args], {
    cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, env: gitEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout;
};

/** Every change between `base` and the work tree: tracked edits with hunks, plus untracked files. */
export function gitChanges(root: string, base: string): Change[] {
  const diffArgs = ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', base, '--'];
  const changes = parseUnifiedDiff(git(root, diffArgs));
  const seen = new Set(changes.map((c) => c.file));
  const statusTokens = git(root, ['diff', '--name-status', '-z', '--no-renames', base, '--']).split('\0');
  for (let i = 0; i + 1 < statusTokens.length; i += 2) {
    const st = statusTokens[i];
    const file = statusTokens[i + 1];
    if (file === undefined || file === '' || seen.has(file)) continue;
    changes.push({ file, status: st === 'A' ? 'added' : st === 'D' ? 'deleted' : 'modified', lines: 'all' });
  }
  for (const file of git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0')) {
    if (file !== '') changes.push({ file, status: 'untracked', lines: 'all' });
  }
  return changes;
}

/** Parse `--hunks a.ts:10-12,a.ts:20` and `--files b.ts` into changes (a file with no hunk counts whole). */
export function explicitChanges(files: readonly string[], hunks: readonly string[]): Change[] {
  const byFile = new Map<string, LineRange[] | 'all'>();
  for (const h of hunks) {
    const m = /^(.+):(\d+)(?:-(\d+))?$/.exec(h);
    if (m === null || m[1] === undefined) throw new Error(`--hunks entry ${h} is not file:start[-end]`);
    const start = Number(m[2]);
    const end = m[3] === undefined ? start : Number(m[3]);
    if (!(start >= 1 && end >= start)) throw new Error(`--hunks entry ${h} has no valid line range`);
    const prev = byFile.get(m[1]);
    if (prev !== 'all') byFile.set(m[1], [...(prev ?? []), [start, end]]);
  }
  for (const f of files) if (!byFile.has(f)) byFile.set(f, 'all');
  return [...byFile].map(([file, lines]) => ({ file, status: 'modified', lines }));
}

export interface SymbolSelection {
  readonly mode: 'symbol' | 'full';
  /** Why the run went full; empty in symbol mode. */
  readonly reasons: readonly string[];
  readonly tests: readonly string[];
  /** Tests forced in because their recording is stale, exited non-zero at build time or does not exist. */
  readonly forced: readonly string[];
  readonly known: number;
  /** changed file -> tests that executed one of its changed lines. */
  readonly byFile: Readonly<Record<string, readonly string[]>>;
}

const overlaps = (a: readonly LineRange[], b: readonly LineRange[]): boolean => {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i];
    const y = b[j];
    if (x === undefined || y === undefined) break;
    if (x[1] < y[0]) i++;
    else if (y[1] < x[0]) j++;
    else return true;
  }
  return false;
};

/** Parse check for a changed code file: an unparseable edit breaks every importer regardless of executed lines. */
function parseProblem(text: string): string | null {
  const prev = Object.getOwnPropertyDescriptor(process, 'emitWarning');
  Object.defineProperty(process, 'emitWarning', { value: () => undefined, configurable: true, writable: true });
  try { stripTypeScriptTypes(text); return null; } catch (e) {
    return e instanceof Error ? e.message.split('\n')[0] ?? e.name : 'does not parse';
  } finally {
    if (prev !== undefined) Object.defineProperty(process, 'emitWarning', prev);
  }
}

export interface SelectInput {
  readonly map: SymbolMap;
  readonly changes: readonly Change[];
  /** Base blob sha of a path, or null when unknown at base; decides whether a recording is still fresh. */
  readonly baseSha: (file: string) => string | null;
  /** Current text of a changed file, or null when missing. */
  readonly currentText: (file: string) => string | null;
  /** Every test file of the repository (`repoTests`): the ones the map has never seen always run. */
  readonly repoTests?: readonly string[];
  /** The Node version that will run the tests; this process's own by default. */
  readonly node?: string;
}

/** Test files in the work tree, tracked or not, ignored ones left out. */
export function repoTests(root: string): string[] {
  const listed = git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0');
  return [...new Set(listed)].filter((f) => isTestFile(f) && existsSync(join(root, f))).toSorted();
}

/** Minimal tests for a change set, or every known test (fail-closed) with explicit reasons. */
export function selectSymbolTests(input: SelectInput): SymbolSelection {
  const { map, changes } = input;
  const known = Object.keys(map.tests).toSorted();
  const unseen = (input.repoTests ?? []).filter((t) => map.tests[t] === undefined);
  const node = input.node ?? process.version;
  const reasons: string[] = [];
  // Another V8 counts blocks in its own way, and another Node may take other branches.
  if (map.node !== node) reasons.push(`the map was recorded by Node ${map.node}, and this is ${node}: rebuild it`);
  const changedTests = new Set<string>();
  for (const c of changes) {
    if (c.status !== 'modified') reasons.push(`${c.file}: ${c.status} file, so its reach is unknown`);
    else if (isManifest(c.file)) reasons.push(`${c.file}: manifest or config, which can move every test`);
    else if (isTestFile(c.file) || map.tests[c.file] !== undefined) reasons.push(`${c.file}: a test file changed`);
    else if (map.cover[c.file] === undefined) {
      reasons.push(`${c.file}: no recorded test executed it (data, fixture, prose or untested code)`);
    } else if (!isCodeFile(c.file)) reasons.push(`${c.file}: not a code file`);
    else {
      const text = input.currentText(c.file);
      const problem = text === null ? 'unreadable' : parseProblem(text);
      if (problem !== null) reasons.push(`${c.file}: does not parse (${problem})`);
    }
    if (isTestFile(c.file) && c.status !== 'deleted' && input.currentText(c.file) !== null) changedTests.add(c.file);
  }
  if (changes.length === 0 && reasons.length === 0) {
    return { mode: 'symbol', reasons: [], tests: unseen.toSorted(), forced: unseen.toSorted(), known: known.length, byFile: {} };
  }
  const full = (): SymbolSelection => ({
    mode: 'full', reasons, tests: [...new Set([...known, ...changedTests, ...unseen])].toSorted(),
    forced: [], known: known.length, byFile: {},
  });
  if (reasons.length > 0) return full();
  const forced = new Set<string>(unseen);
  for (const [t, e] of Object.entries(map.tests)) if (e.exit !== 0 || input.baseSha(t) !== e.h) forced.add(t);
  for (const [src, byTest] of Object.entries(map.cover)) {
    const h = input.baseSha(src);
    for (const [t, e] of Object.entries(byTest)) if (e.h !== h) forced.add(t);
  }
  const byFile: Record<string, string[]> = {};
  const picked = new Set<string>(forced);
  for (const c of changes) {
    const hits = new Set<string>(), rows = Object.entries(map.cover[c.file] ?? {});
    // Hunk by hunk: a second edit that tests do reach says nothing about the one that none does.
    for (const hunk of c.lines === 'all' ? ['all' as const] : c.lines) {
      const reached = rows.filter(([, e]) => hunk === 'all' || overlaps(e.r, [hunk])).map(([t]) => t);
      for (const t of reached) { hits.add(t); picked.add(t); }
      if (reached.length === 0) {
        const where = hunk === 'all' ? c.file : `${c.file}:${hunk[0]}-${hunk[1]}`;
        reasons.push(`${where}: no recorded test executed these lines (an untaken branch or an uncalled function)`);
      }
    }
    if (hits.size === 0 && c.lines !== 'all' && c.lines.length === 0) reasons.push(`${c.file}: changed, but no line says where`);
    byFile[c.file] = [...hits].toSorted();
  }
  if (reasons.length > 0) return full();
  return {
    mode: 'symbol', reasons: [], tests: [...picked].toSorted(),
    forced: [...forced].toSorted(), known: known.length, byFile,
  };
}

/** Base blob shas from `git ls-tree -r <base>` (single call for the whole tree). */
export function gitBaseShas(root: string, base: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rec of git(root, ['ls-tree', '-r', '-z', '--full-tree', base]).split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [, type, sha] = rec.slice(0, tab).split(' ');
    if (type === 'blob' && sha !== undefined) out.set(rec.slice(tab + 1), sha);
  }
  return out;
}

const readText = (root: string, rel: string): string | null => {
  try { return readFileSync(join(root, rel), 'utf8'); } catch { return null; }
};

function main(argv: readonly string[]): Promise<number> | number {
  const [cmd, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true, strict: true,
    options: {
      map: { type: 'string' }, root: { type: 'string' }, base: { type: 'string' }, files: { type: 'string' },
      hunks: { type: 'string' }, json: { type: 'boolean' }, concurrency: { type: 'string' }, timeout: { type: 'string' },
    },
  });
  const root = values.root === undefined ? repoRoot(process.cwd()) : resolve(values.root);
  const mapPath = values.map === undefined ? join(symbolCacheDir(root), 'symbol-map.json') : resolve(values.map);
  if (cmd === 'build') {
    if (positionals.length === 0) {
      process.stderr.write('symbol-select build: name at least one test file\n');
      return 2;
    }
    return (async () => {
      const t0 = performance.now();
      const { map, runs } = await buildSymbolMap({
        root, tests: positionals,
        ...(values.concurrency === undefined ? {} : { concurrency: Number(values.concurrency) }),
        ...(values.timeout === undefined ? {} : { timeoutMs: Number(values.timeout) }),
      }, readSymbolMap(mapPath) ?? undefined);
      writeSymbolMap(mapPath, map);
      const red = runs.filter((r) => r.exit !== 0);
      const summary = {
        map: mapPath, tests: runs.length, red: red.map((r) => r.test),
        sources: Object.keys(map.cover).length, ms: Math.round(performance.now() - t0),
      };
      if (values.json === true) {
        process.stdout.write(`${JSON.stringify({ ...summary, runs })}\n`);
      } else {
        const suffix = red.length > 0 ? `; red (always selected): ${summary.red.join(', ')}` : '';
        process.stdout.write(
          `symbol-select: recorded ${summary.tests} test(s) over ${summary.sources} source file(s)`
            + ` in ${summary.ms} ms -> ${mapPath}${suffix}\n`,
        );
      }
      return 0;
    })();
  }
  if (cmd === 'select') {
    const t0 = performance.now();
    const map = readSymbolMap(mapPath);
    if (map === null) {
      process.stderr.write(`symbol-select: no map at ${mapPath}; run build first\n`);
      return 2;
    }
    const split = (s: string | undefined): string[] =>
      (s ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '');
    const explicit = values.files !== undefined || values.hunks !== undefined;
    let changes: Change[];
    let baseSha: (f: string) => string | null;
    if (explicit) {
      changes = explicitChanges(split(values.files), split(values.hunks));
      const changed = new Set(changes.map((c) => c.file));
      let disk: Map<string, string> | null = null;
      baseSha = (f) => {
        if (changed.has(f)) return map.tests[f]?.h ?? Object.values(map.cover[f] ?? {})[0]?.h ?? null;
        disk ??= gitBlobShas(
          root,
          [...new Set([...Object.keys(map.tests), ...Object.keys(map.cover)])].filter((x) => !changed.has(x)),
        );
        return disk.get(f) ?? null;
      };
    } else {
      const base = values.base ?? 'HEAD';
      changes = gitChanges(root, base);
      const shas = gitBaseShas(root, base);
      baseSha = (f) => shas.get(f) ?? null;
    }
    const sel = selectSymbolTests({ map, changes, baseSha, currentText: (f) => readText(root, f), repoTests: repoTests(root) });
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    if (values.json === true) {
      process.stdout.write(`${JSON.stringify({ ...sel, ms })}\n`);
    } else {
      if (sel.tests.length > 0) process.stdout.write(`${sel.tests.join('\n')}\n`);
      if (sel.mode === 'full') {
        process.stderr.write(
          `symbol-select: FULL (${sel.tests.length}/${sel.known}) in ${ms} ms, fail-closed:\n`
            + `${sel.reasons.map((r) => `  ${r}`).join('\n')}\n`,
        );
      } else {
        const forcedNote = sel.forced.length > 0 ? ` (${sel.forced.length} forced: stale, red or missing recording)` : '';
        process.stderr.write(
          `symbol-select: ${sel.tests.length}/${sel.known} test(s) for ${changes.length} changed file(s)`
            + ` in ${ms} ms${forcedNote}\n`,
        );
      }
    }
    return 0;
  }
  process.stderr.write(
    'usage: symbol-select.ts build <test-files...> | select [--base REV] [--files f1,f2]'
      + ' [--hunks f:10-12] [--json] [--map P] [--root DIR]\n',
  );
  return 2;
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void Promise.resolve(main(process.argv.slice(2)))
    .then((code) => { process.exitCode = code; return code; })
    .catch((e: unknown) => {
      process.stderr.write(`symbol-select: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 2;
    });
}
