#!/usr/bin/env node
// siso-flywheel-fresh: a release is not done until the flywheel has run on it. The newest docs/flywheel/RUN-<version>.json
// must name the version in package.json (file name and its "version" field), carry a 40-hex tree, and not be `blocked`.
// Bumping package.json without a new run receipt turns verify red.
// Re-audit #3 (V14): a receipt was accepted by shape, so a hand-written one with a made-up tree was green, and a code
// edit with no bump stayed green. Now receipts bind the enforcement plane via `planeSha256` (survives squash-merge,
// rebase-merge, and shallow clones, optionally Ed25519-signed under packages/teeth/proof-signer.json), with full legacy
// commit-tree + squash tree-without-receipt verification when `planeSha256` is absent.
// A pull request has to be pushed before CI can certify it, so there `uncertified` (this version has no run yet, or
// enforcement code changed since it) is a warning; bad evidence is still red. The merge queue, main and a local run
// refuse both, and the queue is the only way into main.
//   siso-flywheel-fresh.ts [--repo DIR] [--require-signature]   exit 0 fresh, 1 stale/missing, 2 unreadable
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseJson, readJsonFile, sha256 } from '../packages/contract/contract.api.ts';
import { canonical, PLANE_PATHS, readSigner, SIGNER_FILE, verifyEd25519 } from '../packages/teeth/index.ts';

const RUN = /^RUN-(\d+)\.(\d+)\.(\d+)\.json$/;
const FIX = 'run the flywheel router on this tree (npm run next, after its R0 refreshes) and commit docs/flywheel/RUN-<version>.json';
const CERTIFY = 'gh workflow run verify.yml --ref <this branch> -f certify=true, then commit its docs/flywheel/RUN-<version>.json';
const semver = (f: string): number[] => (RUN.exec(f) ?? []).slice(1, 4).map(Number);
const newer = (a: string, b: string): number => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0); return 0; };

/** The router inputs a run reads; each must be in the receipt, fresh, with its sha256. */
export const RUN_INPUTS = ['check.json', 'pass-k.json', 'audit.json', 'every-test-runs.json', 'mutants-ledger.json', 'seeds.json'] as const;
const git = (repo: string, args: readonly string[]): { ok: boolean; out: string } => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? '' };
};
const rec = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN);
/** Enforcement code: the plane, minus the evidence directories (receipts change with every run, not with the rules). */
const ENFORCEMENT = PLANE_PATHS.filter((p) => !p.startsWith('docs/'));
const inPlane = (f: string): boolean => ENFORCEMENT.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));

/** Sorted enforcement-plane files in `repo` (tracked + untracked non-ignored) hashed into one deterministic SHA-256. */
export function computePlaneSha256(repo: string): string {
  const listed = git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const paths = listed.ok ? [...new Set(listed.out.split('\0').filter((f) => f !== '' && inPlane(f)))].toSorted() : [];
  const h = createHash('sha256');
  for (const f of paths) {
    const abs = join(repo, f);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    h.update(`${f}\0${sha256(readFileSync(abs))}\n`);
  }
  return h.digest('hex');
}

/** Canonical digest signed under packages/teeth/proof-signer.json (Ed25519). */
export function flywheelWitness(o: Record<string, unknown>): string {
  return sha256(canonical({
    schema: o['schema'], version: o['version'], tree: o['tree'], planeSha256: o['planeSha256'] ?? null,
    state: o['state'], inputs: o['inputs'] ?? null, refreshed: o['refreshed'] ?? null,
  }));
}

/** The newest commit in HEAD's history whose tree is `tree`, or null (not in history, or a shallow clone). */
export function commitOfTree(repo: string, tree: string): string | null {
  const log = git(repo, ['log', '--format=%H %T', 'HEAD']);
  if (!log.ok) return null;
  for (const line of log.out.split('\n')) { const [c, t] = line.split(' '); if (t === tree && c !== undefined) return c; }
  return null;
}

