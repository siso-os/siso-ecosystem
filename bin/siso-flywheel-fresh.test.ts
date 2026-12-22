import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SIGNER_FILE } from '../packages/teeth/index.ts';
import { RUN_INPUTS, computePlaneSha256, flywheelProblems, flywheelState, flywheelWitness, main } from './siso-flywheel-fresh.ts';

delete process.env['GITHUB_EVENT_NAME']; // CI runs this file inside a pull request, where main() only warns; `under` names its event
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', dir, ...ID, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir: string, msg: string): string => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD^{tree}');
};
const write = (dir: string, rel: string, body: unknown): void => {
  mkdirSync(join(dir, rel, '..'), { recursive: true });
  writeFileSync(join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body));
};

/** A receipt with every piece of run evidence a real router run leaves (two mutants planted in the fixture). */
const run = (v: string, tree: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 'siso.flywheel-run/1', version: v, tree, state: 'work',
  inputs: RUN_INPUTS.map((name) => ({ name, sha256: 'c'.repeat(64), state: 'fresh' })),
  refreshed: { 'check.json': { ok: true, runs: 3 }, 'pass-k.json': { ok: true, k: 3 }, 'mutants-ledger.json': { K: 2, survived: 0, error: 0 },
    'seeds.json': { freshRuns: 2000, failures: 0 } },
  ...over,
});

/** A git repo at `version` whose release commit plants two mutants and ships an enforcement file. */
function repo(t: { after: (f: () => void) => void }, version: string): { dir: string; tree: string } {
  const dir = mkdtempSync(join(tmpdir(), 'siso-flywheel-')); // never inside the live repo, where walkers see it come and go
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, 'package.json', { version });
  write(dir, 'mutants.json', { mutants: [{ id: 'M1' }, { id: 'M2' }] });
  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 1\n');
  return { dir, tree: commit(dir, 'release') };
}

test('P12: bumping package.json without a new run receipt is red; the matching receipt is green', (t) => {
  const { dir, tree } = repo(t, '1.1.1');
  write(dir, 'docs/flywheel/RUN-1.1.0.json', run('1.1.0', tree));
  write(dir, 'docs/flywheel/RUN-1.1.1.json', run('1.1.1', tree));
  commit(dir, 'receipts');
  write(dir, 'package.json', { version: '1.1.2' });
  const bumped = commit(dir, 'bump');
  assert.deepEqual(flywheelProblems(dir), ['the newest flywheel run is RUN-1.1.1.json, but package.json is 1.1.2']);
  assert.equal(main(['--repo', dir]), 1);
  write(dir, 'docs/flywheel/RUN-1.1.2.json', run('1.1.2', bumped));
  commit(dir, 'run on 1.1.2');
  assert.deepEqual(flywheelProblems(dir), []);
  assert.equal(main(['--repo', dir]), 0);
});

test('P12: versions sort as numbers, and a forged or blocked receipt is red', (t) => {
  const { dir, tree } = repo(t, '1.10.0');
  write(dir, 'docs/flywheel/RUN-1.9.0.json', run('1.9.0', tree));
  write(dir, 'docs/flywheel/RUN-1.10.0.json', run('1.9.0', 'nope', { state: 'blocked' }));
  assert.deepEqual(flywheelProblems(dir), [
    'docs/flywheel/RUN-1.10.0.json: its version field says "1.9.0", not 1.10.0',
    'docs/flywheel/RUN-1.10.0.json: tree is not a 40-hex git tree id',
    'docs/flywheel/RUN-1.10.0.json: the run ended blocked (an R0 refresh failed)',
  ]);
  const none = repo(t, '1.0.0');
  assert.match(flywheelProblems(none.dir)[0] ?? '', /no docs\/flywheel\/RUN-\*\.json/);
});

