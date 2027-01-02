#!/usr/bin/env node
// siso-shipped-hash: D(c), the hash of what a release ships or executes (FABLE-2 §3.3), and the Z/DELTA class of b -> h.
//   siso-shipped-hash.ts --base DIR|--base-ref REF --head DIR|--head-ref REF [--repo DIR] [--json]
// D(c) = sha256 over (a) every source file reachable by relative import from the runtime entries, normalised by
// module.stripTypeScriptTypes, then comments and whitespace (packages/truth/lib/strip.ts); type-only imports vanish
// with the types, so a types file is not shipped; (b) raw bytes of the lockfile, migrations and runtime config.
// Entries and raw globs come from shipped.json { entries, raw } in the BASE tree, else package.json bin/main/exports.
// Z (D(h) = D(b)): the shipped program is byte-identical, production cannot regress. DELTA: behaviour may change.
// Known limit: dead code inside a reachable file still counts (no tree shaking): deleting it is DELTA, never Z.
// Exit 0 = Z, 1 = DELTA, 2 = usage or unreadable tree.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join, posix } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { parseJson } from '../../../contract/contract.api.ts';
import { normalizeSource } from '../../../truth/index.ts';
import { arr, isObj, matchesAny, sha256, walk } from '../lib/util.ts';

export type Tree = { readonly read: (path: string) => string | null; readonly list: () => readonly string[] };
export type Shipped = { readonly hash: string; readonly files: ReadonlyMap<string, string> };
export type Compare = { readonly class: 'Z' | 'DELTA'; readonly baseHash: string; readonly headHash: string; readonly changedRuntimeFiles: readonly string[] };

export function dirTree(root: string): Tree {
  return { read: (p) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : null), list: () => walk(root) };
}
export function gitTree(repo: string, ref: string): Tree {
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'ignore'] });
  return { read: (p) => { try { return git('show', `${ref}:${p}`); } catch { return null; } }, list: () => git('ls-tree', '-r', '--name-only', ref).split('\n')
    .filter(Boolean) };
}

const CODE = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/;
const TS = /\.(?:[cm]?ts|tsx)$/;
const SPEC = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\1/g;

function stripTypes(src: string): string {
  const warn = process.emitWarning.bind(process);
  process.emitWarning = (() => undefined); // stripTypeScriptTypes is experimental on 22
  try { return stripTypeScriptTypes(src, { mode: 'strip' }); } catch { return src; } finally { process.emitWarning = warn; }
}
export const normalize = (path: string, src: string): string => normalizeSource(TS.test(path) ? stripTypes(src) : src, path);

function resolveSpec(from: string, spec: string, tree: Tree): string {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  for (const c of [base, `${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.js`]) if (tree.read(c) !== null) return c;
  return `unresolved:${base}`;
}

export function shippedConfig(tree: Tree): { entries: string[]; raw: string[] } {
  const cfg = parseJson(tree.read('shipped.json') ?? 'null');
  if (isObj(cfg)) return { entries: arr(cfg['entries']).map(String), raw: arr(cfg['raw']).map(String) };
  const pkg = parseJson(tree.read('package.json') ?? '{}');
  const p = isObj(pkg) ? pkg : {};
  const vals = (v: unknown): string[] => (typeof v === 'string' ? [v] : isObj(v) ? Object.values(v).flatMap(vals) : []);
  return { entries: [...vals(p['main']), ...vals(p['bin']), ...vals(p['exports'])].map((e) => posix.normalize(e)),
    raw: ['package-lock.json', 'migrations/**'] };
}

/** D(c) over one tree, with per-file hashes so a DELTA names what changed. */
export function shippedHash(tree: Tree, config = shippedConfig(tree)): Shipped {
  const files = new Map<string, string>();
  const queue = [...config.entries];
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    if (files.has(path)) continue;
    const src = path.startsWith('unresolved:') ? null : tree.read(path);
    if (src === null) { files.set(path, 'missing'); continue; }
    if (!CODE.test(path)) { files.set(path, sha256(src)); continue; }
    const norm = normalize(path, src);
    files.set(path, sha256(norm));
    for (const m of norm.matchAll(SPEC)) queue.push(resolveSpec(path, m[2] ?? '', tree));
  }
  for (const path of tree.list()) if (!files.has(path) && matchesAny(path, config.raw)) files.set(path, sha256(tree.read(path) ?? ''));
  const lines = [...files].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([p, h]) => `${h} ${p}`);
  return { hash: sha256(lines.join('\n')), files };
}

/** Classifies b -> h; the shipped config is read from b only, so h cannot narrow what counts as shipped. */
export function compare(base: Tree, head: Tree): Compare {
  const config = shippedConfig(base);
  const b = shippedHash(base, config);
  const h = shippedHash(head, config);
  const changed = [...new Set([...b.files.keys(), ...h.files.keys()])].filter((p) => b.files.get(p) !== h.files.get(p)).toSorted();
  return { class: b.hash === h.hash ? 'Z' : 'DELTA', baseHash: b.hash, headHash: h.hash, changedRuntimeFiles: changed };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const usage = (msg: string): never => {
    console.error(`siso-shipped-hash: ${msg}\nusage: siso-shipped-hash.ts --base DIR|--base-ref REF --head DIR|--head-ref REF [--repo DIR] [--json]`);
    process.exit(2);
  };
  let v: Record<string, string | boolean | undefined> = {};
  try {
    v = parseArgs({ options: { base: { type: 'string' }, head: { type: 'string' }, 'base-ref': { type: 'string' }, 'head-ref': { type: 'string' },
      repo: { type: 'string', default: '.' }, json: { type: 'boolean' } } }).values;
  } catch (e) { usage(String(e)); }
  const side = (dir: unknown, ref: unknown, name: string): Tree => {
    if (typeof dir === 'string') return existsSync(dir) && statSync(dir).isDirectory() ? dirTree(dir) : usage(`--${name} ${dir} is not a directory`);
    if (typeof ref === 'string') return gitTree(String(v['repo']), ref);
    return usage(`--${name} or --${name}-ref required`);
  };
  const run = (): Compare => {
    try { return compare(side(v['base'], v['base-ref'], 'base'), side(v['head'], v['head-ref'], 'head')); }
    catch (e) { return usage(`unreadable tree: ${String(e)}`); }
  };
  const result = run();
  console.log(v['json'] ? JSON.stringify(result) : `${result.class} ${result.baseHash.slice(0, 12)} -> ${result.headHash.slice(0, 12)}`
    + `${result.changedRuntimeFiles.length ? `\n  ${result.changedRuntimeFiles.join('\n  ')}` : ''}`);
  process.exit(result.class === 'Z' ? 0 : 1);
}
