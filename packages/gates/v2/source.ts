// The files gates-v2 reads: visible git files plus tracked-but-ignored files (audit 5.2).
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, type BigIntStats } from 'node:fs';
import { join, relative } from 'node:path';

export interface SourceSet {
  readonly files: readonly string[]; readonly trackedIgnored: readonly string[]; readonly git: boolean;
  readonly allVisible: readonly string[];
  /** Those of them that nothing ignores, or null where git does not list each one. */ readonly unhidden: readonly string[] | null;
  readonly sizes: ReadonlyMap<string, number>;
  /** What the listing saw of each file, and when it began. */ readonly stats: ReadonlyMap<string, BigIntStats>; readonly at: number;
}
const ALWAYS_SKIP = /(^|\/)(node_modules|\.git|\.out)(\/|$)/, NEVER = /(^|\/)(node_modules|\.git)(\/|$)/;

function globSource(glob: string): string {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? '';
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*'; else if (c === '?') re += '[^/]'; else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return re;
}
export function globTest(glob: string): (path: string) => boolean {
  const rx = new RegExp(`^${globSource(glob)}$`);
  return (p) => rx.test(p);
}
export function globAnyTest(globs: readonly string[]): (path: string) => boolean {
  if (globs.length === 0) return () => false;
  if (globs.length === 1) return globTest(globs[0] ?? '');
  const rx = new RegExp(`^(?:${globs.map(globSource).join('|')})$`);
  return (p) => rx.test(p);
}
function splitNul(raw: string): string[] {
  if (raw.length === 0) return [];
  const out: string[] = [];
  for (let start = 0; start < raw.length; ) {
    const nul = raw.indexOf('\0', start);
    if (nul < 0) { out.push(raw.slice(start)); break; }
    if (nul > start) out.push(raw.slice(start, nul));
    start = nul + 1;
  }
  return out;
}
function gitList(repo: string, args: readonly string[]): string[] | null {
  const gitArgs = ['-C', repo, '--no-optional-locks', '--literal-pathspecs', 'ls-files', '-z', ...args];
  const r = spawnSync('git', gitArgs, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? splitNul(r.stdout) : null;
}
function walk(root: string, dir = root, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name), rel = relative(root, p);
    if (!ALWAYS_SKIP.test(rel)) { if (e.isDirectory()) walk(root, p, out); else if (e.isFile()) out.push(rel); }
  }
  return out;
}
export function listSources(repo: string, exclude: readonly string[] = [], paths?: ReadonlySet<string>): SourceSet {
  const sizes = new Map<string, number>(), stats = new Map<string, BigIntStats>(), at = Date.now();
  if (paths?.size === 0) return { files: [], trackedIgnored: [], git: true, allVisible: [], unhidden: [], sizes, stats, at };
  const excluded = exclude.length > 0 ? globAnyTest(exclude) : null;
  const statFile = (p: string): boolean => {
    if (sizes.has(p)) return true;
    const st = lstatSync(join(repo, p), { throwIfNoEntry: false, bigint: true });
    if (!st?.isFile()) return false;
    sizes.set(p, Number(st.size)); stats.set(p, st); return true;
  };
  const keepAfterStat = (p: string): boolean => !ALWAYS_SKIP.test(p) && (!paths || paths.has(p)) && (!excluded || !excluded(p));
  const keepHidden = (p: string): boolean => !ALWAYS_SKIP.test(p) && (!paths || paths.has(p)) && statFile(p) && (!excluded || !excluded(p));
  const scope = paths ? ['--', ...paths] : [];
  const visible = gitList(repo, ['-c', '-o', '--exclude-standard', ...scope]);
  if (visible === null) {
    const allVisible = walk(repo).filter(statFile).toSorted();
    return { files: allVisible.filter(keepAfterStat), trackedIgnored: [], git: false, allVisible, unhidden: null, sizes, stats, at };
  }
  const ignored = gitList(repo, ['-c', '-i', '--exclude-standard', ...scope]), hidden = ignored ?? [];
  // git names a repository inside this one, and says nothing of the files in it; track it on the single lstat pass.
  let nested = false;
  const visibleFiles: string[] = [];
  for (const p of visible) {
    if (sizes.has(p)) { visibleFiles.push(p); continue; }
    const st = lstatSync(join(repo, p), { throwIfNoEntry: false, bigint: true });
    if (st?.isFile()) { sizes.set(p, Number(st.size)); stats.set(p, st); visibleFiles.push(p); }
    else if (st?.isDirectory()) nested = true;
  }
  const allVisible = visibleFiles.toSorted();
  const trackedIgnored = hidden.length > 0 ? hidden.filter(keepHidden).toSorted() : [];
  let files: string[];
  if (trackedIgnored.length === 0) {
    files = [];
    let prev: string | undefined;
    for (const p of allVisible) {
      if (p === prev) continue;
      prev = p;
      if (keepAfterStat(p)) files.push(p);
    }
  } else {
    const fileSet = new Set<string>();
    for (const p of allVisible) if (keepAfterStat(p)) fileSet.add(p);
    for (const p of trackedIgnored) fileSet.add(p);
    files = [...fileSet].toSorted();
  }
  const hiddenSet = hidden.length > 0 ? new Set(hidden) : null;
  let unhidden: string[] | null = null;
  if (!nested && ignored !== null) {
    unhidden = [];
    let prev: string | undefined;
    for (const p of allVisible) {
      if (p === prev) continue;
      prev = p;
      if ((!hiddenSet || !hiddenSet.has(p)) && !NEVER.test(p)) unhidden.push(p);
    }
  }
  return { files, trackedIgnored, git: true, allVisible, unhidden, sizes, stats, at };
}
