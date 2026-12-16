// In-memory mutant schemata hook via Node 22 synchronous module.registerHooks().
// When loaded with `--import` and SISO_SCHEMATA_PATCH set, intercepts the target module URL in RAM with zero disk
// cloning. canUseSchemata() gates `--mode=auto` so any test doing fs/child_process/dynamic-import I/O falls back to
// fast-clone cleanly.
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
const IO_IMPORT = /(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)['"](?:node:)?(fs|fs\/promises|child_process|worker_threads|cluster|module|sqlite)['"]/;
const COMPUTED_IMPORT = /\bimport\s*\(\s*(?!['"])|\brequire\(\s*(?!['"])/;
const NAMED_EDGE = /^\s*(?:import|export)\s+(?!type\b)\{([^}]+)\}\s+from\s*['"]([^'"\n]+)['"]/gm;
const ANY_EDGE = /\bfrom\s*['"]([^'"\n]+)['"]|\bimport\s*['"]([^'"\n]+)['"]|\bimport\s*\(\s*['"]([^'"\n]+)['"]\s*\)/g;
const BARREL_STMT = /^\s*export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?)\s+from\s*['"][^'"\n]+['"]\s*;?\s*$/gm;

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

function hasIo(src: string): boolean {
  for (const line of src.split('\n')) {
    if (/^\s*import\s+type\b/.test(line)) continue;
    if (IO_IMPORT.test(line) || COMPUTED_IMPORT.test(line)) return true;
  }
  return false;
}

/** Whether `testCmd` is a plain `node --test <files>` command with no shell operators. */
export function isPlainNodeTest(testCmd: string): boolean {
  if (SHELL_META.test(testCmd)) return false;
  const parts = testCmd.trim().split(/\s+/);
  return parts[0] === 'node' && parts[1] === '--test' && !parts.some((p) => p === '-e' || p === '--eval' || p === '-p' || p === '--print');
}

/** True when a mutant over `relFile` can safely run in-memory via module.registerHooks (pure JS/TS unit closure). */
export function canUseSchemata(repo: string, relFile: string, testCmd: string): boolean {
  if (!JS_TS.test(relFile) || !isPlainNodeTest(testCmd)) return false;
  const testFiles = testCmd.trim().split(/\s+/).slice(2).filter((tok) => !tok.startsWith('-'));
  if (testFiles.length === 0) return false;
  const resolvedTests = testFiles.map((f) => relative(repo, resolve(repo, f)).split(sep).join('/'));
  if (resolvedTests.some((f) => f.startsWith('..') || !JS_TS.test(f) || !isFile(join(repo, f)))) return false;

  const seenAll = new Set<string>();
  const seenNames = new Map<string, Set<string>>();
  const stack: { file: string; names: readonly string[] | null }[] = resolvedTests.map((file) => ({ file, names: null }));
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { file, names } = item;
    if (seenAll.has(file)) continue;
    const abs = join(repo, file);
    if (!isFile(abs)) continue;
    const src = readFileSync(abs, 'utf8');
    const barrel = names !== null ? barrelMap(repo, file, src) : null;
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
    if (hasIo(src)) return false;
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
  return true;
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

// Hook activation when loaded into a child node process via `--import=.../schemata-hook.ts`.
const patchPath = process.env['SISO_SCHEMATA_PATCH'];
if (patchPath && existsSync(patchPath)) {
  const raw: unknown = JSON.parse(readFileSync(patchPath, 'utf8'));
  if (isObj(raw) && typeof raw['targetUrl'] === 'string' && typeof raw['source'] === 'string') {
    const targetUrl = raw['targetUrl'];
    const targetRealUrl = typeof raw['targetRealUrl'] === 'string' ? raw['targetRealUrl'] : targetUrl;
    const source = raw['source'];
    const hitFile = typeof raw['hitFile'] === 'string' ? raw['hitFile'] : '';
    registerHooks({
      load(url, context, nextLoad) {
        const clean = url.split('?')[0]?.split('#')[0] ?? url;
        if (clean === targetUrl || clean === targetRealUrl) {
          if (hitFile) {
            try { writeFileSync(hitFile, '1'); } catch (err) { process.stderr.write(`schemata-hook: hit write failed: ${String(err)}\n`); }
          }
          const base = nextLoad(url, context);
          return { format: base.format, source, shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    });
  }
}