/** What the run says it did, checked against the commit it ran on (empty = the evidence is there). */
function evidenceProblems(repo: string, file: string, o: Record<string, unknown>, commit: string): string[] {
  const out: string[] = [];
  const inputs = Array.isArray(o['inputs']) ? o['inputs'].map(rec) : [];
  for (const name of RUN_INPUTS) {
    const i = inputs.find((x) => x['name'] === name);
    if (i === undefined) out.push(`${file}: the run read no ${name}`);
    else if (i['state'] !== 'fresh' || typeof i['sha256'] !== 'string' || !/^[0-9a-f]{64}$/.test(i['sha256'])) out.push(`${file}: ${name} was not fresh`);
  }
  const r = rec(o['refreshed']);
  const check = rec(r['check.json']), passK = rec(r['pass-k.json']), led = rec(r['mutants-ledger.json']), seeds = rec(r['seeds.json']);
  if (check['ok'] !== true || !(n(check['runs']) >= 3)) out.push(`${file}: no verify 3/3 on the run's tree`);
  if (passK['ok'] !== true || !(n(passK['k']) >= 3)) out.push(`${file}: no pass^k (k >= 3) on the run's tree`);
  if (!(n(seeds['freshRuns']) >= 1) || n(seeds['failures']) !== 0) out.push(`${file}: no fresh DST seeds, or a seed failed`);
  const shown = commit === 'WORKTREE'
    ? (existsSync(join(repo, 'mutants.json')) ? { ok: true, out: readFileSync(join(repo, 'mutants.json'), 'utf8') } : { ok: false, out: '' })
    : git(repo, ['show', `${commit}:mutants.json`]);
  let planted: number;
  try {
    const m = rec(parseJson(shown.out));
    planted = Array.isArray(m['mutants']) ? m['mutants'].length : Number.NaN;
  } catch (e) {
    planted = Number.NaN; // no mutants.json at that commit: K cannot match, so the run is red below
    if (shown.ok) out.push(`${file}: mutants.json at ${commit.slice(0, 12)} is not JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (n(led['survived']) !== 0 || n(led['error']) !== 0) out.push(`${file}: the mutant ledger has survivors or errors`);
  else if (shown.ok && n(led['K']) !== planted) out.push(`${file}: the mutant ledger killed ${String(led['K'])}, but that commit plants ${planted} mutants`);
  return out;
}

/** `uncertified`: certifying this tree is all that is missing. False when fresh, and when the evidence itself is bad. */
export interface FlywheelState { readonly problems: string[]; readonly uncertified: boolean }
const bad = (problems: string[]): FlywheelState => ({ problems, uncertified: false });

/** The problems with the flywheel receipts of `repo` (empty = fresh). Throws when package.json cannot be read. */
export const flywheelProblems = (repo: string, opts: { readonly requireSignature?: boolean } = {}): string[] => flywheelState(repo, opts).problems;

export function flywheelState(repo: string, opts: { readonly requireSignature?: boolean } = {}): FlywheelState {
  const pkg: unknown = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  const version = typeof pkg === 'object' && pkg !== null && 'version' in pkg && typeof pkg.version === 'string' ? pkg.version : '';
  if (version === '') return bad(['package.json has no version']);
  const dir = join(repo, 'docs', 'flywheel');
  const runs = existsSync(dir) ? readdirSync(dir).filter((f) => RUN.test(f)).toSorted(newer) : [];
  const last = runs.at(-1);
  if (last === undefined) return bad([`no docs/flywheel/RUN-*.json: package.json is ${version} and the flywheel never ran`]);
  if (last !== `RUN-${version}.json`) {
    return { problems: [`the newest flywheel run is ${last}, but package.json is ${version}`], uncertified: newer(`RUN-${version}.json`, last) > 0 };
  }
  let r: unknown;
  try { r = readJsonFile(join(dir, last)); } catch { return bad([`docs/flywheel/${last} is not JSON`]); }
  const o = typeof r === 'object' && r !== null ? (r as Record<string, unknown>) : {};
  const out: string[] = [];
  if (o['schema'] !== 'siso.flywheel-run/1') out.push(`docs/flywheel/${last}: schema is not siso.flywheel-run/1`);
  if (o['version'] !== version) out.push(`docs/flywheel/${last}: its version field says ${JSON.stringify(o['version'])}, not ${version}`);
  if (typeof o['tree'] !== 'string' || !/^[0-9a-f]{40}$/.test(o['tree'])) out.push(`docs/flywheel/${last}: tree is not a 40-hex git tree id`);
  if (o['state'] === 'blocked') out.push(`docs/flywheel/${last}: the run ended blocked (an R0 refresh failed)`);
  if (out.length > 0) return bad(out);
  const file = `docs/flywheel/${last}`, tree = String(o['tree']);
  const plane = typeof o['planeSha256'] === 'string' ? o['planeSha256'] : null;
  const sig = typeof o['ed25519'] === 'string' ? o['ed25519'] : null;
  if (opts.requireSignature || sig !== null) {
    const pub = readSigner(join(repo, SIGNER_FILE));
    if (pub === null) out.push(`${file}: ${SIGNER_FILE} is missing or invalid; cannot verify receipt signature`);
    else if (sig === null || !verifyEd25519(flywheelWitness(o), sig, pub)) out.push(`${file}: invalid or missing Ed25519 signature`);
  }
  const signed = out.length === 0;
  if (plane !== null) {
    if (!/^[0-9a-f]{64}$/.test(plane)) return bad([...out, `${file}: planeSha256 is not a 64-hex SHA-256`]);
    const livePlane = computePlaneSha256(repo);
    out.push(...evidenceProblems(repo, file, o, 'WORKTREE'));
    if (livePlane !== plane) {
      out.push(`enforcement code changed since the run's plane ${plane.slice(0, 12)} (live ${livePlane.slice(0, 12)}): bump the version and run the flywheel again`);
    }
    return { problems: out, uncertified: signed && livePlane !== plane };
  }
  const commit = commitOfTree(repo, tree);
  if (commit === null) {
    const shallow = git(repo, ['rev-parse', '--is-shallow-repository']).out.trim() === 'true';
    const why = shallow ? ' (a shallow clone: fetch-depth: 0)' : '';
    return bad([`${file}: tree ${tree.slice(0, 12)} is no commit's tree in this history${why}: a made-up receipt`]);
  }
  out.push(...evidenceProblems(repo, file, o, commit));
  const changed = [...git(repo, ['diff', '--name-only', commit, '--']).out.split('\n'),
    ...git(repo, ['ls-files', '--others', '--exclude-standard']).out.split('\n')].filter((f) => f !== '' && inPlane(f));
  const names = [...new Set(changed)].toSorted();
  if (names.length > 0) {
    const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');
    out.push(`enforcement code changed since the run's tree ${tree.slice(0, 12)} (${shown}): bump the version and run the flywheel again`);
  }
  return { problems: out, uncertified: signed && names.length > 0 };
}

export function main(argv: readonly string[]): number {
  let repo = '.', requireSignature = false;
  try {
    const v = parseArgs({ args: [...argv], options: { repo: { type: 'string', default: '.' }, 'require-signature': { type: 'boolean', default: false } } }).values;
    repo = v.repo; requireSignature = v['require-signature'];
  } catch (e) { process.stderr.write(`siso-flywheel-fresh: ${e instanceof Error ? e.message : String(e)}\n`); return 2; }
  let state: FlywheelState;
  try {
    state = flywheelState(resolve(repo), { requireSignature });
  } catch (e) {
    process.stderr.write(`siso-flywheel-fresh: cannot read package.json: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const { problems, uncertified } = state;
  if (problems.length === 0) { process.stdout.write('siso-flywheel-fresh: the newest flywheel run names this version\n'); return 0; }
  if (uncertified && process.env['GITHUB_EVENT_NAME'] === 'pull_request') {
    process.stdout.write(`::warning title=Not certified yet::${problems.join('; ')}. The merge queue refuses it until this passes: ${CERTIFY}\n`);
    return 0;
  }
  for (const p of problems) process.stdout.write(`FAIL flywheel-fresh: ${p}\n`);
  process.stdout.write(`  fix: ${FIX}\n`);
  return 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
