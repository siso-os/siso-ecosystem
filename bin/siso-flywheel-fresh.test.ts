import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../packages/contract/contract.api.ts';
import { SIGNER_FILE } from '../packages/teeth/index.ts';
import {
  buildRunRecord, computePlaneSha256, computePlaneSha256At,
  flywheelWitness, main, planCertification, RUN_INPUTS, verifyArtifact,
} from './siso-flywheel-fresh.ts';

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', dir, ...ID, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir: string, msg: string): { sha: string; tree: string } => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return { sha: git(dir, 'rev-parse', 'HEAD'), tree: git(dir, 'rev-parse', 'HEAD^{tree}') };
};
const write = (dir: string, rel: string, body: unknown): string => {
  const full = join(dir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  const text = typeof body === 'string' ? body : `${JSON.stringify(body, null, 2)}\n`;
  writeFileSync(full, text);
  return text;
};

function makeRepo(t: { after: (f: () => void) => void }, version: string): { dir: string; sha: string; tree: string } {
  const dir = mkdtempSync(join(tmpdir(), 'siso-cert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, 'package.json', { version });
  write(dir, 'mutants.json', { mutants: [{ id: 'M1' }, { id: 'M2' }] });
  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 1;\n');
  write(dir, 'src/app.ts', 'export const app = 1;\n');
  return { dir, ...commit(dir, 'init') };
}

function makeReceipts(certDir: string, tree: string, overrides: {
  state?: string; mutantK?: string[]; survived?: string[]; failures?: number;
} = {}): void {
  const docs: Record<(typeof RUN_INPUTS)[number], Record<string, unknown>> = {
    'check.json': { schema: 'siso.check/1', tree, ok: true, runs: [{ exit: 0 }, { exit: 0 }, { exit: 0 }] },
    'pass-k.json': { schema: 'siso.pass-k/1', tree, ok: true, k: 3, cmd: 'npm test', runs: [{ ok: true }, { ok: true }, { ok: true }] },
    'audit.json': { schema: 'siso.audit/1', tree, tier: 'T3' },
    'every-test-runs.json': { schema: 'siso.every-test-runs/1', tree, ok: true, testFiles: 10, orphans: [] },
    'mutants-ledger.json': {
      schema: 'siso.mutants-ledger/2', tree, K: overrides.mutantK ?? ['M1', 'M2'],
      survived: overrides.survived ?? [], error: [],
    },
    'seeds.json': { schema: 'siso.seeds/1', tree, freshRuns: 2000, failures: overrides.failures ?? 0, ops: 50000 },
  };
  const inputs = RUN_INPUTS.map((name) => {
    const text = write(certDir, `receipts/${name}`, docs[name]);
    return { name, sha256: sha256(Buffer.from(text, 'utf8')), state: 'fresh' };
  });
  write(certDir, 'certify/next-work.json', {
    schema: 'siso.next-work/1', now: '2026-12-22T00:00:00.000Z', tree,
    state: overrides.state ?? 'work', counts: { R0: 0, held: 0 }, inputs, held: [],
  });
}

test('computePlaneSha256At matches worktree computePlaneSha256 and skips symlinks', (t) => {
  const { dir, sha } = makeRepo(t, '1.0.0');
  const expected = computePlaneSha256(dir);
  assert.equal(computePlaneSha256At(dir, sha), expected);
  assert.equal(computePlaneSha256At(dir, 'HEAD'), expected);
  symlinkSync(join(dir, 'packages/teeth/rule.ts'), join(dir, 'packages/teeth/link.ts'));
  assert.equal(computePlaneSha256(dir), expected);
  rmSync(join(dir, 'packages/teeth/link.ts'));
  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 2;\n');
  assert.notEqual(computePlaneSha256(dir), expected);
});

test('planCertification: a change without a version merges and is certified by the next release; a bump certifies; a tagged version is blocked', (t) => {
  const { dir, sha: base } = makeRepo(t, '1.0.0');
  git(dir, 'tag', 'v1.0.0', base);

  write(dir, 'src/app.ts', 'export const app = 2;\n');
  const ordinary = commit(dir, 'app only');
  const same = { base, mutantShares: ['1/1'] };
  assert.deepEqual(planCertification(dir, base, ordinary.sha), {
    ...same,
    certify: false, blocked: false, planeChanged: false, versionChanged: false, alreadyTagged: true,
    version: '1.0.0', reason: 'neither enforcement plane nor version changed since merge base', fix: '',
  });

  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 2;\n');
  const planeNoBump = commit(dir, 'plane without bump');
  assert.deepEqual(planCertification(dir, base, planeNoBump.sha), {
    ...same,
    certify: false, blocked: false, planeChanged: true, versionChanged: false, alreadyTagged: true,
    version: '1.0.0', reason: 'enforcement plane changed: the next release certifies it', fix: '',
  });

  write(dir, 'package.json', { version: '1.0.1' });
  const planeAndBump = commit(dir, 'plane with bump');
  const cert = planCertification(dir, base, planeAndBump.sha);
  assert.equal(cert.certify, true);
  assert.equal(cert.blocked, false);
  assert.equal(cert.planeChanged, true);
  assert.equal(cert.versionChanged, true);

  git(dir, 'tag', 'v1.0.2', base);
  write(dir, 'package.json', { version: '1.0.2' });
  const taken = planCertification(dir, planeAndBump.sha, commit(dir, 'a taken version').sha);
  assert.deepEqual([taken.certify, taken.blocked, taken.fix], [false, true, 'node bin/siso.ts release patch']);
  assert.match(taken.reason, /v1\.0\.2 is already tagged/);

  const outFile = join(dir, 'gh-out');
  assert.equal(main(['plan', '--repo', dir, '--base', base, '--head', planeAndBump.sha, '--github-output', outFile]), 0);
  assert.match(readFileSync(outFile, 'utf8'), /^certify=true$/m);
  assert.match(readFileSync(outFile, 'utf8'), /^blocked=false$/m);
});

test('a release that lands on main while a change is open is not the change’s own', (t) => {
  const { dir, sha: opened } = makeRepo(t, '1.0.0');
  git(dir, 'checkout', '-q', '-b', 'change');
  write(dir, 'docs/note.md', 'the change\n');
  commit(dir, 'the change');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'package.json', { version: '1.0.1' });
  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 2;\n');
  git(dir, 'tag', 'v1.0.1', commit(dir, 'a release by somebody else').sha);
  git(dir, 'merge', '-q', '--no-ff', '-m', 'as GitHub checks it out', 'change');
  const plan = planCertification(dir, 'HEAD^1');
  assert.deepEqual([plan.blocked, plan.versionChanged, plan.planeChanged], [false, false, false]);
  assert.match(planCertification(dir, opened).reason, /already tagged/, 'the old question blamed the change');
  const workflow = readFileSync(new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8');
  assert.deepEqual(workflow.match(/(?<=DIFF_BASE: )\$\{\{[^}]*\}\}/g),
    ['${{ needs.plan.outputs.base }}', "${{ github.event_name == 'merge_group' && 'origin/main' || 'HEAD^1' }}"],
    'one base for the whole run, and in the queue it is main');
});

test('a group in the queue: the last one answers for the lines of all, and nothing lands behind an unfinished release', (t) => {
  const { dir, sha: main0 } = makeRepo(t, '1.0.0');
  write(dir, 'src/first.ts', 'export const first = 1;\n');
  const first = commit(dir, 'first change of the group');
  write(dir, 'docs/last.md', 'nothing to measure here\n');
  const last = commit(dir, 'last change of the group');
  assert.equal(planCertification(dir, 'main~2', last.sha).base, main0);
  const changed = (base: string): string => spawnSync('git', ['diff', '--name-only', `${base}...${last.sha}`], { cwd: dir, encoding: 'utf8' }).stdout;
  assert.match(changed(planCertification(dir, main0, last.sha).base), /src\/first\.ts/, 'the middle one is measured by the last');
  assert.doesNotMatch(changed(first.sha), /src\/first\.ts/, 'from the change ahead nobody would see it');

  write(dir, 'package.json', { version: '1.0.1' });
  const release = commit(dir, '1.0.1');
  assert.deepEqual([planCertification(dir, main0, release.sha)].map((d) => [d.certify, d.blocked]), [[true, false]], 'the release itself, behind others');
  write(dir, 'src/app.ts', 'export const app = 3;\n');
  const behind = planCertification(dir, main0, commit(dir, 'behind the release').sha);
  assert.deepEqual([behind.certify, behind.blocked], [false, true]);
  assert.match(behind.reason, /^v1\.0\.1 stands before this change in the merge queue and has to land first$/);
  write(dir, 'package.json', { version: '1.0.2' });
  const next = planCertification(dir, main0, commit(dir, 'a second release behind the first').sha);
  assert.deepEqual([next.certify, next.blocked], [false, true], 'a release cannot carry another one either');
  assert.equal(planCertification(dir, release.sha, 'HEAD~1').blocked, false, 'once the release is in main');
});

test('the mutants run in one share when there is little to measure, in three when there is more or everything rests on it', (t) => {
  const { dir, sha: base } = makeRepo(t, '1.0.0');
  const shares = (file: string, lines: number): readonly string[] => {
    write(dir, file, 'x();\n'.repeat(lines));
    const got = planCertification(dir, base, commit(dir, file).sha).mutantShares;
    git(dir, 'checkout', '-q', '--detach', base);
    return got;
  };
  assert.deepEqual(shares('docs/a.md', 900), ['1/1']);
  assert.deepEqual(shares('src/a.ts', 150), ['1/1']);
  assert.deepEqual(shares('src/b.tsx', 151), ['1/3', '2/3', '3/3']);
  assert.deepEqual(shares('packages/contract/a.ts', 1), ['1/3', '2/3', '3/3']);
});

test('buildRunRecord and verifyArtifact: valid passes; wrong sha, tampered record/receipt, blocked, plane or sig fail', (t) => {
  const { dir, sha, tree } = makeRepo(t, '2.0.0');
  const certDir = mkdtempSync(join(tmpdir(), 'siso-cert-out-'));
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  makeReceipts(certDir, tree);
  const planeSha256 = computePlaneSha256At(dir, sha);
  const built = buildRunRecord({ repo: dir, certDir, runId: '12345', sha, planeSha256 });
  assert.deepEqual(Object.keys(built.record), [
    'schema', 'version', 'tree', 'planeSha256', 'now', 'router', 'state', 'counts', 'inputs', 'refreshed', 'held',
  ]);
  const refreshed = built.record['refreshed'] as Record<string, Record<string, unknown>>;
  assert.equal(refreshed['mutants-ledger.json']?.['K'], 2);
  assert.equal(refreshed['every-test-runs.json']?.['testFiles'], 10);
  assert.equal(refreshed['pass-k.json']?.['runs'], 3);
  assert.equal(refreshed['check.json']?.['runs'], 3);
  writeFileSync(built.outFile, `${JSON.stringify(built.record, null, 2)}\n`);
  writeFileSync(join(certDir, 'certify', 'head-sha.txt'), `${sha}\n`);
  assert.deepEqual(verifyArtifact({ repo: dir, certDir, sha }), []);
  assert.equal(main(['verify-artifact', '--repo', dir, '--dir', certDir, '--sha', sha]), 0);

  // Mutants count mismatch refused (checked while HEAD is still sha)
  const shortDir = mkdtempSync(join(tmpdir(), 'siso-cert-short-'));
  t.after(() => rmSync(shortDir, { recursive: true, force: true }));
  makeReceipts(shortDir, tree, { mutantK: ['M1'] });
  const shortBuilt = buildRunRecord({ repo: dir, certDir: shortDir, runId: '1', sha, planeSha256 });
  writeFileSync(shortBuilt.outFile, `${JSON.stringify(shortBuilt.record, null, 2)}\n`);
  writeFileSync(join(shortDir, 'certify', 'head-sha.txt'), `${sha}\n`);
  assert.match(verifyArtifact({ repo: dir, certDir: shortDir, sha }).join('\n'), /killed 1, but commit plants 2/);

  // Evidence for another sha refused (both head-sha.txt mismatch and tree mismatch)
  write(dir, 'src/app.ts', 'export const app = 99;\n');
  const other = commit(dir, 'other');
  assert.match(verifyArtifact({ repo: dir, certDir, sha: other.sha }).join('\n'), /does not match/);
  writeFileSync(join(certDir, 'certify', 'head-sha.txt'), `${other.sha}\n`);
  assert.match(verifyArtifact({ repo: dir, certDir, sha: other.sha }).join('\n'), /tree .* !=/);
  writeFileSync(join(certDir, 'certify', 'head-sha.txt'), `${sha}\n`);

  // Tampered record refused
  const tampered = { ...built.record, refreshed: { ...refreshed, 'mutants-ledger.json': { K: 99, survived: 0, error: 0 } } };
  writeFileSync(built.outFile, `${JSON.stringify(tampered, null, 2)}\n`);
  assert.match(verifyArtifact({ repo: dir, certDir, sha }).join('\n'), /does not match receipts\/mutants-ledger\.json/);

  // Blocked state refused
  writeFileSync(built.outFile, `${JSON.stringify({ ...built.record, state: 'blocked' }, null, 2)}\n`);
  assert.match(verifyArtifact({ repo: dir, certDir, sha }).join('\n'), /blocked/);

  // Plane mismatch refused
  writeFileSync(built.outFile, `${JSON.stringify({ ...built.record, planeSha256: '0'.repeat(64) }, null, 2)}\n`);
  assert.match(verifyArtifact({ repo: dir, certDir, sha }).join('\n'), /planeSha256/);

  // Tampered receipt bytes refused
  writeFileSync(built.outFile, `${JSON.stringify(built.record, null, 2)}\n`);
  writeFileSync(join(certDir, 'receipts', 'audit.json'), '{"tier":"T0"}\n');
  assert.match(verifyArtifact({ repo: dir, certDir, sha }).join('\n'), /audit\.json sha256 mismatch/);
  assert.equal(main(['verify-artifact', '--repo', dir, '--dir', certDir, '--sha', sha]), 1);
});

test('verifyArtifact checks Ed25519 signature when required or present', (t) => {
  const { dir } = makeRepo(t, '3.0.0');
  const kp = generateKeyPairSync('ed25519');
  const pubDer = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  write(dir, SIGNER_FILE, { schema: 'siso.proof-signer/1', alg: 'ed25519', publicKey: pubDer });
  const { sha, tree } = commit(dir, 'signer');
  const certDir = mkdtempSync(join(tmpdir(), 'siso-cert-sig-'));
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  makeReceipts(certDir, tree);
  const built = buildRunRecord({ repo: dir, certDir, runId: '42', sha, planeSha256: computePlaneSha256At(dir, sha) });
  writeFileSync(built.outFile, `${JSON.stringify(built.record, null, 2)}\n`);
  writeFileSync(join(certDir, 'certify', 'head-sha.txt'), `${sha}\n`);
  assert.match(verifyArtifact({ repo: dir, certDir, sha, requireSignature: true }).join('\n'), /invalid or missing Ed25519/);
  const sig = edSign(null, Buffer.from(flywheelWitness(built.record), 'utf8'), kp.privateKey).toString('base64');
  writeFileSync(built.outFile, `${JSON.stringify({ ...built.record, ed25519: sig }, null, 2)}\n`);
  assert.deepEqual(verifyArtifact({ repo: dir, certDir, sha, requireSignature: true }), []);
  writeFileSync(built.outFile, `${JSON.stringify({ ...built.record, ed25519: 'AAAA' }, null, 2)}\n`);
  assert.match(verifyArtifact({ repo: dir, certDir, sha }).join('\n'), /invalid or missing Ed25519/);
});

const CLI = fileURLToPath(new URL('./siso-flywheel-fresh.ts', import.meta.url));
const cli = (...args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};
const outputs = (file: string): Record<string, string> =>
  Object.fromEntries(readFileSync(file, 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

test('plan, run as the merge queue runs it, compares with the point the branch left main', (t) => {
  const { dir, sha: base } = makeRepo(t, '1.0.0');
  const plan = (headSha: string, baseRef: string): { printed: unknown; given: Record<string, string> } => {
    const file = join(dir, `out-${headSha.slice(0, 8)}`);
    const r = cli('plan', '--repo', dir, '--base', baseRef, '--head', headSha, '--github-output', file);
    assert.equal(r.status, 0, r.stderr);
    return { printed: JSON.parse(r.stdout), given: outputs(file) };
  };
  git(dir, 'checkout', '-q', '-b', 'bump');
  write(dir, 'package.json', { version: '1.0.1' });
  const bump = plan(commit(dir, 'version only').sha, base);
  assert.deepEqual(bump.printed, {
    certify: true, blocked: false, planeChanged: false, versionChanged: true, alreadyTagged: false,
    version: '1.0.1', reason: 'version 1.0.0 -> 1.0.1', fix: '', base, mutantShares: ['1/1'],
  });
  assert.deepEqual(bump.given, {
    certify: 'true', blocked: 'false', plane_changed: 'false', version_changed: 'true', already_tagged: 'false',
    version: '1.0.1', reason: 'version 1.0.0 -> 1.0.1', fix: '', base, mutant_shares: '["1/1"]',
  });
  git(dir, 'checkout', '-q', '-b', 'both', base); // the queue squashes a change to one commit
  write(dir, 'package.json', { version: '1.0.1' });
  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 2;\n');
  assert.equal(plan(commit(dir, 'version and plane').sha, base).given['reason'], 'enforcement plane changed; version 1.0.0 -> 1.0.1');

  // Main moves on by itself: an ordinary branch must not be blamed for what main changed.
  git(dir, 'checkout', '-q', '-b', 'ordinary', base);
  write(dir, 'src/app.ts', 'export const app = 2;\n');
  const ordinary = commit(dir, 'app only').sha;
  assert.equal(plan(ordinary, 'bump').given['certify'], 'false');
});

test('record then verify-artifact, run as the workflow runs them, and every refusal is loud', (t) => {
  const { dir, sha, tree } = makeRepo(t, '2.0.0');
  const certDir = mkdtempSync(join(tmpdir(), 'siso-cert-cli-')), file = join(dir, 'gh-out');
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  const args = ['record', '--repo', dir, '--dir', certDir, '--run-id', '77', '--sha', sha, '--github-output', file];
  const runFile = join(certDir, 'certify', 'RUN-2.0.0.json');

  makeReceipts(certDir, tree);
  const made = cli(...args);
  assert.deepEqual([made.status, made.stdout], [0, `wrote ${runFile} (state=work)\n`], made.stderr);
  assert.deepEqual(outputs(file), { state: 'work', version: '2.0.0' });
  assert.equal(readFileSync(join(certDir, 'certify', 'head-sha.txt'), 'utf8'), `${sha}\n`);
  const record = JSON.parse(readFileSync(runFile, 'utf8'));
  assert.equal(record.planeSha256, computePlaneSha256(dir), 'without --plane-sha256 it measures the checkout');
  assert.match(record.refreshed['check.json'].steps, /certify run 77, .*mutant ledger and router on this tree\.$/);
  assert.equal('steps' in record.refreshed['audit.json'], false);
  const good = cli('verify-artifact', '--repo', dir, '--dir', certDir, '--sha', sha);
  assert.deepEqual([good.status, good.stdout], [0, `siso-flywheel-fresh: verified artifact for ${sha.slice(0, 12)}\n`]);

  // A receipt the router did not call fresh is refused by name.
  const stale = { ...record, inputs: record.inputs.map((i: { name: string }) => i.name === 'audit.json' ? { ...i, state: 'stale' } : i) };
  writeFileSync(runFile, JSON.stringify(stale));
  const bad = cli('verify-artifact', '--repo', dir, '--dir', certDir, '--sha', sha);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^FAIL verify-artifact: .*audit\.json was not fresh$/m);

  // The router said stop: the record is written for reading, and the job fails.
  makeReceipts(certDir, tree, { state: 'blocked' });
  assert.equal(cli(...args).status, 1);
  assert.equal(JSON.parse(readFileSync(runFile, 'utf8')).state, 'blocked');

  const refusals: readonly (readonly [string[], RegExp])[] = [
    [[], /^usage: siso-flywheel-fresh\.ts <plan\|record\|verify-artifact>/],
    [['plan', '--repo', dir], /plan: --base required/],
    [['record', '--repo', dir, '--dir', certDir, '--run-id', '77'], /record: --dir, --run-id, --sha required/],
    [['verify-artifact', '--repo', dir, '--dir', certDir], /verify-artifact: --dir, --sha required/],
    [['record', '--repo', dir, '--dir', certDir, '--run-id', '77', '--sha', 'nope'], /^siso-flywheel-fresh: sha must be 40/],
  ];
  for (const [argv, why] of refusals) {
    const r = cli(...argv);
    assert.equal(r.status, 2, argv.join(' '));
    assert.match(r.stderr, why);
  }
});
