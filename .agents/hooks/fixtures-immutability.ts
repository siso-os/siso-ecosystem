// fixtures-immutability.ts: a test run must not change the fixtures it reads.
// Port of poteto-noodle/fixtures_immutability_test.go: hash every fixture file, run the suite, hash again,
// fail on any added, removed or modified file. A test that "fixes" its own fixture goes green on a lie.
//
//   node .agents/hooks/fixtures-immutability.ts [--cwd <dir>] [--root <rel>]... -- <suite command...>
//
// Exit: 0 suite passed and fixtures unchanged; 1 fixtures changed (or the suite failed, status passed through);
//       2 bad usage. With no --root the roots are every directory named fixtures, __fixtures__ or testdata.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Snapshot = ReadonlyMap<string, string>;
export interface SnapshotDiff { readonly added: string[]; readonly removed: string[]; readonly modified: string[] }

const SKIP = new Set(['node_modules', '.git', '.out']);
const FIXTURE_DIR_NAMES = new Set(['fixtures', '__fixtures__', 'testdata']);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Every directory under `cwd` named like a fixture directory, as posix-style paths relative to `cwd`. */
export function discoverFixtureRoots(cwd: string): string[] {
  const found: string[] = [];
  const visit = (abs: string): void => {
    for (const e of readdirSync(abs, { withFileTypes: true }).toSorted((a, b) => cmp(a.name, b.name))) {
      if (!e.isDirectory() || SKIP.has(e.name)) continue;
      const next = join(abs, e.name);
      if (FIXTURE_DIR_NAMES.has(e.name)) found.push(relative(cwd, next).split(sep).join('/'));
      else visit(next);
    }
  };
  visit(cwd);
  return found;
}

/** path (relative to cwd) -> sha256 of the bytes. Symlinks hash their target text and are never followed. */
export function snapshot(cwd: string, roots: readonly string[]): Snapshot {
  const out = new Map<string, string>();
  const visit = (abs: string): void => {
    const st = lstatSync(abs);
    const rel = relative(cwd, abs).split(sep).join('/');
    if (st.isSymbolicLink()) out.set(rel, `symlink:${sha256(readlinkSync(abs))}`);
    else if (st.isDirectory()) {
      for (const name of readdirSync(abs).toSorted(cmp)) if (!SKIP.has(name)) visit(join(abs, name));
    } else if (st.isFile()) out.set(rel, sha256(readFileSync(abs)));
  };
  for (const r of roots) {
    try { visit(resolve(cwd, r)); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return out;
}

export function diffSnapshots(before: Snapshot, after: Snapshot): SnapshotDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const [p, h] of after) {
    const was = before.get(p);
    if (was === undefined) added.push(p);
    else if (was !== h) modified.push(p);
  }
  for (const p of before.keys()) if (!after.has(p)) removed.push(p);
  return { added: added.toSorted(cmp), removed: removed.toSorted(cmp), modified: modified.toSorted(cmp) };
}

export const isClean = (d: SnapshotDiff): boolean => d.added.length + d.removed.length + d.modified.length === 0;

function formatDiff(d: SnapshotDiff): string {
  return [
    ...d.modified.map((p) => `  modified  ${p}`),
    ...d.added.map((p) => `  added     ${p}`),
    ...d.removed.map((p) => `  removed   ${p}`),
  ].join('\n');
}

export interface GuardResult { readonly status: number; readonly suiteStatus: number; readonly roots: string[]; readonly files: number; readonly diff: SnapshotDiff; readonly output: string }

/** Snapshot, run the suite, snapshot again. `run` is injectable so tests need not spawn a real runner. */
export function guard(opts: { cwd: string; roots?: readonly string[]; argv: readonly string[]; run?: (argv: readonly string[], cwd: string) => { status: number; output: string } }): GuardResult {
  const roots = opts.roots && opts.roots.length ? [...opts.roots] : discoverFixtureRoots(opts.cwd);
  const before = snapshot(opts.cwd, roots);
  const run = opts.run ?? ((argv, cwd) => {
    const [cmd, ...args] = argv;
    const env = { ...process.env };
    delete env['NODE_TEST_CONTEXT'];
    const r = spawnSync(cmd ?? '', args, { cwd, env, encoding: 'utf8', maxBuffer: 64 << 20 });
    return { status: r.status ?? (r.error ? 127 : 1), output: `${r.stdout}${r.stderr}` };
  });
  const ran = run(opts.argv, opts.cwd);
  const diff = diffSnapshots(before, snapshot(opts.cwd, roots));
  return { status: isClean(diff) ? ran.status : 1, suiteStatus: ran.status, roots, files: before.size, diff, output: ran.output };
}

function main(argv: string[]): number {
  const split = argv.indexOf('--');
  const flags = split < 0 ? argv : argv.slice(0, split);
  const suite = split < 0 ? [] : argv.slice(split + 1);
  let cwd = process.cwd();
  const roots: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === '--cwd') cwd = resolve(flags[++i] ?? '.');
    else if (flags[i] === '--root') roots.push(flags[++i] ?? '');
    else { process.stderr.write(`fixtures-immutability: unknown argument ${flags[i]}\n`); return 2; }
  }
  if (!suite.length) { process.stderr.write('usage: fixtures-immutability.ts [--cwd d] [--root rel]... -- <suite command...>\n'); return 2; }
  const r = guard({ cwd, roots, argv: suite });
  process.stdout.write(r.output);
  if (!isClean(r.diff)) {
    process.stderr.write(`fixtures-immutability: FAIL, ${r.diff.modified.length + r.diff.added.length + r.diff.removed.length} fixture file(s) changed while the suite ran:\n${formatDiff(r.diff)}\nFix: a test must copy a fixture to a temp dir before it writes; restore the files with git checkout.\nSee: .agents/hooks/fixtures-immutability.ts\n`);
    return 1;
  }
  process.stdout.write(`fixtures-immutability: ok, ${r.files} fixture file(s) in ${r.roots.length} root(s) unchanged\n`);
  return r.status;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