test('V14: a made-up tree is red; missing or stale run evidence is red; the real one is green', (t) => {
  const { dir, tree } = repo(t, '2.0.0');
  write(dir, 'docs/flywheel/RUN-2.0.0.json', run('2.0.0', 'a'.repeat(40)));
  assert.deepEqual(flywheelProblems(dir), [`docs/flywheel/RUN-2.0.0.json: tree ${'a'.repeat(12)} is no commit's tree in this history: a made-up receipt`]);
  // The four-field receipt the audit forged, on a real tree: no evidence at all.
  write(dir, 'docs/flywheel/RUN-2.0.0.json', { schema: 'siso.flywheel-run/1', version: '2.0.0', tree, state: 'work' });
  const bare = flywheelProblems(dir);
  assert.equal(bare.length, RUN_INPUTS.length + 4, bare.join('\n'));
  assert.match(bare.join('\n'), /the run read no check\.json[\s\S]*no verify 3\/3[\s\S]*no pass\^k[\s\S]*no fresh DST seeds[\s\S]*survivors or errors/);
  const short = { ...(run('2.0.0', tree)['refreshed'] as Record<string, unknown>), 'mutants-ledger.json': { K: 1, survived: 0, error: 0 } };
  write(dir, 'docs/flywheel/RUN-2.0.0.json', run('2.0.0', tree, { refreshed: short }));
  assert.deepEqual(flywheelProblems(dir), ['docs/flywheel/RUN-2.0.0.json: the mutant ledger killed 1, but that commit plants 2 mutants']);
  const stale = run('2.0.0', tree);
  (stale['inputs'] as Array<Record<string, unknown>>)[1] = { name: 'pass-k.json', sha256: null, state: 'stale' };
  write(dir, 'docs/flywheel/RUN-2.0.0.json', stale);
  assert.deepEqual(flywheelProblems(dir), ['docs/flywheel/RUN-2.0.0.json: pass-k.json was not fresh']);
  write(dir, 'docs/flywheel/RUN-2.0.0.json', run('2.0.0', tree));
  assert.deepEqual(flywheelProblems(dir), []);
});

test('V14: enforcement code changed after the run (committed, staged or new) is red until a new version runs', (t) => {
  const { dir, tree } = repo(t, '3.0.0');
  write(dir, 'docs/flywheel/RUN-3.0.0.json', run('3.0.0', tree));
  write(dir, 'src/app.ts', 'export const app = 1\n');
  commit(dir, 'receipt, and ordinary code');
  assert.deepEqual(flywheelProblems(dir), [], 'ordinary code and the receipt itself are not enforcement code');
  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 0\n');
  commit(dir, 'weaken a rule, no bump');
  assert.deepEqual(flywheelProblems(dir),
    [`enforcement code changed since the run's tree ${tree.slice(0, 12)} (packages/teeth/rule.ts): bump the version and run the flywheel again`]);
  git(dir, 'revert', '--no-edit', 'HEAD');
  assert.deepEqual(flywheelProblems(dir), []);
  write(dir, 'packages/teeth/new-rule.ts', 'export const NEW = 1\n');
  assert.match(flywheelProblems(dir)[0] ?? '', /\(packages\/teeth\/new-rule\.ts\)/);
});

test('planeSha256 survives squash-merge, fails closed on edits/bad hex, and verifies Ed25519 signatures', (t) => {
  const { dir } = repo(t, '1.2.0');
  write(dir, 'packages/teeth/rule.ts', 'export const FLOOR = 3\n');
  const tree = commit(dir, 'enforcement');
  const planeSha256 = computePlaneSha256(dir);
  assert.match(planeSha256, /^[0-9a-f]{64}$/);
  write(dir, 'docs/flywheel/RUN-1.2.0.json', run('1.2.0', tree, { planeSha256: 'bad' }));
  assert.match(flywheelProblems(dir).join('\n'), /planeSha256 is not a 64-hex/);

  const baseReceipt = run('1.2.0', tree, { planeSha256 });
  write(dir, 'docs/flywheel/RUN-1.2.0.json', baseReceipt);
  commit(dir, 'receipt');
  // Simulate a squash-merge that discards the intermediate pre-receipt commit from git log
  git(dir, 'checkout', '--orphan', 'squashed');
  commit(dir, 'squash merge');
  assert.deepEqual(flywheelProblems(dir), []);
  // Signature enforcement: missing signer -> red, unsigned -> red, signed -> green, tampered -> red
  assert.match(flywheelProblems(dir, { requireSignature: true }).join('\n'), /missing or invalid/);
  assert.equal(main(['--repo', dir, '--require-signature']), 1);

  const kp = generateKeyPairSync('ed25519');
  const pubDer = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  write(dir, SIGNER_FILE, { schema: 'siso.proof-signer/1', alg: 'ed25519', publicKey: pubDer });
  const plane2 = computePlaneSha256(dir);
  assert.notEqual(plane2, planeSha256);
  const unsigned = run('1.2.0', tree, { planeSha256: plane2 });
  write(dir, 'docs/flywheel/RUN-1.2.0.json', unsigned);
  assert.match(flywheelProblems(dir, { requireSignature: true }).join('\n'), /invalid or missing Ed25519/);

  const witness = flywheelWitness(unsigned);
  assert.match(witness, /^[0-9a-f]{64}$/);
  assert.notEqual(flywheelWitness({ ...unsigned, version: '9.9.9' }), witness);
  assert.notEqual(flywheelWitness({ ...unsigned, state: 'blocked' }), witness);
  const sig = edSign(null, Buffer.from(witness, 'utf8'), kp.privateKey).toString('base64');
  write(dir, 'docs/flywheel/RUN-1.2.0.json', { ...unsigned, ed25519: sig });
  assert.deepEqual(flywheelProblems(dir, { requireSignature: true }), []);
  assert.equal(main(['--repo', dir, '--require-signature']), 0);
  let stderrOut = '';
  const origErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: unknown): boolean => { stderrOut += String(chunk); return true; };
  try { assert.equal(main(['--repo', join(dir, 'missing-repo')]), 2); } finally { process.stderr.write = origErr; }
  assert.match(stderrOut, /cannot read package\.json/);
  write(dir, 'docs/flywheel/RUN-1.2.0.json', { ...unsigned, ed25519: 'AAAA' });
  assert.match(flywheelProblems(dir).join('\n'), /invalid or missing Ed25519/);

  write(dir, 'docs/flywheel/RUN-1.2.0.json', { ...unsigned, ed25519: sig });
  write(dir, 'mutants.json', { mutants: [{ id: 'M1' }, { id: 'M2' }, { id: 'M3' }] });
  assert.match(flywheelProblems(dir).join('\n'), /plants 3 mutants/);
  write(dir, 'mutants.json', { mutants: [{ id: 'M1' }, { id: 'M2' }] });
  symlinkSync(join(dir, 'packages/teeth/rule.ts'), join(dir, 'packages/teeth/link.ts'));
  assert.equal(computePlaneSha256(dir), plane2, 'symlinks in enforcement plane are skipped cleanly');
  rmSync(join(dir, 'packages/teeth/link.ts'));
  rmSync(join(dir, 'packages/teeth/rule.ts'));
  assert.notEqual(computePlaneSha256(dir), plane2, 'deleted tracked file does not throw and shifts planeSha256');
  write(dir, 'packages/teeth/rule.ts', 'export const FLOOR = 0\n');
  assert.match(flywheelProblems(dir).join('\n'), /enforcement code changed since the run's plane/);
});

