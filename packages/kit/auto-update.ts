// Verify a staged kit on a separate branch. Only a verified candidate may advertise merge readiness.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { GRAFTABLE_MODULES, upgradeGraftModules } from './adopt.ts';
import type { GraftUpgrade } from './adopt.ts';
import { KIT_ROOT, readLock, resolveUpstream, staleMinorFindings } from './kit.ts';

const CHECK_SCHEMA = 'siso.autoupdate-check/1';
const NATIVE = ['tsgo', 'oxlint', 'ast-grep'];
/** Paths an update may never write: LIVE/frozen trees, plus $SISO_FROZEN_PATHS (comma-separated prefixes). */
const FROZEN = /(?:^|\/)(?:live|LIVE|frozen)(?:\/|$)/;

export interface UpdateFinding { readonly code: string; readonly message: string }
export interface CheckReport { readonly schema: string; readonly upToDate: boolean; readonly upstream: string; readonly findings: UpdateFinding[] }
export interface UpdateOptions {
  readonly upstreamVersion?: string; readonly remote?: string; readonly minFreeGb?: number; readonly dryRun?: boolean
  readonly syncCmds?: readonly (readonly string[])[]; readonly verifyCmd?: readonly string[]
  readonly frozen?: readonly string[]
}
export interface UpdateResult {
  readonly ok: boolean; readonly reason?: string; readonly branch?: string; readonly rolledBack?: boolean
  readonly readyToAutoMerge?: boolean; readonly dryRun?: boolean; readonly check?: CheckReport
}

