#!/usr/bin/env node
// Kit-owned launcher, stamped as .agents/siso-kit.ts by siso-kit. It finds the kit (a siso-ecosystem checkout, formerly
// siso-bedrock) and runs it, so `npm run verify` works on commit #1 with nothing exported by hand.
// PINNED: only a kit whose own git HEAD equals kit.lock's bedrockRef AND whose work tree is clean is ever imported.
//   - An explicit $SISO_KIT / $SISO_BEDROCK is strict: it is the pinned kit or the launcher exits 2 before importing a
//     byte of it (P15, V05). There is no unpinned escape: SISO_KIT_UNPINNED is refused everywhere.
//   - Otherwise every known checkout is tried (the kit store, kitRoot, .siso/kit-root.local, ./.siso-kit, ./.bedrock,
//     ../siso-ecosystem, ../siso-bedrock) and the first CLEAN one AT the pinned commit runs. When none is (a shared
//     checkout moved on, or carries an uncommitted edit: re-audit #3, E5), the pinned commit is materialized once into
//     the kit store ($SISO_KIT_STORE, default ~/.cache/siso-kit/<bedrockRef>) by a local clone of whichever checkout
//     has it, or from the public repo ($SISO_KIT_ORIGIN) when none does, with its packages, and that runs. The dirty or
//     moved checkout is never imported and never touched. So re-pinning a client is one kit.lock edit; no checkout is
//     kept in step by hand and no machine is set up by hand.
//   `node .agents/siso-kit.ts --kit-path` prints the resolved pinned kit directory (for package.json scripts).
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = join('bin', 'siso-kit.ts');

function readLock(): { kitRoot: string | null; ref: string } {
  const lock = join(repo, 'kit.lock');
  if (!existsSync(lock)) return { kitRoot: null, ref: '' };
  try {
    const v: unknown = JSON.parse(readFileSync(lock, 'utf8'));
    const get = (k: string): unknown => (typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined);
    const root = get('kitRoot'), ref = get('bedrockRef');
    return { kitRoot: typeof root === 'string' && root ? resolve(repo, root) : null, ref: typeof ref === 'string' && /^[0-9a-f]{40}$/.test(ref) ? ref : '' };
  } catch (error) {
    if (error instanceof SyntaxError) return { kitRoot: null, ref: '' };
    throw error;
  }
}

/** The kit's own commit and whether its work tree is clean: a checkout whose top level IS the kit directory (a kit nested in
 *  another repo has no commit of its own). Untracked files count as dirt: an added module is as foreign as an edited one. */
function ownHead(dir: string): { head: string; dirty: string } {
  const git = (...args: string[]): { ok: boolean; out: string } => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }); return { ok: r.status === 0, out: r.status === 0 ? r.stdout : '' }; };
  const top = git('rev-parse', '--show-toplevel').out.trim();
  if (top === '' || realpathSync(top) !== realpathSync(dir)) return { head: '', dirty: '' };
  const head = git('rev-parse', 'HEAD').out.trim();
  const status = git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none');
  const dirty = status.ok ? status.out.split('\n').filter(Boolean).slice(0, 3).map((l) => l.slice(3)).join(', ') : 'git status failed';
  return { head: /^[0-9a-f]{40}$/.test(head) ? head : '', dirty };
}

function readLocalKitRoot(): string | null {
  const p = join(repo, '.siso', 'kit-root.local');
  if (!existsSync(p)) return null;
  const line = readFileSync(p, 'utf8').trim();
  return line ? resolve(repo, line) : null;
}

const lock = readLock();
const git = (dir: string, ...args: string[]): { ok: boolean; out: string } => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return { ok: r.status === 0, out: r.status === 0 ? r.stdout.trim() : '' };
};
const cacheHome = process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache');
const STORE = process.env['SISO_KIT_STORE'] ? resolve(process.env['SISO_KIT_STORE']) : join(cacheHome, 'siso-kit');
const stored = lock.ref === '' ? null : join(STORE, lock.ref);
const ORIGIN = process.env['SISO_KIT_ORIGIN'] || 'https://github.com/siso-os/siso-ecosystem';

/** The lockfile without the kit's own version (its first two), the only part most releases change. */
function wants(kit: string): string {
  const lockfile = join(kit, 'package-lock.json'), own = /"version": "[^"]*"/;
  return existsSync(lockfile) ? readFileSync(lockfile, 'utf8').replace(own, '').replace(own, '') : '';
}

