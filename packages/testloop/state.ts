// What an input looks like now, for cache keys. A file's sha256 is reused while its (size, mtime, ctime, inode)
// stamp is unchanged, so a warm lookup stats instead of reading; ctime moves on every write and `touch -d` cannot set
// it back. The whole-tree key (input kind T) hashes every file outside the generated and vendored directories.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { listFiles } from './glob.ts';
import { parseStamps, readJson } from './parse.ts';
import type { Input, Stamp } from './parse.ts';

export const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

/** Never part of the tree key: VCS metadata, dependencies, generated output and scratch (siso-check's IGNORED set). */
export const TREE_SKIP: ReadonlySet<string> = new Set(['.git', 'node_modules', '.out', 'scratch', '.siso', 'coverage']);

// Never downgrade trace evidence to a portable graph key that does not cover it.
export function covers(root: string, graph: readonly Input[], traced: readonly Input[]): boolean {
  const tree = graph.some((i) => i.kind === 'T');
  return traced.every((i) => {
    if (graph.some((g) => g.path === i.path && g.kind === i.kind)) return true;
    let path = root;
    return tree && i.path.split('/').every((part) => {
      path = join(path, part);
      return !TREE_SKIP.has(part) && !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
    });
  });
}
export interface Hashes {
  readonly file: (abs: string) => string | null; // file mode and content digest, or null for non-files
  readonly tree: () => string; // memoized between async phases
  readonly refresh: () => void;
  readonly save: () => void;
}

export function openHashes(root: string, storeFile: string, portable = false): Hashes {
  const stamps = parseStamps(readJson(storeFile));
  let treeKey: string | null = null;
  const file = (abs: string): string | null => {
    const st = statSync(abs, { throwIfNoEntry: false });
    if (!st?.isFile()) return null;
    const old = stamps.get(abs);
    const sha = old && old[0] === st.size && old[1] === st.mtimeMs && old[2] === st.ctimeMs && old[3] === st.ino ? old[4] : sha256(readFileSync(abs));
    const stamp: Stamp = [st.size, st.mtimeMs, st.ctimeMs, st.ino, sha];
    stamps.set(abs, stamp);
    return `${st.mode & 0o111}:${sha}`;
  };
  const tree = (): string => {
    treeKey ??= sha256(listFiles(root, (n) => TREE_SKIP.has(n), portable ? 'portable' : 'files')
      .map((p) => p.endsWith('/') ? p : `${p}\n${file(join(root, p)) ?? 'unreadable'}`).join('\n'));
    return treeKey;
  };
  const save = (): void => {
    mkdirSync(dirname(storeFile), { recursive: true });
    const tmp = `${storeFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ schema: 'siso.test-hashes/1', files: Object.fromEntries(stamps) })}\n`);
    renameSync(tmp, storeFile);
  };
  return { file, tree, save, refresh: () => { treeKey = null; } };
}

/** An input's state: file bytes, a listed directory's entries, a stat'ed directory, the tree key, or missing. */
export function inputState(root: string, input: Input, hashes: Hashes): string {
  if (input.kind === 'T') return `tree:${hashes.tree()}`;
  const abs = join(root, input.path);
  const st = statSync(abs, { throwIfNoEntry: false });
  if (!st) return 'missing';
  if (st.isFile()) return `file:${hashes.file(abs) ?? 'unreadable'}`;
  if (!st.isDirectory()) return 'other';
  if (input.kind === 'S' || input.kind === 'X') return 'dir';
  return `dir:${readdirSync(abs, { withFileTypes: true }).map((e) => `${e.name}${e.isDirectory() ? '/' : ''}`).toSorted().join('|')}`;
}

export const keyOf = (salt: string, inputs: readonly Input[], states: readonly string[]): string =>
  sha256(`${salt}\n${inputs.map((i, n) => `${i.kind} ${i.path} ${states[n] ?? ''}`).join('\n')}`);