const run = (cwd: string, cmd: readonly string[]): { ok: boolean; out: string } => {
  const [bin, ...args] = cmd;
  // Under a parent `node --test`, NODE_TEST_CONTEXT makes a child `node --test` run nothing and exit 0.
  const r = spawnSync(bin ?? '', args, { cwd, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, TZ: 'UTC' } });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? String(r.error) : ''}`.trim() };
};
const git = (cwd: string, ...args: string[]): { ok: boolean; out: string } => run(cwd, ['git', ...args]);

/** The newest vX.Y.Z tag on `remote` (git ls-remote --tags), or null when unreachable. */
function remoteVersion(repo: string, remote: string): string | null {
  const r = git(repo, 'ls-remote', '--tags', '--refs', remote);
  const tags = r.ok ? [...r.out.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)$/gm)].map((m) => m[1] ?? '') : [];
  const key = (v: string): number => v.split('.').reduce((n, p) => n * 1e6 + Number(p), 0);
  return tags.toSorted((a, b) => key(a) - key(b)).at(-1) ?? null;
}

export function checkUpdates(repo: string, opts: UpdateOptions = {}): CheckReport {
  const findings: UpdateFinding[] = [];
  const add = (code: string, message: string): void => { findings.push({ code, message }); };
  const fromRemote = opts.remote === undefined ? null : remoteVersion(repo, opts.remote);
  const upstream = opts.upstreamVersion ?? fromRemote ?? resolveUpstream(repo).version;
  if (opts.remote !== undefined && fromRemote === null) add('UPSTREAM_UNKNOWN', 'No published version resolved from the requested remote.');
  if (existsSync(join(repo, 'kit.lock'))) {
    const lock = readLock(repo);
    if (typeof lock === 'string') add('KIT_LOCK_INVALID', lock);
    else for (const f of staleMinorFindings(repo, lock, { upstreamVersion: upstream, upstreamRef: '' })) add('KIT_DRIFT', f.message);
  } else add('KIT_MISSING', 'No kit.lock. Run siso-kit init before checking for updates.');
  for (const name of NATIVE) {
    const bin = join(repo, 'node_modules', '.bin', name);
    const where = `${process.platform}-${process.arch}`;
    if (existsSync(bin) && !run(repo, [bin, '--version']).ok) add('NATIVE_BINARY_BROKEN', `${name} --version fails on ${where}: npm ci`);
  }
  const floor = opts.minFreeGb ?? 15;
  const fs = statfsSync(repo);
  const freeGb = (fs.bavail * fs.bsize) / 1024 ** 3;
  if (freeGb < floor) add('DISK_BELOW_FLOOR', `${freeGb.toFixed(1)} GiB free, floor ${floor} GiB (siso disk status)`);
  return { schema: CHECK_SCHEMA, upToDate: findings.length === 0, upstream, findings };
}

/** Cut `branch` from `base` in a temp worktree, run the syncs, refuse a frozen path, run `gate` (a reason fails it), and
 *  commit with `message` (null: nothing to commit). Any failure deletes the branch; the checked-out tree is never touched. */
type Sync = readonly string[] | ((stage: string) => { ok: boolean; out: string });
function landOnBranch(repo: string, branch: string, base: string, syncs: readonly Sync[], frozenPrefixes: readonly string[],
  gate: (stage: string) => string | null, message: (touched: number) => string | null,
  synced: (r: { ok: boolean; out: string }) => boolean = (r) => r.ok,
  afterCommit?: (stage: string) => void): { ok: boolean; reason?: string; rolledBack?: boolean } {
  const stage = mkdtempSync(join(tmpdir(), 'siso-land-wt-'));
  const made = git(repo, 'worktree', 'add', '-q', '-b', branch, stage, base);
  if (!made.ok) { rmSync(stage, { recursive: true, force: true }); return { ok: false, reason: `BRANCH_EXISTS: ${made.out}` }; }
  const cleanup = (): void => { git(repo, 'worktree', 'remove', '--force', stage); rmSync(stage, { recursive: true, force: true }); };
  const fail = (reason: string): { ok: false; reason: string; rolledBack: true } => {
    cleanup(); git(repo, 'branch', '-D', '-q', branch); return { ok: false, reason, rolledBack: true };
  };
  try {
    for (const cmd of syncs) {
      const r = typeof cmd === 'function' ? cmd(stage) : run(stage, cmd);
      if (!synced(r)) return fail(`SYNC_FAILED: ${r.out.split('\n').slice(-3).join(' ')}`);
    }
    const prefixes = [...frozenPrefixes, ...(process.env['SISO_FROZEN_PATHS'] ?? '').split(',').filter(Boolean)];
    const touched = [...new Set(git(stage, 'ls-files', '-m', '-d', '-o', '--exclude-standard').out.split('\n').filter(Boolean))];
    const frozen = touched.filter((p) => FROZEN.test(p) || prefixes.some((f) => p.startsWith(f)));
    if (frozen.length > 0) return fail(`FROZEN_PATH_BLOCKED: ${frozen.slice(0, 5).join(', ')}`);
    const refused = gate(stage);
    if (refused !== null) return fail(refused);
    const msg = message(touched.length);
    if (msg !== null) {
      git(stage, 'add', '-A');
      const c = git(stage, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg);
      if (!c.ok) return fail(`COMMIT_FAILED: ${c.out}`);
      afterCommit?.(stage);
    }
    cleanup();
    return { ok: true };
  } catch (err) { return fail(`UNEXPECTED_ERROR: ${err instanceof Error ? err.message : String(err)}`); }
}

export function applyUpdate(repo: string, opts: UpdateOptions = {}): UpdateResult {
  const status = git(repo, 'status', '--porcelain');
  if (!status.ok) return { ok: false, reason: `NOT_A_GIT_REPO: ${status.out}` };
  if (status.out !== '') return { ok: false, reason: 'DIRTY_WORKTREE: commit or stash first; an update never mixes with local edits' };
  const check = checkUpdates(repo, opts);
  const branch = `kit/v${check.upstream}`;
  if (opts.dryRun === true) return { ok: true, dryRun: true, branch, check };
  const blocked = check.findings.find(f => f.code === 'UPSTREAM_UNKNOWN' || f.code === 'KIT_MISSING');
  if (blocked) return { ok: false, reason: blocked.message, check };
  const prior = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').out;
  if (prior === 'HEAD' || prior === '') return { ok: false, reason: 'DETACHED_HEAD: check out a branch first' };
  const verify = opts.verifyCmd ?? ['npm', 'run', 'verify'];
  const syncs = opts.syncCmds ?? [[process.execPath, join(KIT_ROOT, 'bin/siso-kit.ts'), 'sync', '.']];
  const r = landOnBranch(repo, branch, prior, syncs, opts.frozen ?? [], (stage) => {
    const v = run(stage, verify);
    return v.ok ? null : `VERIFY_FAILED: ${verify.join(' ')}: ${v.out.split('\n').slice(-3).join(' ')}`;
  }, (touched) => (touched > 0 ? `kit: update to v${check.upstream} (siso autoupdate, verify green)` : null));
  return r.ok ? { ok: true, branch, readyToAutoMerge: true, check } : { ok: false, rolledBack: r.rolledBack === true, reason: r.reason ?? '', branch, check };
}

// ---- copied modules: a new version reaches every client that copied one -------------------------------------------------
export interface ModulePr extends Partial<GraftUpgrade> {
  readonly ok: boolean; readonly reason?: string; readonly branch?: string; readonly url?: string; readonly draft?: boolean
}

/**
 * Open a pull request that brings the client's copied modules up to this checkout: upstream's changes merged with the
 * client's own edits, and each module's test run on the result. It is a draft when a person has to settle something.
 */
export function upgradeModulesByPr(repo: string, opts: { readonly kitRoot?: string; readonly gh?: string } = {}): ModulePr {
  const kitRoot = opts.kitRoot ?? KIT_ROOT;
  const { ref, findings } = edgeRef(kitRoot);
  if (findings[0]) return { ok: false, reason: `${findings[0].code}: ${findings[0].message}` };
  if (!git(repo, 'fetch', '-q', 'origin').ok) return { ok: false, reason: 'NO_ORIGIN: the client has no origin to open a pull request on' };
  if (!git(repo, 'rev-parse', '-q', '--verify', 'origin/HEAD').ok) git(repo, 'remote', 'set-head', 'origin', '--auto');
  const branch = `upstream/${ref.slice(0, 12)}`, gh = opts.gh ?? 'gh';
  const ours = '.[]|select(.headRefName|startswith("upstream/"))|.url';
  const open = run(repo, [gh, 'pr', 'list', '--state', 'open', '--limit', '200', '--json', 'headRefName,url', '--jq', ours]);
  if (!open.ok) return { ok: false, reason: `gh pr list: ${open.out}` };
  if (open.out !== '') return { ok: true, url: open.out.split('\n')[0] ?? '', reason: 'ALREADY_OPEN' }; // one at a time: a newer version waits for it
  let res: GraftUpgrade | undefined, url = '', failed: string[] = [];
  const r = landOnBranch(repo, branch, 'origin/HEAD', [(stage) => {
    res = upgradeGraftModules(stage, kitRoot, { markers: true });
    return { ok: true, out: '' };
  }], [], (stage) => {
    failed = GRAFTABLE_MODULES.filter((m) => res?.upgraded.includes(m.id) && !run(stage, ['sh', '-c', m.ciHook]).ok).map((m) => m.ciHook);
    return null;
  }, (touched) => (touched > 0 ? `Upgrade ${res?.upgraded.join(', ')} from upstream` : null), undefined, (stage) => {
    const list = (title: string, items: readonly string[]): string => (items.length > 0 ? `\n**${title}**\n${items.map((i) => `- ${i}`).join('\n')}\n` : '');
    const body = `Brings the copied modules up to upstream \`${ref.slice(0, 12)}\`: ${res?.upgraded.join(', ')}.\n${
      list('Your edits, kept on top of the new version (`adopt --offer` sends them upstream)', res?.kept ?? [])}${
      list('To settle here: both versions are marked in the file', (res?.conflicts ?? []).map((c) => `${c.path}: ${c.reason}`))}${
      list('Tests that fail on this branch', failed.map((f) => `\`${f}\``))}`;
    const pushed = git(stage, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
    if (!pushed.ok) throw new Error(`push: ${pushed.out}`);
    const draft = (res?.conflicts.length ?? 0) + failed.length > 0 ? ['--draft'] : [];
    const made = run(stage, [gh, 'pr', 'create', '--head', branch, '--title', `Upgrade ${res?.upgraded.join(', ')} from upstream`, '--body', body, ...draft]);
    if (!made.ok) {
      git(stage, 'push', '-q', 'origin', `:refs/heads/${branch}`); // a branch without its pull request would block the next run
      throw new Error(`gh pr create: ${made.out}`);
    }
    url = made.out.split('\n').at(-1) ?? '';
  });
  if (r.ok) git(repo, 'branch', '-D', '-q', branch);
  if (!r.ok) return { ok: false, reason: r.reason ?? '', branch };
  if (url === '') return { ok: res?.conflicts.length === 0, reason: res?.conflicts.length === 0 ? 'UP_TO_DATE' : 'CONFLICTS', ...res };
  return { ok: true, branch, url, draft: (res?.conflicts.length ?? 0) + failed.length > 0, ...res };
}

// ---- edge channel: any committed, pushed kit commit reaches a client in seconds -----------------------------------
// The client still pins an exact commit (kit.lock bedrockRef; the launcher materializes it anywhere). No tag and no
// certification wait on the critical path: the heavy tier runs after merge (DECISIONS row 223).
export interface EdgeRef { readonly ref: string; readonly findings: UpdateFinding[] }
/** The kit's HEAD when deliverable: committed (clean tree) and pushed (on a remote-tracking branch, so CI can fetch it). */
export function edgeRef(kitRoot: string = KIT_ROOT): EdgeRef {
  const findings: UpdateFinding[] = [];
  const ref = git(kitRoot, 'rev-parse', 'HEAD').out;
  if (!/^[0-9a-f]{40}$/.test(ref)) return { ref: '', findings: [{ code: 'KIT_NO_HEAD', message: `${kitRoot} is not a git checkout` }] };
  if (git(kitRoot, 'status', '--porcelain').out !== '') findings.push({ code: 'KIT_DIRTY', message: 'uncommitted changes: deliver only a committed kit' });
  if (git(kitRoot, 'branch', '-r', '--contains', ref).out === '') {
    findings.push({ code: 'KIT_UNPUBLISHED', message: `${ref.slice(0, 12)} is on no remote branch: push it first (CI checks bedrockRef out of the remote)` });
  }
  return { ref, findings };
}

export interface DeliverOptions {
  readonly kitRoot?: string; readonly dryRun?: boolean; readonly syncCmds?: readonly (readonly string[])[]
  readonly doctorCmd?: readonly string[]; readonly frozen?: readonly string[]
}
export interface DeliverResult {
  readonly ok: boolean; readonly reason?: string; readonly ref?: string; readonly from?: string; readonly branch?: string; readonly ms?: number
  readonly findings?: number; readonly topRules?: readonly (readonly [string, number])[]; readonly kept?: readonly string[]
  readonly readyToAutoMerge?: boolean; readonly dryRun?: boolean
}

/** Preserve reviewable findings on the edge branch. Verify only clean candidates, against their committed pin. */
export function deliverEdge(repo: string, opts: DeliverOptions = {}): DeliverResult {
  const t0 = performance.now(), kitRoot = opts.kitRoot ?? KIT_ROOT, edge = edgeRef(kitRoot);
  if (edge.findings.length > 0) return { ok: false, reason: edge.findings.map((f) => `${f.code}: ${f.message}`).join('; '), ref: edge.ref };
  const lock = readLock(repo);
  if (typeof lock === 'string') return { ok: false, reason: `KIT_LOCK_INVALID: ${lock}` };
  if (lock.bedrockRef === edge.ref) return { ok: true, reason: 'UP_TO_DATE', ref: edge.ref, from: lock.bedrockRef };
  const branch = `kit/edge-${edge.ref.slice(0, 7)}`, node = process.execPath, base = { ref: edge.ref, from: lock.bedrockRef, branch };
  if (opts.dryRun === true) return { ok: true, dryRun: true, ...base };
  const syncs = opts.syncCmds ?? [[node, join(kitRoot, 'bin/siso-kit.ts'), 'sync', '.']];
  const counts = new Map<string, number>();
  let total = 0, readyToAutoMerge = false, clean = false;
  // siso-kit sync exits 1 when it kept a client's local edit to a kit file: delivered all the same (the edit survives,
  // doctor reports the drift); only a sync that never printed its summary failed.
  const kept: string[] = [];
  const synced = (x: { ok: boolean; out: string }): boolean => {
    kept.push(...[...x.out.matchAll(/^ {2}kept (\S+):/gm)].map((m) => m[1] ?? ''));
    return x.ok || (opts.syncCmds === undefined && /^sync: \d+ updated, \d+ unchanged, \d+ kept local edits$/m.test(x.out));
  };
  const r = landOnBranch(repo, branch, 'HEAD', syncs, opts.frozen ?? [], (stage) => {
    const cmd = opts.doctorCmd ?? [node, join(stage, '.agents', 'siso-kit.ts'), 'doctor', '.', '--json'];
    const env = { ...process.env, TZ: 'UTC', SISO_KIT: kitRoot };
    const d = spawnSync(cmd[0] ?? '', cmd.slice(1), { cwd: stage, encoding: 'utf8', maxBuffer: 1 << 28, env });
    const report = readJsonText(d.stdout ?? '');
    const found: unknown[] | null = isRecord(report) && Array.isArray(report['findings']) ? report['findings'] : null;
    const tail = (d.stderr ?? '').trim().split('\n').slice(-3).join(' ');
    if (found === null || (d.status !== 0 && d.status !== 1)) return `DOCTOR_CRASHED: exit ${String(d.status)}: ${tail}`;
    for (const f of found) { const rule = isRecord(f) && typeof f['rule'] === 'string' ? f['rule'] : '?'; counts.set(rule, (counts.get(rule) ?? 0) + 1); }
    total = found.length;
    clean = d.status === 0 && isRecord(report) && report['ok'] === true && total === 0 && kept.length === 0;
    return null;
  }, () => `kit: edge ${edge.ref.slice(0, 12)} (siso deliver; doctor completed, ${total} finding(s))`, synced, (stage) => {
    if (!clean) return;
    const candidate = readLock(stage), before = git(stage, 'rev-parse', 'HEAD');
    if (typeof candidate === 'string' || candidate.bedrockRef !== edge.ref || !before.ok) return;
    const v = spawnSync('npm', ['run', 'verify'], { cwd: stage, env: { ...process.env, TZ: 'UTC', SISO_KIT: kitRoot }, stdio: 'ignore', timeout: 300_000 });
    const status = git(stage, 'status', '--porcelain');
    readyToAutoMerge = v.status === 0 && status.ok && status.out === '' && git(stage, 'rev-parse', 'HEAD').out === before.out;
  });
  if (!r.ok) return { ok: false, reason: r.reason ?? '', ...base };
  const topRules = [...counts].toSorted((x, y) => y[1] - x[1]).slice(0, 5);
  return { ok: true, ...base, findings: total, topRules, kept, ms: Math.round(performance.now() - t0), readyToAutoMerge };
}

const readJsonText = (text: string): unknown => {
  try { return parseJson(text.slice(Math.max(0, text.indexOf('{')))); } catch (error) { if (error instanceof SyntaxError) return null; throw error; }
};

/** `siso deliver <client-dir> [--dry-run]`: prints the DeliverResult as JSON; exit 0 delivered or up to date, 1 refused, 2 usage. */
export function deliverMain(args: readonly string[]): number {
  const target = args.find((a) => !a.startsWith('-'));
  if (target === undefined) { process.stderr.write('usage: siso deliver <client-dir> [--dry-run]: re-pin it to this committed, pushed kit\n'); return 2; }
  const res = deliverEdge(resolve(target), { dryRun: args.includes('--dry-run') });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  return res.ok ? 0 : 1;
}
