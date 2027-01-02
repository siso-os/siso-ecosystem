// Deliver a staged kit commit onto a client branch from origin/<default>.
// Child commands (sync, install, doctor, verify) get PATH, HOME, TMPDIR, LANG, TZ=UTC, SISO_KIT, SISO_NATIVE_BIN_DIR + SISO_DELIVER_ENV.
// Without that folder a gate takes the machine's own checker, of any age: valid SQL was refused by the one from the release before (30 Dec 2026).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, NATIVE_TSC, parseJson } from '../contract/contract.api.ts';
import { tapFailures } from '../teeth/index.ts';
import { KIT_ROOT, readLock, resolveUpstream, staleMinorFindings, type KitLock } from './kit.ts';
import { installMachineGuard } from './machine-guard.ts';

const NATIVE = [...['tsgo', 'oxlint', 'ast-grep'].map((name) => `node_modules/.bin/${name}`), NATIVE_TSC];
const CHECK_SCHEMA = 'siso.autoupdate-check/1', BASE_ENV = ['PATH', 'HOME', 'XDG_CACHE_HOME', 'TMPDIR', 'LANG', 'SISO_NATIVE_BIN_DIR'] as const;
/** Paths an update may never write: live/frozen (any case), kit.lock params.protectedPaths, SISO_FROZEN_PATHS. */
const FROZEN = /(?:^|\/)(?:live|frozen)(?:\/|$)/i, SHA40 = /^[0-9a-f]{40}$/, VER_TAG = /^v\d+\.\d+\.\d+$/;
export interface UpdateFinding { readonly code: string; readonly message: string }
export interface CheckReport { readonly schema: string; readonly upToDate: boolean; readonly upstream: string; readonly findings: UpdateFinding[] }
export interface UpdateOptions { readonly upstreamVersion?: string; readonly remote?: string; readonly minFreeGb?: number }
export interface EdgeRef { readonly ref: string; readonly findings: UpdateFinding[] }
export interface DeliverOptions {
  readonly kitRoot?: string; readonly ref?: string | undefined; readonly dryRun?: boolean | undefined; readonly syncCmds?: readonly (readonly string[])[]
  readonly doctorCmd?: readonly string[]; readonly captureCmd?: readonly string[]; readonly frozen?: readonly string[]
  /** Leave the client's own tests to its pull request: the result is then never `readyToAutoMerge` by itself. */
  readonly skipVerify?: boolean | undefined
}
export interface DeliverResult {
  readonly ok: boolean; readonly reason?: string; readonly ref?: string; readonly from?: string; readonly base?: string
  readonly branch?: string; readonly ms?: number; readonly findings?: number; readonly held?: number; readonly topRules?: readonly (readonly [string, number])[]
  /** The first finding of each rule, whole: who has to mend it reads the file and the fix here, and runs nothing to learn them. */
  readonly first?: readonly Readonly<Record<string, string>>[]
  readonly kept?: readonly string[]; readonly readyToAutoMerge?: boolean; readonly existing?: boolean
  readonly proven?: boolean; readonly testCount?: number; readonly verifyReason?: string; readonly dryRun?: boolean
}
export interface CmdRun { ok: boolean; status: number | null; signal: NodeJS.Signals | null; error?: Error; out: string; stdout: string }
/** NODE_TEST_CONTEXT goes: under a parent `node --test` it makes a child `node --test` run nothing and exit 0. */
export const run = (cwd: string, cmd: readonly string[], env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: undefined, TZ: 'UTC' },
  opts: { timeout?: number; maxBuffer?: number } = {}): CmdRun => {
  const r = spawnSync(cmd[0] ?? '', cmd.slice(1), { cwd, encoding: 'utf8', env, maxBuffer: opts.maxBuffer ?? 1 << 26, timeout: opts.timeout });
  const stdout = r.stdout ?? '', extra = [r.error ? String(r.error) : '', r.signal ? `signal ${r.signal}` : ''].filter(Boolean).join(' ');
  const out = `${stdout}${r.stderr ?? ''}${extra ? `\n${extra}` : ''}`.trim();
  return { ok: r.status === 0 && r.error === undefined, status: r.status, signal: r.signal, ...(r.error ? { error: r.error } : {}), out, stdout };
};
export const git = (cwd: string, ...args: string[]): CmdRun => run(cwd, ['git', ...args]);
const revOk = (cwd: string, r: string): CmdRun => git(cwd, 'rev-parse', '--verify', '--quiet', r);
export const removeWt = (repo: string, dir: string): void => {
  git(repo, 'worktree', 'remove', '--force', dir); rmSync(dir, { recursive: true, force: true });
};
export const deliverEnv = (kitRoot: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { TZ: 'UTC', SISO_KIT: kitRoot };
  const extra = (base['SISO_DELIVER_ENV'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const k of [...BASE_ENV, ...extra]) if (k !== 'TZ' && k !== 'SISO_KIT' && base[k] !== undefined) env[k] = base[k];
  return env;
};
const formatFailure = (label: string, r: CmdRun, limit = 20): string => {
  const code = r.error ? String(r.error) : `exit ${String(r.status)}${r.signal ? ` (${r.signal})` : ''}`;
  const fails = tapFailures(r.out, 12), seen = new Set(fails), budget = Math.max(0, limit - fails.length);
  const tail = budget > 0 ? r.out.split('\n').map((l) => l.trimEnd()).filter((l) => l && !seen.has(l)).slice(-budget) : [];
  return `${label}: ${code}${fails.length + tail.length > 0 ? `\n${[...fails, ...tail].join('\n')}` : ''}`;
};
const parseTestCount = (text: string): number => {
  const m = [...text.matchAll(/^verify: (?:GREEN|RED) \(.*?tests (?:GREEN|RED): (\d+) tests\b/gm)].at(-1)
    ?? [...text.matchAll(/strict-test-assert: (?:GREEN|RED) \((\d+) tests\b/gm)].at(-1)
    ?? [...text.matchAll(/^(?:#|ℹ) tests (\d+)$/gm)].at(-1);
  return m?.[1] === undefined ? 0 : Number(m[1]);
};
const matchesProtected = (p: string, e: string): boolean => {
  const n = e.replace(/^\.\//, '').replace(/\/+$/, '');
  return n !== '' && (p === n || p.startsWith(`${n}/`));
};
/** Paths this staged change may not write, of those it wrote; `touched` is everything it wrote. */
export function frozenPaths(stage: string, extra: readonly string[] = []): { readonly touched: string[]; readonly blocked: string[] } {
  const prefixes = [...extra, ...(process.env['SISO_FROZEN_PATHS'] ?? '').split(',').filter(Boolean)];
  const touched = [...new Set([...git(stage, 'ls-files', '-m', '-d', '-o', '--exclude-standard').out.split('\n'),
    ...git(stage, 'diff', '--cached', '--name-only').out.split('\n')].filter(Boolean))];
  return { touched, blocked: touched.filter((p) => FROZEN.test(p) || prefixes.some((f) => matchesProtected(p, f))) };
}
const readJsonText = (t: string): unknown => {
  try { return parseJson(t.slice(Math.max(0, t.indexOf('{')))); } catch (e) { if (e instanceof SyntaxError) return null; throw e; }
};
const readLockAt = (repo: string, rev: string): KitLock | string => {
  const raw = git(repo, 'show', `${rev}:kit.lock`);
  if (!raw.ok) return `kit.lock missing at ${rev.slice(0, 12)}: ${raw.out}`;
  const tmp = mkdtempSync(join(tmpdir(), 'siso-lock-'));
  try { writeFileSync(join(tmp, 'kit.lock'), raw.stdout); return readLock(tmp); } finally { rmSync(tmp, { recursive: true, force: true }); }
};
function remoteVersion(repo: string, remote: string): string | null {
  const r = git(repo, 'ls-remote', '--tags', '--refs', remote);
  const tags = r.ok ? [...r.out.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)$/gm)].map((m) => m[1] ?? '') : [];
  const key = (v: string): number => v.split('.').reduce((n, p) => n * 1e6 + Number(p), 0);
  return tags.toSorted((a, b) => key(a) - key(b)).at(-1) ?? null;
}
export function checkUpdates(repo: string, opts: UpdateOptions = {}): CheckReport {
  const findings: UpdateFinding[] = [], add = (code: string, message: string): void => { findings.push({ code, message }); };
  const fromRemote = opts.remote === undefined ? null : remoteVersion(repo, opts.remote);
  const upstream = opts.upstreamVersion ?? fromRemote ?? resolveUpstream(repo).version;
  if (opts.remote !== undefined && fromRemote === null) add('UPSTREAM_UNKNOWN', 'No published version resolved from the requested remote.');
  if (existsSync(join(repo, 'kit.lock'))) {
    const lock = readLock(repo);
    if (typeof lock === 'string') add('KIT_LOCK_INVALID', lock);
    else for (const f of staleMinorFindings(repo, lock, { upstreamVersion: upstream, upstreamRef: '' })) add('KIT_DRIFT', f.message);
  } else add('KIT_MISSING', 'No kit.lock. Run siso-kit init before checking for updates.');
  for (const path of NATIVE) {
    const bin = join(repo, path);
    if (existsSync(bin) && !run(repo, [bin, '--version']).ok) {
      add('NATIVE_BINARY_BROKEN', `${basename(path)} --version fails on ${process.platform}-${process.arch}: npm ci`);
    }
  }
  const floor = opts.minFreeGb ?? 15, fs = statfsSync(repo), freeGb = (fs.bavail * fs.bsize) / 1024 ** 3;
  if (freeGb < floor) add('DISK_BELOW_FLOOR', `${freeGb.toFixed(1)} GiB free, floor ${floor} GiB (siso disk status)`);
  return { schema: CHECK_SCHEMA, upToDate: findings.length === 0, upstream, findings };
}
/** The kit's HEAD when deliverable: committed (clean tree) and pushed (on a remote-tracking branch, so CI can fetch it). */
export function edgeRef(kitRoot: string = KIT_ROOT): EdgeRef {
  const findings: UpdateFinding[] = [], ref = git(kitRoot, 'rev-parse', 'HEAD').out;
  if (!SHA40.test(ref)) return { ref: '', findings: [{ code: 'KIT_NO_HEAD', message: `${kitRoot} is not a git checkout` }] };
  if (git(kitRoot, 'status', '--porcelain').out !== '') findings.push({ code: 'KIT_DIRTY', message: 'uncommitted changes: deliver only a committed kit' });
  if (git(kitRoot, 'branch', '-r', '--contains', ref).out === '') {
    findings.push({ code: 'KIT_UNPUBLISHED', message: `${ref.slice(0, 12)} is on no remote branch: push it first (CI checks bedrockRef out of the remote)` });
  }
  return { ref, findings };
}
function resolveTargetKit(kitRoot: string, requested?: string):
  { ok: true; ref: string; root: string; cleanup: () => void } | { ok: false; reason: string; ref?: string } {
  if (requested === undefined) {
    const edge = edgeRef(kitRoot);
    return edge.findings.length > 0 ? { ok: false, reason: edge.findings.map((f) => `${f.code}: ${f.message}`).join('; '), ref: edge.ref }
      : { ok: true, ref: edge.ref, root: kitRoot, cleanup: () => {} };
  }
  if (!SHA40.test(requested) && !VER_TAG.test(requested)) return { ok: false, reason: `INVALID_REF: expected 40-hex commit or vX.Y.Z, got ${requested}` };
  if (git(kitRoot, 'remote', 'get-url', 'origin').ok) {
    const f = git(kitRoot, 'fetch', '--quiet', '--tags', 'origin');
    if (!f.ok) return { ok: false, reason: formatFailure('KIT_FETCH_FAILED', f, 5) };
  }
  if (!revOk(kitRoot, 'refs/remotes/origin/main^{commit}').ok) return { ok: false, reason: 'KIT_NO_ORIGIN_MAIN: kit has no origin/main' };
  const sha = revOk(kitRoot, VER_TAG.test(requested) ? `refs/tags/${requested}^{commit}` : `${requested}^{commit}`).out;
  if (!SHA40.test(sha)) return { ok: false, reason: `REF_NOT_FOUND: ${requested}` };
  if (!git(kitRoot, 'merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main').ok) {
    return { ok: false, reason: `REF_NOT_ON_MAIN: ${requested} (${sha.slice(0, 12)}) is not an ancestor of origin/main`, ref: sha };
  }
  if (sha === git(kitRoot, 'rev-parse', 'HEAD').out && git(kitRoot, 'status', '--porcelain').out === '') {
    return { ok: true, ref: sha, root: kitRoot, cleanup: () => {} };
  }
  const kitStage = mkdtempSync(join(tmpdir(), 'siso-kit-wt-')), added = git(kitRoot, 'worktree', 'add', '-q', '--detach', kitStage, sha);
  const cleanup = (): void => removeWt(kitRoot, kitStage);
  if (!added.ok) { rmSync(kitStage, { recursive: true, force: true }); return { ok: false, reason: formatFailure('KIT_WORKTREE_FAILED', added, 5), ref: sha }; }
  if (existsSync(join(kitStage, 'package-lock.json'))) {
    const inst = run(kitStage, ['npm', 'ci', '--ignore-scripts'], deliverEnv(kitStage));
    if (!inst.ok) { cleanup(); return { ok: false, reason: formatFailure('KIT_INSTALL_FAILED', inst), ref: sha }; }
  }
  return { ok: true, ref: sha, root: kitStage, cleanup };
}
function resolveClientBase(repo: string): { ok: true; sha: string } | { ok: false; reason: string } {
  const fetched = git(repo, 'fetch', '--quiet', 'origin');
  if (!fetched.ok) {
    const origin = git(repo, 'remote', 'get-url', 'origin');
    return { ok: false, reason: !origin.ok ? `NO_ORIGIN: ${origin.out || 'client has no origin remote'}` : formatFailure('FETCH_FAILED', fetched, 5) };
  }
  let ref = git(repo, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD').out;
  if (!ref) {
    const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(git(repo, 'ls-remote', '--symref', 'origin', 'HEAD').stdout);
    ref = m?.[1] ? `origin/${m[1]}` : ['origin/main', 'origin/master'].find((r) => revOk(repo, `refs/remotes/${r}^{commit}`).ok) ?? '';
  }
  const sha = ref ? revOk(repo, `refs/remotes/${ref}^{commit}`).out : '';
  return SHA40.test(sha) ? { ok: true, sha } : { ok: false, reason: 'BASE_NOT_FOUND: cannot resolve origin default branch' };
}
/** The first finding of each rule, at most five: the words of it, for a message to whoever has to mend it. */
function firstOfEach(found: readonly unknown[]): Record<string, string>[] {
  const seen = new Set<unknown>(), first: Record<string, string>[] = [];
  for (const f of found) {
    if (!isRecord(f) || seen.has(f['rule'])) continue;
    seen.add(f['rule']);
    first.push(Object.fromEntries(['rule', 'file', 'message', 'fix'].flatMap((k) => { const v = f[k]; return typeof v === 'string' ? [[k, v]] : []; })));
  }
  return first.slice(0, 5);
}

/** Stage a kit commit from client origin/<default> in a detached worktree, install, run doctor and verify, update branch idempotently. */
export function deliverEdge(repo: string, opts: DeliverOptions = {}): DeliverResult {
  const t0 = performance.now(), kit = resolveTargetKit(opts.kitRoot ?? KIT_ROOT, opts.ref);
  if (!kit.ok) return { ok: false, reason: kit.reason, ...(kit.ref ? { ref: kit.ref } : {}) };
  try {
    const baseRes = resolveClientBase(repo);
    if (!baseRes.ok) return { ok: false, reason: baseRes.reason, ref: kit.ref };
    const lock = readLockAt(repo, baseRes.sha);
    if (typeof lock === 'string') return { ok: false, reason: `KIT_LOCK_INVALID: ${lock}`, ref: kit.ref, base: baseRes.sha };
    const branch = `kit/edge-${kit.ref.slice(0, 7)}`, meta = { ref: kit.ref, from: lock.bedrockRef, base: baseRes.sha, branch };
    const upToDate = { ok: true, reason: 'UP_TO_DATE', ref: kit.ref, from: lock.bedrockRef, base: baseRes.sha, readyToAutoMerge: false };
    if (lock.bedrockRef === kit.ref) return upToDate;
    // A client pinned to a later commit than this release is never moved back. An unknown pin is delivered to as before.
    if (SHA40.test(lock.bedrockRef) && git(kit.root, 'merge-base', '--is-ancestor', kit.ref, lock.bedrockRef).ok) return { ...upToDate, reason: 'AHEAD' };
    if (opts.dryRun === true) return { ok: true, dryRun: true, ...meta };
    const env = deliverEnv(kit.root), node = process.execPath, stage = mkdtempSync(join(tmpdir(), 'siso-land-wt-'));
    const made = git(repo, 'worktree', 'add', '-q', '--detach', stage, baseRes.sha);
    if (!made.ok) { rmSync(stage, { recursive: true, force: true }); return { ok: false, reason: formatFailure('WORKTREE_FAILED', made, 5), ...meta }; }
    const kept: string[] = [], counts = new Map<string, number>();
    const done = (r: DeliverResult): DeliverResult => { removeWt(repo, stage); return r; };
    const fail = (reason: string): DeliverResult => done({ ok: false, reason, ...meta });
    try {
      for (const cmd of opts.syncCmds ?? [[node, join(kit.root, 'bin/siso-kit.ts'), 'sync', '.']]) {
        const x = run(stage, cmd, env);
        kept.push(...[...x.out.matchAll(/^ {2}kept (\S+):/gm)].map((m) => m[1] ?? ''));
        if (!x.ok && !(opts.syncCmds === undefined && /^sync: \d+ updated, \d+ unchanged, \d+ kept local edits$/m.test(x.out))) {
          return fail(formatFailure('SYNC_FAILED', x, 10));
        }
      }
      const frozenNow = () => frozenPaths(stage, [...(opts.frozen ?? []), ...(lock.params.protectedPaths ?? [])]);
      const { touched, blocked } = frozenNow();
      if (blocked.length > 0) return fail(`FROZEN_PATH_BLOCKED: ${blocked.slice(0, 5).join(', ')}`);
      if (touched.length === 0) {
        if (revOk(repo, `refs/heads/${branch}^{tree}`).out === git(repo, 'rev-parse', `${baseRes.sha}^{tree}`).out) git(repo, 'branch', '-D', '-q', branch);
        return done(upToDate);
      }
      if (existsSync(join(stage, 'package-lock.json')) && !existsSync(join(stage, 'node_modules'))) {
        const inst = run(stage, ['npm', 'ci', '--ignore-scripts'], env);
        if (!inst.ok) return fail(formatFailure('INSTALL_FAILED', inst));
      }
      const kitCmd = [node, join(stage, '.agents', 'siso-kit.ts')];
      const ask = () => {
        const d = run(stage, opts.doctorCmd ?? [...kitCmd, 'doctor', '.', '--json'], env, { maxBuffer: 1 << 28 }), report = readJsonText(d.stdout);
        return { d, report, found: isRecord(report) && Array.isArray(report['findings']) ? report['findings'] : null };
      };
      let { d, report, found } = ask();
      // Nothing but the kit changed here, so a finding is a new check on old code: held on a list that only shrinks, it stops no
      // upgrade. What may never be held stays a finding. A refusal leaves every finding standing, as without a list.
      const capture = opts.captureCmd ?? [...kitCmd, 'upgraded', '.', '--capture'];
      if (found !== null && found.length > 0 && run(stage, capture, env).ok) ({ d, report, found } = ask());
      if (found === null || (d.status !== 0 && d.status !== 1) || d.error !== undefined) return fail(formatFailure('DOCTOR_CRASHED', d));
      const after = frozenNow().blocked;
      if (after.length > 0) return fail(`FROZEN_PATH_BLOCKED: ${after.slice(0, 5).join(', ')}`);
      const held = isRecord(report) && typeof report['held'] === 'number' ? report['held'] : 0;
      for (const f of found) { const r = isRecord(f) && typeof f['rule'] === 'string' ? f['rule'] : '?'; counts.set(r, (counts.get(r) ?? 0) + 1); }
      const total = found.length, clean = d.status === 0 && isRecord(report) && report['ok'] === true && total === 0 && kept.length === 0;
      git(stage, 'add', '-A', '--', '.', ':!node_modules');
      const c = git(stage, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `kit: edge ${kit.ref.slice(0, 12)} (siso deliver; ${total} finding(s))`);
      if (!c.ok) return fail(formatFailure('COMMIT_FAILED', c, 5));
      const newCommit = git(stage, 'rev-parse', 'HEAD').out, newTree = git(stage, 'rev-parse', 'HEAD^{tree}').out;
      const oldTree = revOk(repo, `refs/heads/${branch}^{tree}`), existing = oldTree.ok && oldTree.out === newTree;
      if (!existing && git(repo, 'symbolic-ref', '--quiet', '--short', 'HEAD').out === branch) return fail(`BRANCH_CHECKED_OUT: ${branch} is checked out`);
      const cand = readLock(stage), proofsOff = typeof cand === 'string' ? lock.params.proofsOff !== undefined : cand.params.proofsOff !== undefined;
      let readyToAutoMerge = false, testCount = 0, proven = false, verifyReason: string | undefined;
      if (clean && opts.skipVerify === true) verifyReason = "VERIFY_SKIPPED: left to the pull request's checks";
      else if (clean && typeof cand !== 'string' && cand.bedrockRef === kit.ref) {
        const v = run(stage, ['npm', 'run', 'verify'], env, { timeout: 300_000, maxBuffer: 1 << 26 });
        const st = git(stage, 'status', '--porcelain', '--', '.', ':!node_modules');
        const cleanTree = st.ok && st.out === '' && git(stage, 'rev-parse', 'HEAD').out === newCommit;
        testCount = parseTestCount(v.out);
        proven = !proofsOff && testCount > 0;
        readyToAutoMerge = v.ok && cleanTree && testCount > 0;
        verifyReason = !v.ok ? formatFailure('VERIFY_FAILED', v)
          : !cleanTree ? 'VERIFY_DIRTY: verify modified the working tree or HEAD'
          : testCount === 0 ? 'VERIFY_NO_TESTS: verify passed but ran 0 tests' : undefined;
      }
      if (!existing) {
        const upd = git(repo, 'update-ref', `refs/heads/${branch}`, newCommit);
        if (!upd.ok) return fail(formatFailure('UPDATE_REF_FAILED', upd, 5));
      }
      const topRules = [...counts].toSorted((x, y) => y[1] - x[1]).slice(0, 5);
      return done({ ok: true, ...meta, findings: total, ...(held ? { held } : {}), topRules, kept, ms: Math.round(performance.now() - t0),
        first: firstOfEach(found),
        readyToAutoMerge, proven, testCount, ...(existing ? { existing: true } : {}), ...(verifyReason ? { verifyReason } : {}) });
    } catch (err) { return fail(`UNEXPECTED_ERROR: ${err instanceof Error ? err.message : String(err)}`); }
  } finally { kit.cleanup(); }
}
/** `siso deliver <client-dir> [--ref <40-hex|vX.Y.Z>] [--dry-run] [--skip-verify]`: prints DeliverResult JSON; exit 0 ok, 1 refused, 2 usage.
 *  `siso deliver --machine` installs the newest release's guard for every checkout on this machine (machine-guard.ts); once it
 *  is there, each delivery of a release renews it. */
export function deliverMain(args: readonly string[], home: string = homedir(), kitRoot: string = KIT_ROOT): number {
  let parsed;
  const flag = { type: 'boolean' } as const;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, options: { 'dry-run': flag, 'skip-verify': flag, machine: flag, ref: { type: 'string' } } });
  } catch (e) { process.stderr.write(`siso deliver: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  const target = parsed.positionals[0];
  if (parsed.values.machine === true && target === undefined && parsed.values.ref === undefined) {
    const got = installMachineGuard(kitRoot, home);
    process.stdout.write(`${JSON.stringify(got, null, 2)}\n`);
    return got.ok ? 0 : 1;
  }
  if (target === undefined) {
    process.stderr.write('usage: siso deliver <client-dir> [--ref <40-hex|vX.Y.Z>] [--dry-run] [--skip-verify]\n       siso deliver --machine\n'
      + '  env: SISO_DELIVER_ENV=VAR1,VAR2 adds allowlisted env vars for child commands\n');
    return 2;
  }
  const { ref, 'dry-run': dryRun, 'skip-verify': skipVerify } = parsed.values;
  const res = deliverEdge(resolve(target), { ref, dryRun, skipVerify, kitRoot });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  if (dryRun !== true && ref !== undefined && res.ref !== undefined) {
    const guard = installMachineGuard(kitRoot, home, { renew: res.ref });
    if (guard.reason !== 'NOT_INSTALLED') process.stderr.write(`siso deliver: this machine's guard: ${guard.reason} ${guard.version ?? ''}\n`);
  }
  return res.ok ? 0 : 1;
}
