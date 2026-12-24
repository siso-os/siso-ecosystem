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

export function globTest(glob: string): (path: string) => boolean {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? '';
    if (c === '*' && glob[i + 1] === '*') { re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += glob[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*'; else if (c === '?') re += '[^/]'; else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const rx = new RegExp(`^${re}$`);
  return (p) => rx.test(p);
}
function gitList(repo: string, args: readonly string[]): string[] | null {
  const r = spawnSync('git', ['-C', repo, '--literal-pathspecs', 'ls-files', '-z', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.split('\0').filter((x) => x !== '') : null;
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
  const excluded = exclude.map(globTest);
  const statFile = (p: string): boolean => {
    if (sizes.has(p)) return true;
    const st = lstatSync(join(repo, p), { throwIfNoEntry: false, bigint: true });
    if (!st?.isFile()) return false;
    sizes.set(p, Number(st.size)); stats.set(p, st); return true;
  };
  const keep = (p: string): boolean => !ALWAYS_SKIP.test(p) && (!paths || paths.has(p)) && statFile(p) && !excluded.some((t) => t(p));
  const scope = paths ? ['--', ...paths] : [];
  const visible = gitList(repo, ['-c', '-o', '--exclude-standard', ...scope]);
  if (visible === null) {
    const allVisible = walk(repo).filter(statFile).toSorted();
    return { files: allVisible.filter(keep), trackedIgnored: [], git: false, allVisible, unhidden: null, sizes, stats, at };
  }
  const ignored = gitList(repo, ['-c', '-i', '--exclude-standard', ...scope]), hidden = ignored ?? [];
  const allVisible = visible.filter(statFile).toSorted();
  const files = [...new Set([...visible, ...hidden])].filter(keep).toSorted();
  // git names a repository inside this one, and says nothing of the files in it.
  const nested = visible.some((p) => !sizes.has(p) && lstatSync(join(repo, p), { throwIfNoEntry: false })?.isDirectory());
  const no = new Set(hidden), unhidden = nested || !ignored ? null : [...new Set(allVisible)].filter((p) => !no.has(p) && !NEVER.test(p));
  return { files, trackedIgnored: hidden.filter(keep).toSorted(), git: true, allVisible, unhidden, sizes, stats, at };
}
