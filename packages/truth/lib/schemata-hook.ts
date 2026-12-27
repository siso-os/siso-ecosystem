// In-memory mutant schemata hook via Node 22 synchronous module.registerHooks().
// When loaded with `--import` and SISO_SCHEMATA_PATCH set, intercepts the target module URL in RAM with zero disk
// cloning. canUseSchemata() gates `--mode=auto` so any test doing child_process/worker/dynamic-import I/O (and, unless
// the caller opts in with allowFs, fs I/O) falls back to fast-clone cleanly. A run that never loads the target (no hit
// file) is always re-run on disk, so a test that reads the source text instead of importing it is never judged in RAM.
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TestEvent } from 'node:test/reporters';

// ZERO repo imports in this file: importing any repo module before registerHooks() runs would pre-load it into
// Node's ESM cache unmutated. Keep this loader hook strictly `node:*` only.
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface SchemataPatch {
  readonly targetUrl: string;
  readonly targetRealUrl: string;
  readonly source: string;
  readonly hitFile: string;
}

const JS_TS = /\.[cm]?[jt]s$/;
const SHELL_META = /[;&|<>`$\n"'\\]/;
// A closure that can start another process (or load code through `module`) is never schemata-safe: a child reads repo
// files from disk, not from this process's module graph.
const SPAWN_IMPORT = /(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)['"](?:node:)?(child_process|worker_threads|cluster|module)['"]/;
// File-system access alone is schemata-safe only on request ({ allowFs: true }): the caller runs the test in a disposable
// copy and confirms every survivor on disk, because a test may read the target's source text instead of importing it.
const FS_IMPORT = /(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)['"](?:node:)?(fs|fs\/promises|sqlite)['"]/;
const COMPUTED_IMPORT = /\bimport\s*\(\s*(?!['"])|\brequire\(\s*(?!['"])/;
const NAMED_EDGE = /^\s*(?:import|export)\s+(?!type\b)\{([^}]+)\}\s+from\s*['"]([^'"\n]+)['"]/gm;
const ANY_EDGE = /\bfrom\s*['"]([^'"\n]+)['"]|\bimport\s*['"]([^'"\n]+)['"]|\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g;
const BARREL_STMT = /^\s*export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?)\s+from\s*['"][^'"\n]+['"]\s*;?\s*$/gm;
// Any write, directory-walk, or temp-file fs operation disqualifies in-place read-only-fs schemata (fail closed).
const WRITE_OR_WALK_FS = new RegExp(
  '\\b(?:writeFile|writeFileSync|appendFile|appendFileSync|mkdir|mkdirSync|mkdtemp|mkdtempSync|'
  + 'rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|cp|cpSync|'
  + 'chmod|chmodSync|chown|chownSync|symlink|symlinkSync|link|linkSync|truncate|truncateSync|'
  + 'createWriteStream|openSync|utimes|utimesSync|writev|makeTmp|'
  + 'readdir|readdirSync|opendir|opendirSync|glob|globSync)\\b|\\bfs\\.open\\s*\\(',
);
const SQLITE_DISK_OPEN = /new\s+DatabaseSync\s*\(\s*(?!['"]:memory:['"])/;
const DOT_OUT_REF = /['"`][^'"`]*\.out(?:\/|['"`])/;
const IMPORT_EXPORT_FROM = /(?:^|\n)\s*(?:import|export)\s+[\s\S]*?\bfrom\s*['"][^'"\n]+['"]/g;
const TARGET_SELF_READ = /\b(?:readFile|readFileSync)\s*\([^)]*(?:import\.meta\.url|import\.meta\.filename)/;

const isFile = (abs: string): boolean => existsSync(abs) && statSync(abs).isFile();

function resolveLocal(root: string, from: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const abs = join(root, dirname(from), spec);
  for (const cand of [abs, `${abs}.ts`, `${abs}.js`, join(abs, 'index.ts'), join(abs, 'index.js')]) {
    if (!isFile(cand)) continue;
    const rel = relative(root, cand);
    return rel.startsWith('..') || isAbsolute(rel) ? null : rel.split(sep).join('/');
  }
  return null;
}

function parseSpecifiers(raw: string): { orig: string; alias: string }[] {
  const out: { orig: string; alias: string }[] = [];
  for (const part of raw.split(',')) {
    const t = part.trim();
    if (!t || /^type\s+/.test(t)) continue;
    const m = /^(\w+)(?:\s+as\s+(\w+))?$/.exec(t);
    if (m && m[1]) out.push({ orig: m[1], alias: m[2] ?? m[1] });
  }
  return out;
}

function barrelMap(root: string, file: string, src: string): Map<string, { target: string; orig: string }> | null {
  const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  if (stripped.replace(BARREL_STMT, '').trim() !== '') return null;
  const map = new Map<string, { target: string; orig: string }>();
  for (const m of stripped.matchAll(NAMED_EDGE)) {
    const target = resolveLocal(root, file, m[2] ?? '');
    if (!target) continue;
    for (const s of parseSpecifiers(m[1] ?? '')) map.set(s.alias, { target, orig: s.orig });
  }
  return map;
}

/** 'spawn' for a child process, worker, `module` or a computed import; 'fs' for file-system access only; else null. */
function ioKind(src: string): 'spawn' | 'fs' | null {
  let fs = false;
  for (const line of src.split('\n')) {
    if (/^\s*import\s+type\b/.test(line)) continue;
    if (SPAWN_IMPORT.test(line) || COMPUTED_IMPORT.test(line)) return 'spawn';
    if (FS_IMPORT.test(line)) fs = true;
  }
  return fs ? 'fs' : null;
}

/** Whether `testCmd` is a plain `node --test <files>` or direct `node --test-<opt>=<val>... <files>` command with no shell operators. */
export function isPlainNodeTest(testCmd: string): boolean {
  if (SHELL_META.test(testCmd)) return false;
  const parts = testCmd.trim().split(/\s+/);
  if (parts[0] !== 'node' || parts.length < 3) return false;
  if (parts[1] === '--test') return !parts.some((p) => p === '-e' || p === '--eval' || p === '-p' || p === '--print');
  if (!parts[1]?.startsWith('--test-')) return false;
  const rest = parts.slice(1);
  return rest.every((p) => !p.startsWith('-') || (p.startsWith('--test-') && p.includes('='))) && rest.some((p) => !p.startsWith('-'));
}

/** The static import closure of a plain `node --test` command: every repo file it reads to load (barrels included) and
 *  'pure' (no I/O) or 'fs' (file-system access only). null when the command is not plain, a test file is missing, or
 *  the closure can start a process or compute an import. By default a barrel (a file of re-exports only) is followed just
 *  for the names taken from it; `full` follows every module a barrel loads, as a cache key must. */
export interface TestClosure { readonly files: readonly string[]; readonly kind: 'pure' | 'fs' }
export function testClosure(repo: string, testCmd: string, opts: { readonly full?: boolean } = {}): TestClosure | null {
  if (!isPlainNodeTest(testCmd)) return null;
  const testFiles = testCmd.trim().split(/\s+/).slice(1).filter((tok) => !tok.startsWith('-'));
  if (testFiles.length === 0) return null;
  const resolvedTests = testFiles.map((f) => relative(repo, resolve(repo, f)).split(sep).join('/'));
  if (resolvedTests.some((f) => f.startsWith('..') || !JS_TS.test(f) || !isFile(join(repo, f)))) return null;

  let fs = false;
  const read = new Set<string>();
  const seenAll = new Set<string>();
  const seenNames = new Map<string, Set<string>>();
  const stack: { file: string; names: readonly string[] | null }[] = resolvedTests.map((file) => ({ file, names: null }));
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { file, names } = item;
    if (seenAll.has(file)) continue;
    const abs = join(repo, file);
    if (!isFile(abs)) continue;
    const src = readFileSync(abs, 'utf8');
    read.add(file);
    const barrel = names !== null && opts.full !== true ? barrelMap(repo, file, src) : null;
    if (barrel !== null && names !== null) {
      let tracked = seenNames.get(file);
      if (!tracked) { tracked = new Set(); seenNames.set(file, tracked); }
      for (const n of names) {
        if (tracked.has(n)) continue;
        tracked.add(n);
        const hit = barrel.get(n);
        if (hit) stack.push({ file: hit.target, names: [hit.orig] });
      }
      continue;
    }
    seenAll.add(file);
    const io = ioKind(src);
    if (io === 'spawn') return null;
    if (io === 'fs') fs = true;
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const namedTargets = new Set<string>();
    for (const m of stripped.matchAll(NAMED_EDGE)) {
      const target = resolveLocal(repo, file, m[2] ?? '');
      const specs = parseSpecifiers(m[1] ?? '');
      if (!target || specs.length === 0) continue;
      namedTargets.add(target);
      stack.push({ file: target, names: specs.map((s) => s.orig) });
    }
    for (const line of stripped.split('\n')) {
      if (/^\s*(?:import|export)\s+type\b/.test(line)) continue;
      for (const m of line.matchAll(ANY_EDGE)) {
        const target = resolveLocal(repo, file, m[1] ?? m[2] ?? m[3] ?? '');
        if (target && !namedTargets.has(target)) stack.push({ file: target, names: null });
      }
    }
  }
  return { files: [...read].toSorted(), kind: fs ? 'fs' : 'pure' };
}

