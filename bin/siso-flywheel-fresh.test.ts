import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../packages/contract/contract.api.ts';
import { SIGNER_FILE } from '../packages/teeth/index.ts';
import {
  type Ask, buildRunRecord, certifiedBy, computePlaneSha256, computePlaneSha256At,
  flywheelWitness, main, planCertification, planGroup, queueRule, ruleStands, RUN_INPUTS, verifyArtifact, waitForReleases,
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
    'seeds.json': { schema: 'bedrock.seeds/1', tree, freshRuns: 2000, failures: overrides.failures ?? 0, ops: 50000 },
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

test('planCertification: a change without a version merges and is certified by the next release; a bump certifies; a tagged version is blocked', async (t) => {
  const { dir, sha: base } = makeRepo(t, '1.0.0');
  git(dir, 'tag', 'v1.0.0', base);

  write(dir, 'src/app.ts', 'export const app = 2;\n');
  const ordinary = commit(dir, 'app only');
  assert.deepEqual(planCertification(dir, base, ordinary.sha), {
    certify: false, blocked: false, planeChanged: false, versionChanged: false, alreadyTagged: true,
    version: '1.0.0', reason: 'neither enforcement plane nor version changed since merge base', fix: '',
  });

  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 2;\n');
  const planeNoBump = commit(dir, 'plane without bump');
  assert.deepEqual(planCertification(dir, base, planeNoBump.sha), {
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
  const bump = ['plan', '--repo', dir, '--base', base, '--head', planeAndBump.sha, '--github-output', outFile];
  assert.equal(await main(bump, () => assert.fail('asks nobody'), ''), 0);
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
  const bases = new Set(workflow.match(/(?<=DIFF_BASE: )\$\{\{[^}]*\}\}/g));
  assert.deepEqual([...bases], ['${{ needs.plan.outputs.base }}', "${{ github.event.merge_group.base_sha || 'HEAD^1' }}"]);
});

test('buildRunRecord and verifyArtifact: valid passes; wrong sha, tampered record/receipt, blocked, plane or sig fail', async (t) => {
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
  assert.equal(await main(['verify-artifact', '--repo', dir, '--dir', certDir, '--sha', sha]), 0);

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
  assert.equal(await main(['verify-artifact', '--repo', dir, '--dir', certDir, '--sha', sha]), 1);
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
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', GITHUB_EVENT_NAME: '' } });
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
    version: '1.0.1', reason: 'version 1.0.0 -> 1.0.1', fix: '', base, releasesAhead: [], rule: '',
  });
  assert.deepEqual(bump.given, {
    certify: 'true', blocked: 'false', plane_changed: 'false', version_changed: 'true', already_tagged: 'false',
    version: '1.0.1', reason: 'version 1.0.0 -> 1.0.1', fix: '', base, releases_ahead: '', rule: '',
  });
  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 2;\n');
  assert.equal(plan(commit(dir, 'and the plane').sha, base).given['reason'], 'enforcement plane changed; version 1.0.0 -> 1.0.1');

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
    [[], /^usage: siso-flywheel-fresh\.ts <plan\|releases-ahead\|record\|verify-artifact>/],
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

/** main 1.0.0, then in the queue: a change, release 1.0.1, a change, release 1.0.2, and the change that asks. */
const queueOfFive = (t: TestContext): { dir: string; main: string; shas: string[] } => {
  const { dir, sha } = makeRepo(t, '1.0.0');
  const put = (file: string, body: unknown): string => { write(dir, file, body); return commit(dir, file).sha; };
  return { dir, main: sha, shas: [put('a.ts', '1\n'), put('package.json', { version: '1.0.1' }), put('b.ts', '2\n'),
    put('package.json', { version: '1.0.2' }), put('c.ts', '3\n')] };
};

test('a queue run answers for what lands with it: its own lines under ALLGREEN, else all that main lacks and each release among it', (t) => {
  const { dir, main: base, shas } = queueOfFive(t), [, one = '', , two = '', last = ''] = shas;
  assert.deepEqual(planGroup(dir, `${last}^1`, base, 'ALLGREEN', last), { base: two, releasesAhead: [] });
  for (const rule of ['HEADGREEN', '', 'undefined']) {
    assert.deepEqual(planGroup(dir, `${last}^1`, base, rule, last), { base, releasesAhead: [one, two] }, `rule '${rule}'`);
  }
  assert.deepEqual(planGroup(dir, `${two}^1`, base, 'HEADGREEN', two), { base, releasesAhead: [one] }, 'a release asks for the one before it, not for itself');
  assert.deepEqual(planGroup(dir, `${last}^1`, one, 'HEADGREEN', last), { base: one, releasesAhead: [two] }, 'the first is in main by now');
  assert.deepEqual(planGroup(dir, `${last}^1`, '', 'HEADGREEN', last), { base: two, releasesAhead: [] }, 'a pull request stands before nobody');
  assert.throws(() => planGroup(dir, `${last}^1`, 'gone', 'HEADGREEN', last), /gone and \w+ have no commit in common/);
});

test('the plan writes the base and the releases ahead by the rule GitHub names, and takes no answer for the wider one', async (t) => {
  const { dir, main: base, shas } = queueOfFive(t), [, one = '', , two = '', last = ''] = shas, file = join(dir, 'gh-out');
  git(dir, 'update-ref', 'refs/remotes/origin/try/one', base);
  const of = ['--group-ref', 'refs/heads/try/one'], asked: string[] = [];
  const said = async (answer: unknown, ...more: string[]): Promise<string[]> => {
    writeFileSync(file, '');
    const args = ['plan', '--repo', dir, '--base', two, '--head', last, '--github-output', file, ...more];
    assert.equal(await main(args, (path) => { asked.push(path); return Promise.resolve(answer); }, more.length > 0 ? 'merge_group' : 'pull_request'), 0);
    return readFileSync(file, 'utf8').split('\n').filter((l) => /^(?:base|releases_ahead|certify|rule)=/.test(l));
  };
  assert.deepEqual(await said(ruleSays('ALLGREEN'), ...of), ['certify=false', `base=${two}`, 'releases_ahead=', 'rule=ALLGREEN']);
  for (const wide of [null, [], ruleSays(), ruleSays('ALLGREEN', 'ALLGREEN'), { message: 'no' }]) {
    assert.deepEqual(await said(wide, ...of), ['certify=false', `base=${base}`, `releases_ahead=${one} ${two}`, 'rule=']);
  }
  assert.deepEqual((await said(ruleSays('HEADGREEN'), ...of)).slice(1), [`base=${base}`, `releases_ahead=${one} ${two}`, 'rule=HEADGREEN']);
  assert.deepEqual([...new Set(asked)], ['rules/branches/try%2Fone'], 'the queue of the branch the group is for');
  assert.equal(await main(['plan', '--repo', dir, '--base', two, '--group-ref', 'refs/tags/v1.0.0'], () => assert.fail('no branch')), 2);
  for (const none of [[], ['--group-ref', '']]) {
    const nameless = ['plan', '--repo', dir, '--base', two, '--head', last, ...none], nobody: Ask = () => assert.fail('no branch to ask about');
    assert.equal(await main(nameless, nobody, 'merge_group'), 2, 'a queue run that names no branch is not a pull request');
    assert.equal(await main(nameless, nobody, 'pull_request'), 0);
  }
  asked.length = 0;
  assert.deepEqual(await said(null), ['certify=false', `base=${two}`, 'releases_ahead=', 'rule=']);
  assert.deepEqual(asked, [], 'a pull request asks nobody');
  assert.equal(await queueRule('main', () => Promise.resolve(ruleSays('HEADGREEN'))), 'HEADGREEN');
});

const R1 = '1'.repeat(40), R2 = '2'.repeat(40);
const check = (head_sha: string, conclusion: string | null, more: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name: 'certified', head_sha, status: conclusion === null ? 'in_progress' : 'completed', conclusion, app: { id: 15368 }, ...more });

test('only the answer of a release\'s own run counts: green, red, or none yet', () => {
  const by = (...check_runs: unknown[]): string => certifiedBy({ check_runs }, R1);
  assert.equal(by(check(R1, 'success')), 'yes');
  assert.equal(by(check(R1, 'skipped'), check(R1, 'success')), 'yes', 'the push run of the same commit skips the job');
  for (const red of ['failure', 'cancelled', 'timed_out', 'neutral', 'action_required', 'stale']) assert.equal(by(check(R1, red)), 'no', red);
  assert.equal(by(check(R1, 'success'), check(R1, 'failure')), 'no', 'a green one beside a red one');
  const nothing: readonly (readonly [string, unknown[]])[] = [
    ['never started', []], ['still running', [check(R1, null)]], ['run again', [check(R1, 'success'), check(R1, null)]],
    ['only skipped', [check(R1, 'skipped')]], ['another commit', [check(R2, 'success')]],
    ['another app', [check(R1, 'success', { app: { id: 1 } })]], ['no app', [check(R1, 'success', { app: null })]],
    ['another check', [check(R1, 'success', { name: 'fast' })]],
  ];
  for (const [name, rows] of nothing) assert.equal(by(...rows), 'wait', name);
  for (const body of [null, {}, { check_runs: 'yes' }, []]) assert.equal(certifiedBy(body, R1), 'wait', JSON.stringify(body));
});

test('a change behind releases waits for each of them, and never lands past one that is red, stopped or silent', async () => {
  let pauses = 0;
  const pause = (): Promise<void> => { pauses++; return Promise.resolve(); };
  const wait = (shas: string[], says: (sha: string, nth: number) => unknown): Promise<string | null> => {
    const seen = new Map<string, number>();
    pauses = 0;
    return waitForReleases(shas, (path) => {
      const sha = /^commits\/(\w{40})\/check-runs\?check_name=certified&/.exec(path)?.[1] ?? assert.fail(path), nth = (seen.get(sha) ?? 0) + 1;
      seen.set(sha, nth);
      return Promise.resolve(says(sha, nth));
    }, pause);
  };
  const runs = (...check_runs: unknown[]): unknown => ({ check_runs });
  assert.equal(await wait([], () => assert.fail('nobody to ask')), null);
  assert.equal(await wait([R1], (sha) => runs(check(sha, 'success'))), null);
  assert.equal(pauses, 0, 'an answer that is there is taken at once');
  assert.equal(await wait([R1, R2], (sha, nth) => (nth < 3 ? null : runs(check(sha, 'success')))), null, 'GitHub away twice, then both green');
  assert.equal(pauses, 4);
  assert.match(await wait([R1, R2], (sha) => runs(check(sha, sha === R1 ? 'success' : 'failure'))) ?? '', /^the release 2{12} before this change is red/);
  assert.match(await wait([R1], (sha, nth) => runs(check(sha, nth < 5 ? null : 'cancelled'))) ?? '', /^the release 1{12} before this change is red/);
  assert.match(await wait([R1], () => runs()) ?? '', /^the release 1{12} before this change never answered$/);
  assert.equal(pauses, 49, 'half a minute each: under the 30 minutes of the job');
  assert.match(await wait([R1], () => runs(check(R2, 'success'))) ?? '', /never answered/);
  assert.equal(await wait(['v3.29.0'], () => assert.fail('not a commit')), "'v3.29.0' is not a commit");
});

const ruleSays = (...names: string[]): unknown => [{ type: 'deletion' },
  ...names.map((grouping_strategy) => ({ type: 'merge_queue', parameters: { grouping_strategy } }))];

test('a run that measured its own lines only is red when the queue has another rule at its end, or nobody can say which', async () => {
  let pauses = 0;
  const at = (planned: string, ...answers: unknown[]): Promise<string | null> => {
    pauses = 0;
    return ruleStands(planned, 'main', (path) => {
      assert.equal(path, 'rules/branches/main');
      return Promise.resolve(answers.length > 1 ? answers.shift() : answers[0]);
    }, () => { pauses++; return Promise.resolve(); });
  };
  assert.equal(await at('ALLGREEN', ruleSays('ALLGREEN')), null);
  assert.equal(pauses, 0);
  assert.equal(await at('ALLGREEN', null, null, null, ruleSays('ALLGREEN')), null, 'GitHub away for a while');
  assert.equal(pauses, 3);
  assert.match(await at('ALLGREEN', ruleSays('HEADGREEN')) ?? '', /was ALLGREEN when this run was planned and is 'HEADGREEN' now/, 'switched in between');
  assert.match(await at('ALLGREEN', null) ?? '', /is '' now/, 'unreadable to the end');
  assert.equal(pauses, 3);
  assert.match(await at('ALLGREEN', ruleSays()) ?? '', /is '' now/, 'no queue any more');
  for (const wide of ['HEADGREEN', '']) assert.equal(await ruleStands(wide, 'main', () => assert.fail('it measured from main')), null);
});

test('releases-ahead: 0 for none and for green ones, 1 behind a red one or under another rule, 2 when it was told too little', async () => {
  const green = (path: string): Promise<unknown> => Promise.resolve(path === 'rules/branches/main' ? ruleSays('HEADGREEN')
    : { check_runs: [check(path.split('/')[1] ?? '', path.includes(R1) ? 'success' : 'failure')] });
  const run = (shas: string, rule: string): Promise<number> =>
    main(['releases-ahead', '--shas', shas, '--rule', rule, '--group-ref', 'refs/heads/main'], green);
  assert.equal(await run('', ''), 0);
  assert.equal(await run(R1, 'HEADGREEN'), 0);
  assert.equal(await run(`${R1} ${R2}`, 'HEADGREEN'), 1);
  assert.equal(await run(R1, 'ALLGREEN'), 1);
  assert.equal(await main(['releases-ahead', '--shas', R1, '--rule', ''], green), 2);
  assert.equal(await main(['releases-ahead', '--rule', '', '--group-ref', ''], green), 2);
  const empty = ['releases-ahead', '--shas', '', '--rule', '', '--group-ref', ''];
  assert.equal(await main(empty, green, 'merge_group'), 2, 'a queue run that names no branch is not a pull request');
  assert.equal(await main(empty, green, 'pull_request'), 0);
});

test('only a good answer of GitHub is believed: an error whose body reads like one is no answer', async (t) => {
  const sha = 'a'.repeat(40), ref = 'refs/heads/main', asked: string[] = [], said: string[] = [], waited: unknown[] = [];
  let answers: (Response | Error)[] = [];
  const env = { GH_TOKEN: process.env['GH_TOKEN'], GITHUB_REPOSITORY: process.env['GITHUB_REPOSITORY'] };
  t.after(() => { for (const [k, v] of Object.entries(env)) if (v === undefined) Reflect.deleteProperty(process.env, k); else process.env[k] = v; });
  process.env['GITHUB_REPOSITORY'] = 'o/r';
  t.mock.method(globalThis, 'fetch', (url: string, o: { headers: Record<string, string>; signal: AbortSignal }) => {
    assert.ok(o.signal instanceof AbortSignal, 'a question ends by itself');
    asked.push(`${url} ${o.headers['authorization'] ?? 'no token'}`);
    const next = answers.shift() ?? new Error('nobody there');
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  t.mock.method(globalThis, 'setTimeout', (then: () => void, ms: unknown) => { waited.push(ms); queueMicrotask(then); });
  t.mock.method(process.stderr, 'write', (text: string) => { said.push(text); return true; });
  const good = JSON.stringify({ check_runs: [{ name: 'certified', head_sha: sha, app: { id: 15368 }, status: 'completed', conclusion: 'success' }] });
  const rule = JSON.stringify([{ type: 'merge_queue', parameters: { grouping_strategy: 'ALLGREEN' } }]);
  const run = (planned: string, shas: string, ...then: (Response | Error)[]): Promise<number> => {
    answers = then; asked.length = 0; said.length = 0; waited.length = 0;
    return main(['releases-ahead', '--shas', shas, '--rule', planned, '--group-ref', ref], undefined, 'merge_group');
  };
  const url = `https://api.github.com/repos/o/r/commits/${sha}/check-runs?check_name=certified&per_page=100`;

  Reflect.deleteProperty(process.env, 'GH_TOKEN');
  assert.equal(await run('HEADGREEN', sha, new Response(good, { status: 500 }), new Response(good, { status: 403 }), new Error('cut'), new Response(good)), 0);
  assert.deepEqual(asked, Array(4).fill(`${url} no token`), 'three that are no answer, then the good one');
  assert.deepEqual(waited, [30_000, 30_000, 30_000]);
  for (const word of [/answers 500 to commits/, /answers 403 to commits/, /does not answer commits.*cut/]) assert.match(said.join(''), word);

  process.env['GH_TOKEN'] = 'tok';
  assert.equal(await run('HEADGREEN', sha, ...Array.from({ length: 60 }, () => new Response(good, { status: 500 }))), 1, 'never a yes');
  assert.equal(asked.length, 50);
  assert.equal(asked[0], `${url} Bearer tok`);

  assert.equal(await run('ALLGREEN', '', new Response(rule)), 0);
  assert.deepEqual(asked, ['https://api.github.com/repos/o/r/rules/branches/main Bearer tok']);
  const refusals = Array.from({ length: 4 }, () => new Response(rule, { status: 403 }));
  assert.equal(await run('ALLGREEN', '', ...refusals), 1, 'a rule nobody named does not stand');

  assert.equal(await main(['releases-ahead', '--shas', sha], undefined, 'merge_group'), 2);
  assert.match(said.join(''), /--shas, --rule, --group-ref required/);
});

test('a base that is not a commit this tool can name is refused', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fresh-sha256-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  git(dir, 'init', '-q', '--object-format=sha256');
  write(dir, 'package.json', { version: '1.0.0' });
  const { sha } = commit(dir, 'one');
  assert.equal(sha.length, 64);
  assert.throws(() => planGroup(dir, sha, '', ''), /have no commit in common/, 'git says yes, but with no commit of ours');
  assert.throws(() => planGroup(dir, 'nowhere', '', ''), /have no commit in common/);
});