/** Copy the packages of a stored version that wants the same ones: they are 280 of the 300 MB a version takes. `cp` shares the
 *  files on disk where it can (APFS, btrfs, XFS), so the copy takes no room; Node's own copy never does on macOS. npm writes
 *  .package-lock.json last, so it marks a whole install; a link leads to a checkout, whose packages may have moved on. */
function borrow(kit: string, to: string): boolean {
  const whole = (dir: string): boolean => existsSync(join(dir, 'node_modules/.package-lock.json')) && !lstatSync(join(dir, 'node_modules')).isSymbolicLink();
  const twin = readdirSync(STORE).filter((d) => /^[0-9a-f]{40}$/.test(d)).map((d) => join(STORE, d)).find((d) => whole(d) && wants(d) === wants(kit));
  if (twin === undefined) return false;
  const share = process.platform === 'darwin' ? ['-c', '-R'] : ['-a', '--reflink=auto'];
  if (spawnSync('cp', [...share, join(twin, 'node_modules'), to], { stdio: 'ignore', timeout: 120_000 }).status === 0) return true;
  rmSync(to, { recursive: true, force: true }); // npm starts from an empty folder
  return false;
}

/** The kit's own packages (its linters), installed as the stamped CI job installs them. They are built beside the kit and
 *  moved in, so two launchers never write one folder. A failure is said and left for the next run: most commands need none. */
function install(kit: string): void {
  if (!existsSync(join(kit, 'package-lock.json')) || existsSync(join(kit, 'node_modules'))) return;
  const tmp = mkdtempSync(`${kit}.npm-`);
  for (const f of ['package.json', 'package-lock.json']) copyFileSync(join(kit, f), join(tmp, f));
  const npm = (...args: string[]): boolean => spawnSync('npm', args, { cwd: tmp, encoding: 'utf8', timeout: 180_000 }).status === 0;
  let ok = borrow(kit, join(tmp, 'node_modules'))
    || (npm('ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund') && npm('rebuild', '@ast-grep/cli'));
  try {
    if (ok) {
      rmSync(join(kit, 'node_modules'), { force: true }); // a link an older launcher left, whose target is gone
      renameSync(join(tmp, 'node_modules'), join(kit, 'node_modules'));
    }
  } catch {
    ok = existsSync(join(kit, 'node_modules')); // another launcher finished first: its copy is the same
  }
  rmSync(tmp, { recursive: true, force: true });
  // The engine of the gates comes with the kit. One that cannot be got now is asked for again by the check that needs it.
  if (ok && existsSync(join(kit, 'bin/siso-one-pass.ts'))) {
    spawnSync(process.execPath, ['bin/siso-one-pass.ts', 'fetch'], { cwd: kit, stdio: 'ignore', timeout: 60_000 });
  }
  if (!ok) {
    process.stderr.write("siso-kit: the kit's packages did not install; the next run tries again.\n"
      + `Fix: run npm ci in ${kit} to see why.\nSee: package-lock.json there\n`);
  }
}

/** Put the pinned commit into the store (atomic rename): from the first checkout that has it, else from the public repo.
 *  A commit id names its content, so where it came from cannot change what runs. Returns the store dir, or null. */