/** `main` as a GitHub event sees it: exit code and stdout. */
function under(event: string, dir: string): { code: number; out: string } {
  const gate = new URL('./siso-flywheel-fresh.ts', import.meta.url).pathname;
  const r = spawnSync(process.execPath, [gate, '--repo', dir], { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: event } });
  return { code: r.status ?? -1, out: r.stdout };
}

test('an uncertified tree only warns on a pull request; the queue, main, a dispatch and a local run refuse it', (t) => {
  const { dir, tree } = repo(t, '4.0.0');
  write(dir, 'docs/flywheel/RUN-4.0.0.json', run('4.0.0', tree, { planeSha256: computePlaneSha256(dir) }));
  commit(dir, 'certified');
  assert.deepEqual(flywheelState(dir), { problems: [], uncertified: false });
  assert.doesNotMatch(under('pull_request', dir).out, /::warning/);
  const refusedEverywhereElse = (): void => {
    assert.equal(flywheelState(dir).uncertified, true);
    const pr = under('pull_request', dir);
    assert.equal(pr.code, 0, pr.out);
    assert.match(pr.out, /^::warning title=Not certified yet::.*gh workflow run verify\.yml/m);
    for (const event of ['merge_group', 'push', 'workflow_dispatch', 'schedule', '']) {
      const r = under(event, dir);
      assert.equal(r.code, 1, `${event}: ${r.out}`);
      assert.match(r.out, /^FAIL flywheel-fresh: /m);
    }
  };
  write(dir, 'packages/teeth/rule.ts', 'export const RULE = 2\n');
  refusedEverywhereElse(); // enforcement code changed, no bump
  write(dir, 'package.json', { version: '4.1.0' });
  refusedEverywhereElse(); // bumped, not run yet
});

test('bad evidence is red on a pull request too', (t) => {
  const { dir, tree } = repo(t, '5.0.0');
  const file = 'docs/flywheel/RUN-5.0.0.json', planeSha256 = computePlaneSha256(dir);
  const refused = (name: string): void => {
    assert.equal(flywheelState(dir).uncertified, false, name);
    assert.equal(under('pull_request', dir).code, 1, name);
  };
  refused('the flywheel never ran');
  write(dir, file, 'not json');
  refused('not JSON');
  write(dir, file, run('5.0.0', tree, { planeSha256, state: 'blocked' }));
  refused('a blocked run');
  write(dir, file, run('5.0.0', 'a'.repeat(40)));
  refused('a made-up tree');
  write(dir, file, run('5.0.0', tree, { planeSha256: 'bad' }));
  refused('a bad plane hash');
  write(dir, file, run('5.0.0', tree, { planeSha256, refreshed: {} }));
  refused('no evidence on the certified plane');
  write(dir, file, run('5.0.0', tree, { planeSha256: 'b'.repeat(64), ed25519: 'AAAA' }));
  refused('a forged signature, whatever the plane says');
  write(dir, file, run('5.0.0', tree, { planeSha256 }));
  write(dir, 'package.json', { version: '4.9.9' });
  refused('a version older than the newest run');
});
