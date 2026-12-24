#!/usr/bin/env node
// siso-flywheel-fresh: release certification planner, RUN record writer and artifact verifier.
//   plan            --repo DIR --base REF [--github-output FILE]
//   record          --repo DIR --dir CERT_DIR --run-id ID --sha SHA --plane-sha256 HEX [--github-output FILE]
//   verify-artifact --repo DIR --dir CERT_DIR --sha SHA [--require-signature]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseJson, readJsonFile, sha256 } from '../packages/contract/contract.api.ts';
import { canonical, PLANE_PATHS, readSigner, SIGNER_FILE, verifyEd25519 } from '../packages/teeth/index.ts';

export const RUN_INPUTS = [
  'check.json', 'pass-k.json', 'audit.json', 'every-test-runs.json', 'mutants-ledger.json', 'seeds.json',
] as const;
const OK_STATES: ReadonlySet<string> = new Set(['work', 'idle', 'drain']);
const ENFORCEMENT = PLANE_PATHS.filter((p) => !p.startsWith('docs/'));
const inPlane = (f: string): boolean => ENFORCEMENT.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN);
const count = (v: unknown): unknown => (Array.isArray(v) ? v.length : v);
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const git = (repo: string, args: readonly string[], input?: string): { ok: boolean; out: Buffer } => {
  const r = spawnSync('git', ['-C', repo, ...args], { input, maxBuffer: 128 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? Buffer.alloc(0) };
};
const gitText = (repo: string, args: readonly string[]): { ok: boolean; out: string } => {
  const r = git(repo, args);
  return { ok: r.ok, out: r.out.toString('utf8').trim() };
};

/** Sorted enforcement-plane files in `repo` worktree hashed into one deterministic SHA-256. */
export function computePlaneSha256(repo: string): string {
  const listed = gitText(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const paths = listed.ok ? [...new Set(listed.out.split('\0').filter((f) => f !== '' && inPlane(f)))].toSorted() : [];
  const h = createHash('sha256');
  for (const f of paths) {
    const abs = join(repo, f);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (st?.isFile()) h.update(`${f}\0${sha256(readFileSync(abs))}\n`);
  }
  return h.digest('hex');
}

/** Same digest computed directly from a git commit/tree ref without mutating the working tree. */
export function computePlaneSha256At(repo: string, ref: string): string {
  const ls = gitText(repo, ['ls-tree', '-r', '-z', ref]);
  if (!ls.ok) throw new Error(`cannot list tree at ${ref}`);
  const entries = ls.out.split('\0').filter(Boolean).map((row) => {
    const tab = row.indexOf('\t'), meta = row.slice(0, tab).split(' '), path = row.slice(tab + 1);
    return { mode: meta[0] ?? '', oid: meta[2] ?? '', path };
  }).filter((e) => (e.mode === '100644' || e.mode === '100755') && inPlane(e.path))
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = createHash('sha256');
  if (entries.length === 0) return h.digest('hex');
  const batch = git(repo, ['cat-file', '--batch'], `${entries.map((e) => e.oid).join('\n')}\n`);
  if (!batch.ok) throw new Error(`cannot read objects at ${ref}`);
  let off = 0;
  for (const e of entries) {
    const nl = batch.out.indexOf(10, off), hdr = batch.out.subarray(off, nl).toString('utf8').split(' ');
    const size = Number(hdr[2]);
    if (hdr[1] !== 'blob' || !Number.isInteger(size)) throw new Error(`bad git object for ${e.path}`);
    h.update(`${e.path}\0${sha256(batch.out.subarray(nl + 1, nl + 1 + size))}\n`);
    off = nl + 1 + size + 1;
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

export interface PlanDecision {
  readonly certify: boolean; readonly blocked: boolean; readonly planeChanged: boolean;
  readonly versionChanged: boolean; readonly alreadyTagged: boolean;
  readonly version: string; readonly reason: string; readonly fix: string;
  /** The commit this change is measured from, one for every job of the run: main can move while they wait for a machine. */
  readonly base: string;
  /** The shares its mutants are measured in, as the workflow's matrix takes them. */
  readonly mutantShares: readonly string[];
}
/** A share costs about 25 s before it measures anything, and most changes have less than a minute of work in all three together. */
function mutantShares(repo: string, base: string, headRef: string): readonly string[] {
  const rows = gitText(repo, ['diff', '--numstat', '--diff-filter=d', `${base}...${headRef}`, '--', '*.ts', '*.tsx']);
  const lines = rows.out.split('\n').filter(Boolean).map((l) => l.split('\t'));
  const slow = !rows.ok || lines.some(([, , file]) => file?.startsWith('packages/contract/') !== false); // everything rests on it
  const added = lines.reduce((sum, [n]) => sum + Number(n), 0);
  return !slow && added <= FEW_LINES ? ['1/1'] : ['1/3', '2/3', '3/3'];
}
const FEW_LINES = 150;
const readVersion = (raw: string): string => {
  const v = rec(parseJson(raw))['version'];
  return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? v : '';
};

/** Decide whether a merge group needs certification, comparing plane and version against merge base. */
export function planCertification(repo: string, baseRef: string, headRef = 'HEAD'): PlanDecision {
  const mb = gitText(repo, ['merge-base', baseRef, headRef]);
  const base = mb.ok && mb.out ? mb.out : baseRef;
  const version = readVersion(gitText(repo, ['show', `${headRef}:package.json`]).out);
  const baseVersion = readVersion(gitText(repo, ['show', `${base}:package.json`]).out);
  if (!version) throw new Error('package.json at head has no X.Y.Z version');
  const planeChanged = computePlaneSha256At(repo, headRef) !== computePlaneSha256At(repo, base);
  const versionChanged = version !== baseVersion;
  const alreadyTagged = gitText(repo, ['tag', '--list', `v${version}`]).out !== '';
  const got = { planeChanged, versionChanged, alreadyTagged, version, base, mutantShares: mutantShares(repo, base, headRef) };
  if (versionChanged && alreadyTagged) {
    const reason = `version changed to ${version}, but v${version} is already tagged`;
    return { certify: false, blocked: true, ...got, reason, fix: 'node bin/siso.ts release patch' };
  }
  // A group lands when its last commit is green. Behind a release that is still being certified, that would land it without its certificate.
  const ahead = readVersion(gitText(repo, ['show', `${headRef}^1:package.json`]).out);
  if (versionChanged && ahead !== baseVersion) {
    const reason = `v${ahead} stands before this change in the merge queue and has to land first`;
    return { certify: false, blocked: true, ...got, reason, fix: `queue it again when v${ahead} is in main` };
  }
  if (versionChanged) {
    const reason = `${planeChanged ? 'enforcement plane changed; ' : ''}version ${baseVersion} -> ${version}`;
    return { certify: true, blocked: false, ...got, reason, fix: '' };
  }
  // Repos follow tags, and only a certified commit gets one, so nothing here runs anywhere until `siso release due` gives it a number.
  const reason = planeChanged ? 'enforcement plane changed: the next release certifies it' : 'neither enforcement plane nor version changed since merge base';
  return { certify: false, blocked: false, ...got, reason, fix: '' };
}

const REFRESHED_KEYS: Readonly<Record<(typeof RUN_INPUTS)[number], readonly string[]>> = {
  'every-test-runs.json': ['testFiles', 'orphans'],
  'audit.json': ['tier'],
  'pass-k.json': ['ok', 'k', 'runs', 'cmd'],
  'check.json': ['ok', 'runs'],
  'mutants-ledger.json': ['K', 'survived', 'error'],
  'seeds.json': ['freshRuns', 'failures', 'ops'],
};

function summarizeReceipts(receiptsDir: string, runId: string): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const name of RUN_INPUTS) {
    const r = rec(readJsonFile(join(receiptsDir, name)));
    const picked: Record<string, unknown> = {};
    for (const k of REFRESHED_KEYS[name]) {
      if (!(k in r)) throw new Error(`${name} is missing "${k}"`);
      picked[k] = count(r[k]);
    }
    if (name === 'check.json') {
      picked['steps'] = `GitHub Actions verify.yml certify run ${runId}, siso-check --cert --no-cache, `
        + 'pass-k matrix, audit, every-test-runs, seeds, mutant ledger and router on this tree.';
    }
    out[name] = picked;
  }
  return out;
}

/** Build the siso.flywheel-run/1 record from certify receipts (TypeScript port of record-run.py). */
export function buildRunRecord(opts: {
  readonly repo: string; readonly certDir: string; readonly runId: string;
  readonly sha: string; readonly planeSha256: string;
}): { readonly version: string; readonly record: Record<string, unknown>; readonly outFile: string } {
  if (!HEX64.test(opts.planeSha256)) throw new Error('planeSha256 must be 64 lowercase hex chars');
  if (!HEX40.test(opts.sha)) throw new Error('sha must be 40 lowercase hex chars');
  const pkg = rec(readJsonFile(join(opts.repo, 'package.json')));
  const version = typeof pkg['version'] === 'string' && /^\d+\.\d+\.\d+$/.test(pkg['version']) ? pkg['version'] : '';
  if (!version) throw new Error('package.json has no X.Y.Z version');
  const next = rec(readJsonFile(join(opts.certDir, 'certify', 'next-work.json')));
  const tree = gitText(opts.repo, ['rev-parse', 'HEAD^{tree}']).out;
  if (tree !== next['tree']) throw new Error(`certified tree ${String(next['tree'])} != HEAD tree ${tree}`);
  const refreshed = summarizeReceipts(join(opts.certDir, 'receipts'), opts.runId);
  const record: Record<string, unknown> = {
    schema: 'siso.flywheel-run/1', version, tree, planeSha256: opts.planeSha256,
    now: next['now'], router: 'packages/flywheel/bin/siso-next-work.ts',
    state: next['state'], counts: next['counts'], inputs: next['inputs'], refreshed, held: next['held'],
  };
  const outFile = join(opts.certDir, 'certify', `RUN-${version}.json`);
  return { version, record, outFile };
}

function evidenceProblems(repo: string, certDir: string, file: string, o: Record<string, unknown>, sha: string): string[] {
  const out: string[] = [];
  const inputs = Array.isArray(o['inputs']) ? o['inputs'].map(rec) : [];
  const receipts = new Map<string, Record<string, unknown>>();
  for (const name of RUN_INPUTS) {
    const i = inputs.find((x) => x['name'] === name);
    if (!i) { out.push(`${file}: the run read no ${name}`); continue; }
    if (i['state'] !== 'fresh' || typeof i['sha256'] !== 'string' || !HEX64.test(i['sha256'])) {
      out.push(`${file}: ${name} was not fresh`); continue;
    }
    const rPath = join(certDir, 'receipts', name);
    if (!existsSync(rPath)) { out.push(`${file}: missing evidence file receipts/${name}`); continue; }
    const bytes = readFileSync(rPath);
    if (sha256(bytes) !== i['sha256']) { out.push(`${file}: receipts/${name} sha256 mismatch`); continue; }
    try { receipts.set(name, rec(parseJson(bytes.toString('utf8')))); }
    catch { out.push(`${file}: receipts/${name} is not JSON`); }
  }
  const r = rec(o['refreshed']);
  const check = rec(r['check.json']), passK = rec(r['pass-k.json']);
  const led = rec(r['mutants-ledger.json']), seeds = rec(r['seeds.json']);
  if (check['ok'] !== true || !(num(check['runs']) >= 3)) out.push(`${file}: no verify 3/3 on the run's tree`);
  if (passK['ok'] !== true || !(num(passK['k']) >= 3)) out.push(`${file}: no pass^k (k >= 3) on the run's tree`);
  if (!(num(seeds['freshRuns']) >= 1) || num(seeds['failures']) !== 0) out.push(`${file}: no fresh DST seeds, or a seed failed`);
  for (const name of RUN_INPUTS) {
    const actual = receipts.get(name), summary = rec(r[name]);
    if (!actual) continue;
    for (const k of REFRESHED_KEYS[name]) {
      if (summary[k] !== count(actual[k])) out.push(`${file}: refreshed.${name}.${k} does not match receipts/${name}`);
    }
  }
  const shown = gitText(repo, ['show', `${sha}:mutants.json`]);
  let planted = Number.NaN;
  if (shown.ok) {
    try {
      const m = rec(parseJson(shown.out));
      planted = Array.isArray(m['mutants']) ? m['mutants'].length : Number.NaN;
    } catch { out.push(`${file}: mutants.json at ${sha.slice(0, 12)} is not JSON`); }
  }
  if (num(led['survived']) !== 0 || num(led['error']) !== 0) out.push(`${file}: the mutant ledger has survivors or errors`);
  else if (shown.ok && num(led['K']) !== planted) out.push(`${file}: the mutant ledger killed ${String(led['K'])}, but commit plants ${planted} mutants`);
  return out;
}

/** Validate a downloaded certify-<sha> artifact against commit `sha` before tagging/releasing. */
export function verifyArtifact(opts: {
  readonly repo: string; readonly certDir: string; readonly sha: string; readonly requireSignature?: boolean;
}): string[] {
  if (!HEX40.test(opts.sha)) return [`expected sha is not 40-hex: ${opts.sha}`];
  const pkgRaw = gitText(opts.repo, ['show', `${opts.sha}:package.json`]);
  if (!pkgRaw.ok) return [`cannot read package.json at ${opts.sha.slice(0, 12)}`];
  const version = readVersion(pkgRaw.out);
  if (!version) return [`package.json at ${opts.sha.slice(0, 12)} has no X.Y.Z version`];
  const file = `certify/RUN-${version}.json`, abs = join(opts.certDir, file);
  if (!existsSync(abs)) return [`missing ${file}`];
  const headShaFile = join(opts.certDir, 'certify', 'head-sha.txt');
  if (!existsSync(headShaFile)) return ['missing certify/head-sha.txt'];
  const recordedSha = readFileSync(headShaFile, 'utf8').trim();
  if (recordedSha !== opts.sha) return [`artifact sha ${recordedSha.slice(0, 12)} does not match ${opts.sha.slice(0, 12)}`];
  let o: Record<string, unknown>;
  try { o = rec(readJsonFile(abs)); } catch { return [`${file} is not JSON`]; }
  const out: string[] = [];
  if (o['schema'] !== 'siso.flywheel-run/1') out.push(`${file}: schema is not siso.flywheel-run/1`);
  if (o['version'] !== version) out.push(`${file}: its version field says ${JSON.stringify(o['version'])}, not ${version}`);
  if (typeof o['tree'] !== 'string' || !HEX40.test(o['tree'])) out.push(`${file}: tree is not a 40-hex git tree id`);
  if (typeof o['state'] !== 'string' || !OK_STATES.has(o['state'])) out.push(`${file}: the run ended ${JSON.stringify(o['state'])} (must be work, idle or drain)`);
  const plane = typeof o['planeSha256'] === 'string' ? o['planeSha256'] : '';
  if (!HEX64.test(plane)) out.push(`${file}: planeSha256 is not a 64-hex SHA-256`);
  if (out.length > 0) return out;
  const sig = typeof o['ed25519'] === 'string' ? o['ed25519'] : null;
  if (opts.requireSignature || sig !== null) {
    const pub = readSigner(join(opts.repo, SIGNER_FILE));
    if (!pub) out.push(`${file}: ${SIGNER_FILE} is missing or invalid; cannot verify receipt signature`);
    else if (!sig || !verifyEd25519(flywheelWitness(o), sig, pub)) out.push(`${file}: invalid or missing Ed25519 signature`);
  }
  const treeRes = gitText(opts.repo, ['rev-parse', `${opts.sha}^{tree}`]);
  if (!treeRes.ok || o['tree'] !== treeRes.out) out.push(`${file}: tree ${String(o['tree']).slice(0, 12)} != ${opts.sha.slice(0, 12)}^{tree}`);
  const expectedPlane = computePlaneSha256At(opts.repo, opts.sha);
  if (plane !== expectedPlane) out.push(`${file}: planeSha256 ${plane.slice(0, 12)} != ${expectedPlane.slice(0, 12)}`);
  out.push(...evidenceProblems(opts.repo, opts.certDir, file, o, opts.sha));
  return out;
}

const writeGhOutput = (file: string | undefined, kv: Record<string, string>): void => {
  if (file) appendFileSync(file, `${Object.entries(kv).map(([k, v]) => `${k}=${v.replaceAll('\n', ' ')}`).join('\n')}\n`);
};

export function main(argv: readonly string[]): number {
  const [cmd, ...rest] = argv;
  const str = { type: 'string' } as const;
  try {
    if (cmd === 'plan') {
      const v = parseArgs({ args: rest, options: { repo: { ...str, default: '.' }, base: str, head: { ...str, default: 'HEAD' }, 'github-output': str } }).values;
      if (!v.base) { process.stderr.write('siso-flywheel-fresh plan: --base required\n'); return 2; }
      const d = planCertification(resolve(v.repo), v.base, v.head);
      writeGhOutput(v['github-output'], {
        certify: String(d.certify), blocked: String(d.blocked), plane_changed: String(d.planeChanged),
        version_changed: String(d.versionChanged), already_tagged: String(d.alreadyTagged),
        version: d.version, reason: d.reason, fix: d.fix, base: d.base, mutant_shares: JSON.stringify(d.mutantShares),
      });
      process.stdout.write(`${JSON.stringify(d)}\n`);
      return 0;
    }
    if (cmd === 'record') {
      const v = parseArgs({ args: rest, options: {
        repo: { ...str, default: '.' }, dir: str, 'run-id': str, sha: str, 'plane-sha256': str, 'github-output': str,
      } }).values;
      if (!v.dir || !v['run-id'] || !v.sha) { process.stderr.write('siso-flywheel-fresh record: --dir, --run-id, --sha required\n'); return 2; }
      const repo = resolve(v.repo), certDir = resolve(v.dir);
      const planeSha256 = v['plane-sha256'] ?? computePlaneSha256(repo);
      const { version, record, outFile } = buildRunRecord({ repo, certDir, runId: v['run-id'], sha: v.sha, planeSha256 });
      writeFileSync(outFile, `${JSON.stringify(record, null, 2)}\n`);
      writeFileSync(join(certDir, 'certify', 'head-sha.txt'), `${v.sha}\n`);
      writeGhOutput(v['github-output'], { state: String(record['state']), version });
      process.stdout.write(`wrote ${outFile} (state=${String(record['state'])})\n`);
      return record['state'] === 'blocked' ? 1 : 0;
    }
    if (cmd === 'verify-artifact') {
      const v = parseArgs({ args: rest, options: {
        repo: { ...str, default: '.' }, dir: str, sha: str, 'require-signature': { type: 'boolean', default: false },
      } }).values;
      if (!v.dir || !v.sha) { process.stderr.write('siso-flywheel-fresh verify-artifact: --dir, --sha required\n'); return 2; }
      const problems = verifyArtifact({ repo: resolve(v.repo), certDir: resolve(v.dir), sha: v.sha, requireSignature: v['require-signature'] });
      if (problems.length === 0) { process.stdout.write(`siso-flywheel-fresh: verified artifact for ${v.sha.slice(0, 12)}\n`); return 0; }
      for (const p of problems) process.stdout.write(`FAIL verify-artifact: ${p}\n`);
      return 1;
    }
    process.stderr.write('usage: siso-flywheel-fresh.ts <plan|record|verify-artifact> [options]\n');
    return 2;
  } catch (e) {
    process.stderr.write(`siso-flywheel-fresh: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