function materialize(ref: string, sources: readonly string[]): string | null {
  const dest = join(STORE, ref);
  const repos = sources.filter((src) => existsSync(src) && git(src, 'rev-parse', '--git-dir').ok);
  const has = (src: string): boolean => git(src, 'cat-file', '-e', `${ref}^{commit}`).ok;
  const from = repos.find(has) ?? repos.find((src) => git(src, 'fetch', '-q', 'origin', ref).ok) ?? ORIGIN;
  process.stderr.write(`siso-kit: getting the pinned kit ${ref.slice(0, 12)}, once for this machine.\n`);
  mkdirSync(STORE, { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const runGit = (args: readonly string[], cwd?: string): boolean =>
    spawnSync('git', cwd ? ['-C', cwd, ...args] : [...args], { encoding: 'utf8', timeout: 120_000, env }).status === 0;
  // Remote origins (GitHub, ssh, file://) serve one pinned commit at --depth=1 instead of cloning the full history,
  // with no promisor remote; fall back to a full clone when a server refuses fetching an arbitrary SHA.
  const shallow = (): boolean => {
    rmSync(tmp, { recursive: true, force: true });
    return runGit(['init', '-q', tmp])
      && runGit(['remote', 'add', 'origin', from], tmp)
      && runGit(['fetch', '-q', '--depth=1', 'origin', ref], tmp)
      && runGit(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', ref], tmp);
  };
  // Hardlinked objects when the store shares a filesystem with a local checkout, a plain copy when it does not.
  const clone = (mode: string): boolean => {
    rmSync(tmp, { recursive: true, force: true });
    return runGit(['clone', '-q', mode, '--no-checkout', from, tmp]);
  };
  const cloned = (!existsSync(from) && shallow())
    || ((clone('--local') || clone('--no-hardlinks')) && runGit(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', ref], tmp));
  if (!cloned) { rmSync(tmp, { recursive: true, force: true }); return null; }
  try { renameSync(tmp, dest); } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    if (!existsSync(dest)) throw error; // another launcher won the race to the same commit: use its copy
  }
  return existsSync(join(dest, ENTRY)) ? dest : null;
}

const explicit = [process.env['SISO_KIT'], process.env['SISO_BEDROCK']].filter((p): p is string => Boolean(p)).map((p) => resolve(repo, p));
const tried = explicit.length > 0 ? explicit : [
  stored,
  lock.kitRoot,
  readLocalKitRoot(),
  join(repo, '.siso-kit'),
  join(repo, '.bedrock'),
  // The kit's sibling checkout: siso-ecosystem since v2.0.0, siso-bedrock as the legacy name (audit D3).
  resolve(repo, '..', 'siso-ecosystem'),
  resolve(repo, '..', 'siso-bedrock'),
].filter((p): p is string => p !== null);
const found = tried.filter((p) => existsSync(join(p, ENTRY)));
const first = found[0];
if (first === undefined && (explicit.length > 0 || lock.ref === '')) {
  process.stderr.write(`siso-kit: the kit was not found (tried ${tried.join(', ')}).\nFix: set SISO_KIT to the kit checkout, or check it out at ./.siso-kit (the stamped CI workflow does).\nSee: kit.lock kitRoot\n`);
  process.exit(2);
}
const pinnedClean = (p: string): boolean => { const o = ownHead(p); return lock.ref !== '' && o.head === lock.ref && o.dirty === ''; };
const searched = (): string => found.find(pinnedClean) ?? (lock.ref === '' ? null : materialize(lock.ref, tried.filter((p) => p !== stored))) ?? first ?? '';
const kit = explicit.length > 0 ? (first ?? '') : searched();
if (kit === '') {
  process.stderr.write(`siso-kit: the pinned kit ${lock.ref} is in no checkout (tried ${tried.join(', ')}) and could not be fetched from ${ORIGIN}.\n`
    + 'Fix: check the network and run it again, or re-pin with node <kit>/bin/siso-kit.ts sync . and commit kit.lock.\nSee: kit.lock bedrockRef\n');
  process.exit(2);
}
if (kit !== first && first !== undefined && explicit.length === 0) {
  process.stderr.write(`siso-kit: ${first} is not the clean pinned kit; running ${kit} (kit.lock bedrockRef ${lock.ref.slice(0, 12)})\n`);
}
const own = ownHead(kit);
const escape = process.env['SISO_KIT_UNPINNED'] === '1' ? ' SISO_KIT_UNPINNED is refused: there is no unpinned run.' : '';
if (lock.ref === '' || own.head !== lock.ref) {
  process.stderr.write(`siso-kit: kit commit mismatch: ${kit} is at ${own.head || 'no commit of its own'}, kit.lock pins ${lock.ref || 'nothing'}.${escape}\n`
    + `Fix: check the kit out at the pinned commit, or re-pin deliberately with node <kit>/bin/siso-kit.ts sync . and commit kit.lock.\nSee: kit.lock bedrockRef\n`);
  process.exit(2);
}
if (own.dirty !== '') {
  process.stderr.write(`siso-kit: kit work tree is dirty: ${kit} is at the pinned commit but has uncommitted changes (${own.dirty}).${escape}\n`
    + `Fix: commit or discard the kit's changes (git -C ${kit} status), then re-pin with sync if you committed.\nSee: kit.lock bedrockRef\n`);
  process.exit(2);
}
if (kit === stored) install(kit);
if (process.argv[2] === '--kit-path') { process.stdout.write(`${kit}\n`); process.exit(0); }
const mod: unknown = await import(pathToFileURL(join(kit, ENTRY)).href);
const main: unknown = typeof mod === 'object' && mod !== null ? Reflect.get(mod, 'main') : undefined;
if (typeof main !== 'function') {
  process.stderr.write(`siso-kit: ${join(kit, ENTRY)} exports no main().\nFix: update the kit checkout.\n`);
  process.exit(2);
}
const code: unknown = await Reflect.apply(main, undefined, [process.argv.slice(2)]);
process.exitCode = typeof code === 'number' ? code : 1;