export type SchemataSafety = 'pure' | 'read-only-fs' | 'fs-unsafe' | 'spawn' | 'not-js-ts';

/** Classifies whether `relFile` under `testCmd` is fail-closed safe for in-RAM schemata:
 *  - 'pure': zero fs/spawn I/O in the static closure.
 *  - 'read-only-fs': fs/sqlite closure proven not to write, walk directories, reference `.out/`, open on-disk sqlite,
 *    or read the mutated target file from disk (preventing both live-tree writes and RAM-vs-disk false kills).
 *  - 'fs-unsafe' | 'spawn' | 'not-js-ts': must run on disk in an isolated clone. */
export function schemataSafety(repo: string, relFile: string, testCmd: string): SchemataSafety {
  if (!JS_TS.test(relFile)) return 'not-js-ts';
  const c = testClosure(repo, testCmd);
  if (c === null) return 'spawn';
  if (c.kind === 'pure') return 'pure';
  const targetRel = relFile.split(sep).join('/');
  const targetBase = basename(targetRel);
  for (const file of c.files) {
    const abs = join(repo, file);
    if (!isFile(abs)) return 'fs-unsafe';
    const src = readFileSync(abs, 'utf8');
    const stripped = src.split(/\/\*[\s\S]*?\*\//).join('').split(/\/\/[^\n]*/).join('');
    const body = stripped.split(IMPORT_EXPORT_FROM).join('');
    if (WRITE_OR_WALK_FS.test(body) || SQLITE_DISK_OPEN.test(body) || DOT_OUT_REF.test(body)) return 'fs-unsafe';
    if (FS_IMPORT.test(stripped)) {
      if (body.includes(targetBase) || body.includes(targetRel)) return 'fs-unsafe';
      if (file === targetRel && TARGET_SELF_READ.test(body)) return 'fs-unsafe';
    }
  }
  return 'read-only-fs';
}

/** True when a mutant over `relFile` can safely run in-memory via module.registerHooks: a pure JS/TS unit closure, or
 *  with `allowFs` one that also touches the file system (never one that spawns a process or computes an import).
 *  With `{ allowFs: true, failClosed: true }`, fs closures are admitted only when proven read-only and non-target-reading. */
export function canUseSchemata(
  repo: string,
  relFile: string,
  testCmd: string,
  opts: { readonly allowFs?: boolean; readonly failClosed?: boolean } = {},
): boolean {
  if (!JS_TS.test(relFile)) return false;
  if (opts.allowFs === true && opts.failClosed === true) {
    const safety = schemataSafety(repo, relFile, testCmd);
    return safety === 'pure' || safety === 'read-only-fs';
  }
  const c = testClosure(repo, testCmd);
  return c !== null && (c.kind === 'pure' || opts.allowFs === true);
}

/** Builds a SchemataPatch payload pointing at both resolved and realpath URLs for symlink-safe matching. */
export function buildSchemataPatch(absTarget: string, source: string, hitFile: string): SchemataPatch {
  const real = existsSync(absTarget) ? realpathSync(absTarget) : absTarget;
  return { targetUrl: pathToFileURL(absTarget).href, targetRealUrl: pathToFileURL(real).href, source, hitFile };
}

/** Returns child env with NODE_OPTIONS loading this hook and SISO_SCHEMATA_PATCH pointing to `patchFile`. */
export function schemataEnv(baseEnv: NodeJS.ProcessEnv, patchFile: string): NodeJS.ProcessEnv {
  const hookUrl = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
  const flag = `--import=${hookUrl}`;
  const prev = baseEnv['NODE_OPTIONS']?.trim() ?? '';
  return { ...baseEnv, SISO_SCHEMATA_PATCH: patchFile, NODE_OPTIONS: prev ? `${prev} ${flag}` : flag };
}

// Each virtual test entry has its own ESM graph. Only the two stateless builtins are shared.
// The caller admits a direct, synchronous test and a leaf target. Enforce those edges again at
// resolution time so an unexpected dependency cannot enter the worker's shared module cache.
async function runBatch(test: string, target: string, sources: readonly string[], hitFile: string): Promise<void> {
  const { run } = await import('node:test');
  const { AssertionError } = await import('node:assert');
  const { isDeepStrictEqual } = await import('node:util');
  // A second line of defence behind admission. Compare descriptors without invoking getters.
  const globals = () => Object.getOwnPropertyNames(globalThis).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  const before = globals();
  const text = readFileSync(test, 'utf8');
  const files = sources.map((_, i) => `${test}.${i}.ts`);
  const entries = new Map(files.map((file, i) => [pathToFileURL(file).href, `${target}?variant=${i}`]));
  const variants = new Map(sources.map((source, i) => [`${target}?variant=${i}`, source]));
  const hit = new Set<string>();
  const hooks = registerHooks({
    resolve(spec, context, next) {
      if (entries.has(spec)) return { url: spec, shortCircuit: true };
      const parent = context.parentURL ?? '';
      if (variants.has(parent)) throw new Error('unexpected target dependency');
      const variant = entries.get(parent);
      if (variant === undefined || spec === 'node:test' || spec === 'node:assert/strict') return next(spec, context);
      if (next(spec, context).url !== target) throw new Error('unexpected test dependency');
      return { url: variant, shortCircuit: true };
    },
    load(url, context, next) {
      if (entries.has(url)) return { format: 'module-typescript', source: text, shortCircuit: true };
      const source = variants.get(url);
      if (source === undefined) return next(url, context);
      hit.add(url);
      return { format: 'module-typescript', source, shortCircuit: true };
    },
  });
  try {
    const cases = new Map(files.map(file => [file, { names: new Array<string>(), killed: false, uncertain: false }]));
    const stream: AsyncIterable<TestEvent> = run({ files, isolation: 'none', concurrency: 1 });
    let complete = false, seen = 0, failed = 0, invalid = false;
    for await (const event of stream) {
      if (event.type === 'test:stdout' || event.type === 'test:stderr') invalid = true;
      if (event.type === 'test:summary') {
        const c = event.data.counts;
        complete = c.tests === seen && c.topLevel === seen && c.passed + failed === seen && !c.suites && !c.cancelled && !c.skipped && !c.todo;
      }
      if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
      const d = event.data, row = cases.get(d.file ?? '');
      if (!row || d.nesting !== 0 || d.skip !== undefined || d.todo !== undefined) { invalid = true; continue; }
      seen++;
      row.names.push(d.name);
      if (event.type === 'test:fail') {
        failed++;
        if (event.data.details.error.cause instanceof AssertionError) row.killed = true;
        else row.uncertain = true;
      }
    }
    // The first graph is a clean control. A missing import, exception or incomplete run never earns a verdict.
    const [control, ...rows] = cases.values();
    if (!complete || invalid || hit.size !== sources.length || !isDeepStrictEqual(before, globals())) return;
    if (!control?.names.length || control.killed || control.uncertain) return;
    const names = JSON.stringify(control.names);
    writeFileSync(hitFile, rows.map(row => row.uncertain || JSON.stringify(row.names) !== names ? '?' : row.killed ? 'K' : 'S').join(''));
  } finally { hooks.deregister(); }
}

// Hook activation when loaded into a child node process via `--import=.../schemata-hook.ts`.
const patchPath = process.env['SISO_SCHEMATA_PATCH'];
if (patchPath && existsSync(patchPath)) {
  const raw: unknown = JSON.parse(readFileSync(patchPath, 'utf8'));
  if (isObj(raw) && typeof raw['targetUrl'] === 'string' && typeof raw['source'] === 'string') {
    const targetUrl = raw['targetUrl'];
    const targetRealUrl = typeof raw['targetRealUrl'] === 'string' ? raw['targetRealUrl'] : targetUrl;
    const source = raw['source'];
    const hitFile = typeof raw['hitFile'] === 'string' ? raw['hitFile'] : '';
    const variants = raw['variants'];
    if (typeof raw['test'] === 'string' && Array.isArray(variants) && variants.every((v): v is string => typeof v === 'string')) {
      void runBatch(raw['test'], targetRealUrl, [source, ...variants], hitFile).catch(() => { process.exitCode = 1; });
    } else registerHooks({
      load(url, context, nextLoad) {
        const clean = url.split('?')[0]?.split('#')[0] ?? url;
        if (clean === targetUrl || clean === targetRealUrl) {
          if (hitFile) {
            try { writeFileSync(hitFile, '1'); } catch (err) { process.stderr.write(`schemata-hook: hit write failed: ${String(err)}\n`); }
          }
          const base = nextLoad(url, context);
          // The planted source still has its types, so its format is what the file is, not what a hook before this one made of it: on Node 22
          // siso-test's strip-cache.ts answers `module`, and until 25 Dec 2026 every mistake was red there for its first type, and `killed`.
          return { format: context.format ?? base.format, source };
        }
        return nextLoad(url, context);
      },
    });
  }
}
