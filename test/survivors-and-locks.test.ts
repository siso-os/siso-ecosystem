// Deliverable 3: teeth. The audit's five surviving faults (A1, A2, A6, A14, A18) die to behavioural probes planted in a
// scratch copy of the bedrock tree; strict-test-assert turns skips, todos, empty test files and zero-test runs red
// (the locks are test/locks.test.ts); and receipts minted by prove-anti-forge refuse
// the audit's 6-line re-hash forgery (offline), a full re-forgery (signature, live re-run), and hash-only receipts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { recordScore } from '../test-support/harden.ts';
import { isRecord, mapBounded, parseJson } from '../packages/contract/contract.api.ts';
import { ROOT } from '../test-support/harness.ts';
import { featureProven, parseFeatureMap, parseReceipt as parseV1Receipt } from '../packages/contract/contract.api.ts';
import { fastCloneSync } from '../packages/truth/index.ts';
import { campaign } from '../packages/teeth/bin/siso-survivors.ts';
import {
  RECEIPT_DIR, check, keygen, mint, parseFeatures, parseReceipt, signEd25519, treeOf, walk, witnessOf, type Feature,
} from '../packages/teeth/prove-anti-forge.ts';
import { emptyTestFiles, parseTap, verdict } from '../packages/teeth/strict-test-assert.ts';
import { MUTANTS } from '../packages/teeth/survivors.ts';
import { git, writeFiles } from '../test-support/harden.ts';

const BEDROCK = ROOT;
const TL = join(ROOT, 'packages', 'teeth');
const dirs: string[] = [];
const scratch = (tag: string): string => { const d = mkdtempSync(`/tmp/harden-${tag}-`); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function runNodeAsync(args: readonly string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const p = spawn(process.execPath, [...args], { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    p.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    p.on('close', (status) => { done({ status, stdout, stderr }); });
  });
}

const copyOfBedrock = (from = BEDROCK): string => {
  const dir = scratch('forgery');
  const skip = new Set(['node_modules', '.git', '.out', 'scratch', 'coverage', '.siso']);
  fastCloneSync(from, dir, { skip });
  // The pinned tools stay reachable, as in prove-anti-forge's own copies: every unsigned receipt re-runs live here, and
  // one whose verifier needs quint (dst.release-ledger) failed on a missing quint, racing the planted fault to report.
  if (existsSync(join(BEDROCK, 'node_modules'))) symlinkSync(join(BEDROCK, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
};

// A forgery needs a receipt that was really minted, not every planted mistake of its feature: the proof shares run those. In the
// copy each verifier names the tests that catch its first mistake and the fault the forger hides, so a mint runs those and not two files.
const VERIFIERS: Readonly<Record<string, readonly string[]>> = {
  'hooks.guards': ['node', '--test', '--test-name-pattern=every configured LIVE host|X1:', 'test/command-guard.test.ts'],
  'tools.oss-check': ['node', '--test', 'bin/siso-oss-check.test.ts'],
};
const oneMistakeEach = (dir: string, ids: readonly string[]): void => {
  const map = parseJson(readFileSync(join(dir, 'proof.features.json'), 'utf8'));
  assert.ok(isRecord(map) && Array.isArray(map['features']));
  for (const f of map['features'].filter(isRecord)) {
    if (!ids.includes(String(f['id'])) || !Array.isArray(f['planted'])) continue;
    f['planted'] = f['planted'].slice(0, 1);
    f['verifier'] = VERIFIERS[String(f['id'])];
  }
  writeFileSync(join(dir, 'proof.features.json'), JSON.stringify(map, null, 2));
};

describe('survivors-and-locks', { concurrency: true }, () => {
describe('the five survivors die', { concurrency: true }, () => {
  test('every probe holds on bedrock HEAD, and each planted fault is killed by its own probe (5 of 5)', async () => {
    const c = await campaign(BEDROCK, scratch('survivors'));
    assert.deepEqual(c.pristine.filter((p) => !p.ok).map((p) => `${p.id}: ${p.detail}`), []);
    assert.deepEqual(c.kills.map((k) => k.id), ['A1', 'A2', 'A6', 'A14', 'A18']);
    for (const k of c.kills) assert.ok(k.killed && k.by.includes(k.id), `${k.id} survived: ${k.detail}`);
    recordScore('survivors', { killed: c.kills.filter((k) => k.killed).length, total: MUTANTS.length, kills: c.kills.map((k) => ({ id: k.id, fault: k.fault, killedBy: k.by, detail: k.detail })) });
  });

  test('the CLI exits 0 on HEAD and prints one line per probe', async () => {
    // The campaign above starts the program for all five probes and holds its exit code against what they said.
    const [r, bad] = await Promise.all([
      runNodeAsync([join(TL, 'bin', 'siso-survivors.ts'), 'probe', '--bedrock', BEDROCK, '--work', scratch('survivors-cli'), '--only', 'A14']),
      runNodeAsync([join(TL, 'bin', 'siso-survivors.ts'), 'nope']),
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^HOLDS {2}A14: [^\n]+\n$/);
    assert.equal(bad.status, 2);
  });
});

describe('strict-test-assert: green only on a full, real pass', { concurrency: true }, () => {
  const files: Record<string, string> = {
    'pass.test.ts': "import { test } from 'node:test';\ntest('a', () => {});\ntest('b', () => {});\n",
    'skip.test.ts': "import { test } from 'node:test';\ntest.skip('needs postgres', () => {});\ntest('a', () => {});\n",
    'skipopt.test.ts': "import { test } from 'node:test';\ntest('needs bwrap', { skip: process.platform !== 'none' }, () => {});\n",
    'todo.test.ts': "import { test } from 'node:test';\ntest.todo('later');\n",
    'empty.test.ts': 'export const nothing = 1;\n',
    'fail.test.ts': "import { test } from 'node:test';\ntest('f', () => { throw new Error('red'); });\n",
    'liar.test.ts': "import { test } from 'node:test';\ntest('prints a fake summary', () => { process.stdout.write('# pass 99\\n# fail 0\\n# skipped 0\\n'); });\ntest.skip('real skip', () => {});\n",
  };
  const run = async (dir: string, args: readonly string[]): Promise<{ code: number | null; err: string }> => {
    const r = await runNodeAsync([join(TL, 'strict-test-assert.ts'), ...args], { cwd: dir });
    return { code: r.status, err: r.stderr };
  };

  test('pass is 0; skip, skip option, todo, empty file, failure, zero tests and a printed fake summary are 1', async () => {
    const dir = scratch('strict');
    writeFiles(dir, files);
    writeFileSync(join(dir, 'zero.json'), '{ "tests": 0, "pass": 0, "fail": 0 }\n');
    writeFileSync(join(dir, 'ok.json'), '{ "summary": { "tests": 3, "pass": 3, "fail": 0, "skipped": 0, "todo": 0, "cancelled": 0 } }\n');
    const cases: Array<[string, readonly string[], number]> = [
      ['pass', ['--', 'pass.test.ts'], 0],
      ['skip', ['--', 'skip.test.ts'], 1],
      ['skip option', ['--', 'skipopt.test.ts'], 1],
      ['todo', ['--', 'todo.test.ts'], 1],
      ['empty test file', ['--', 'empty.test.ts', 'pass.test.ts'], 1],
      ['failure', ['--', 'fail.test.ts'], 1],
      ['no test file matched', ['--', 'nomatch-*.test.ts'], 1],
      ['fake summary printed by a test', ['--', 'liar.test.ts'], 1],
      ['below --min-tests', ['--min-tests', '5', '--', 'pass.test.ts'], 1],
      ['reporter flag', ['--', '--test-reporter=spec', 'pass.test.ts'], 2],
      ['raw test filter', ['--', '--test-skip-pattern', 'b', 'pass.test.ts'], 2],
      ['raw test filter, = form', ['--', '--test-name-pattern=a', 'pass.test.ts'], 2],
    ];
    const [caseResults, zeroRes, okRes, left] = await Promise.all([
      mapBounded(cases, 8, async ([name, args, want]) => ({ name, want, r: await run(dir, args) })),
      run(dir, ['--from', 'zero.json']),
      run(dir, ['--from', 'ok.json']),
      run(dir, ['--leave-out', 'b', '--', 'pass.test.ts']),
    ]);
    const got: Record<string, number | null> = {};
    for (const { name, want, r } of caseResults) {
      got[name] = r.code;
      assert.equal(r.code, want, `${name}: ${r.err}`);
    }
    assert.equal(zeroRes.code, 1);
    assert.equal(okRes.code, 0);
    assert.equal(left.code, 0, left.err);
    assert.match(left.err, /GREEN \(1 tests, 1 pass, 0 fail, 0 skipped, 0 todo, 0 cancelled; left out by name: "b"\)/, 'a test left out is named in the verdict');
    recordScore('strict-test-assert', { cases: got, red: Object.values(got).filter((c) => c === 1).length, refused: Object.values(got).filter((c) => c === 2).length, leaveOutNamed: true });
  });

  test('the summary is the runner\'s last one, and an absent summary is red', () => {
    const tap = 'TAP version 13\n# pass 99\nok 1 - a\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
    assert.equal(parseTap(tap)?.pass, 1);
    assert.equal(verdict(null, 0).ok, false);
    assert.deepEqual(emptyTestFiles('ok 1 - test/empty.test.ts\nok 2 - adds\n'), ['test/empty.test.ts']);
  });
});

describe('prove-anti-forge: receipts a re-hash cannot refresh', () => {
  const FEATURES = { features: [{ id: 'math.add', paths: ['src/**'], verifier: ['node', '--test', 'src/add.test.ts'], planted: [{ id: 'add-minus', file: 'src/add.ts', from: 'a + b', to: 'a - b' }] }] };
  const repoFiles: Record<string, string> = {
    'package.json': '{ "name": "proof-fixture", "private": true, "type": "module" }\n',
    'proof.features.json': `${JSON.stringify(FEATURES, null, 2)}\n`,
    'src/add.ts': 'export const add = (a: number, b: number): number => a + b;\n',
    'src/add.test.ts': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from './add.ts';\ntest('adds', () => { assert.equal(add(2, 3), 5); });\ntest('adds negatives', () => { assert.equal(add(-2, -3), -5); });\ntest('zero is neutral', () => { assert.equal(add(7, 0), 7); });\n",
  };
  const KEY = 'ci-held-proof-key-for-tests-only';
  const opts = { tmp: '/tmp', tmpPrefix: 'harden-proof-copy-' };
  const feature = (): Feature => { const [f] = parseFeatures(FEATURES); assert.ok(f); return f; };
  const fresh = (): string => { const d = scratch('proof'); writeFiles(d, repoFiles); git(d, ['init', '-q', '-b', 'main']); return d; };
  const TWO = { features: [FEATURES.features[0], { ...FEATURES.features[0], id: 'math.add2' }] };
  /** A repo with a plain receipt for each feature, minted once (three verifier runs a feature) and copied for each case that starts there. */
  const plain = new Map<unknown, string>();
  const minted = (features: Readonly<Record<string, unknown>> = FEATURES): string => {
    let from = plain.get(features);
    if (from === undefined) {
      from = fresh();
      writeFileSync(join(from, 'proof.features.json'), JSON.stringify(features));
      for (const f of parseFeatures(features)) mint(from, f, opts);
      plain.set(features, from);
    }
    const d = scratch('proof');
    cpSync(from, d, { recursive: true });
    return d;
  };
  const receiptFile = (repo: string): string => join(repo, RECEIPT_DIR, 'math.add.json');
  const readReceipt = (repo: string): Record<string, unknown> => { const v = parseJson(readFileSync(receiptFile(repo), 'utf8')); assert.ok(isRecord(v)); return v; };
  /** The audit's forgery, adapted to v3 receipts: re-hash the covered files into every receipt. No verifier runs. */
  const rehashForgery = (repo: string): number => {
    const t0 = performance.now();
    for (const f of parseFeatures(FEATURES)) {
      const r = readReceipt(repo);
      r['tree'] = treeOf(repo, f.paths);
      writeFileSync(receiptFile(repo), JSON.stringify(r, null, 2));
    }
    return Math.round(performance.now() - t0);
  };
  const results: Record<string, string> = {};
  const verdictOf = (repo: string, extra: Parameters<typeof check>[2] = {}): string => {
    const v = check(repo, feature(), { ...opts, ...extra });
    return v.proven ? 'PROVEN' : v.why.join('; ');
  };

  test('mint: green twice, planted red killed, witness and kept outputs; check and the CLI say PROVEN', async () => {
    const repo = fresh();
    const r = mint(repo, feature(), opts);
    assert.equal(r.runs.length, 2);
    assert.ok(r.runs.every((x) => x.exit === 0 && x.summary?.tests === 3));
    assert.deepEqual(r.planted.map((p) => [p.id, p.killed]), [['add-minus', true]]);
    assert.equal(verdictOf(repo), 'PROVEN');
    assert.equal(verdictOf(repo, { verifyLive: true }), 'PROVEN');
    const cli = await runNodeAsync([join(TL, 'prove-anti-forge.ts'), 'check', '--repo', repo]);
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    assert.match(cli.stdout, /PROVEN +math\.add/);
  });

  test('proof snapshots exclude generated outputs and share input digests only for one read-only pass', () => {
    const repo = minted();
    writeFiles(repo, { '.out/add.ts': 'generated', 'coverage/add.ts': 'report', 'scratch/add.ts': 'temporary' });
    const files = walk(repo);
    assert.deepEqual(files.filter(f => f.endsWith('/add.ts')), ['src/add.ts']);
    const hashes = new Map<string, string>();
    assert.equal(check(repo, feature(), { ...opts, treeCache: { files, hashes } }).proven, true);
    assert.deepEqual([...hashes.keys()].toSorted(), [join(repo, 'src/add.test.ts'), join(repo, 'src/add.ts')]);
    writeFileSync(join(repo, 'src/add.ts'), 'export const add = () => 0;');
    assert.match(verdictOf(repo), /stale/, 'the next pass reads the edited inputs again');
  });

  test('SCAR-005: the 6-line re-hash forgery is red: v1 accepted it, v3 refuses it offline', async () => {
    const repo = minted();
    writeFileSync(join(repo, 'src', 'add.ts'), 'export const add = (a: number, b: number): number => a + b + 1;\n');
    results['stale'] = verdictOf(repo);
    assert.match(results['stale'], /stale/);
    const ms = rehashForgery(repo);
    results['rehash'] = verdictOf(repo);
    assert.match(results['rehash'], /witness does not recompute/);
    // v1's rule (bedrock's featureProven) on the same shape of receipt: a re-hashed inputs hash reads as proven.
    const now = treeOf(repo, ['src/**']).sha256;
    const v1Receipt = { schema: 'siso.feature-receipt/2', feature: 'math.add', verifier: 'node --test src/add.test.ts', runs: [{ exit: 0, harnessOk: true, tests: 3 }, { exit: 0, harnessOk: true, tests: 3 }], inputs: { files: 2, sha256: now }, planted: { mutants: ['add-minus'], killed: ['add-minus'] } };
    const map = parseFeatureMap({ version: 2, features: [{ id: 'math.add', module: 'math', kind: 'invariant', title: 'add adds', harm: 2, paths: ['src/**'], verifier: 'node --test src/add.test.ts', planted: ['add-minus'] }] });
    const v1r = parseV1Receipt(v1Receipt);
    const v1f = map.ok ? map.value.features[0] : undefined;
    assert.ok(v1f !== undefined && v1r.ok, map.ok ? (v1r.ok ? '' : v1r.error) : map.error);
    const v1: unknown = featureProven(v1f, v1r.value, now);
    assert.ok(isRecord(v1) && v1['proven'] === true, 'v1 accepts the re-hashed receipt');
    results['v1-on-rehash'] = 'PROVEN (forged)';
    const cli = await runNodeAsync([join(TL, 'prove-anti-forge.ts'), 'check', '--repo', repo]);
    assert.equal(cli.status, 1);
    recordScore('forgery', { blocked: true, rehashMs: ms, v1AcceptedRehash: true, v3: results['rehash'] });
  });

  test('a full re-forgery (witness and outputs recomputed) dies to the CI key and to --verify-live', () => {
    const repo = fresh();
    mint(repo, feature(), { ...opts, key: KEY });
    assert.equal(verdictOf(repo, { key: KEY }), 'PROVEN');
    writeFileSync(join(repo, 'src', 'add.ts'), 'export const add = (a: number, b: number): number => a + b + 1;\n');
    // The forger re-hashes the tree and recomputes the witness over the receipt exactly as stored; the kept outputs
    // still match their digests. Offline and unsigned, nothing can tell; the CI key and a live run can.
    const parsed = parseReceipt(readReceipt(repo));
    assert.ok(parsed);
    const forged = { ...parsed, tree: treeOf(repo, ['src/**']) };
    writeFileSync(receiptFile(repo), JSON.stringify({ ...forged, witness: witnessOf(forged), sig: parsed.sig }, null, 2));
    results['full-forgery-offline-unsigned'] = verdictOf(repo);
    assert.equal(results['full-forgery-offline-unsigned'], 'PROVEN', 'offline and unsigned, a full re-forgery is indistinguishable: that is why CI signs and re-runs');
    results['full-forgery-ci-key'] = verdictOf(repo, { key: KEY });
    assert.match(results['full-forgery-ci-key'], /signature does not verify/);
    results['full-forgery-live'] = verdictOf(repo, { verifyLive: true });
    assert.match(results['full-forgery-live'], /live run is not a clean pass/);
    results['unsigned-required'] = verdictOf(repo, { requireSignature: true });
    assert.match(results['unsigned-required'], /cannot be checked/);
  });

  test('check --verify-live signs what it re-proves: an unsigned receipt under the CI key is never red offline first', async () => {
    const repo = minted(TWO), both = parseFeatures(TWO);
    const args = [join(TL, 'prove-anti-forge.ts'), 'check', '--repo', repo, '--verify-live', '--require-signature'];
    const cli = await runNodeAsync(args, { env: { ...process.env, SISO_PROOF_KEY: KEY } });
    assert.equal(cli.status, 0, cli.stdout + cli.stderr);
    assert.match(cli.stdout, /2\/2 proven/);
    for (const f of both) assert.equal(check(repo, f, { ...opts, key: KEY, requireSignature: true }).proven, true, `${f.id} is signed now`);
    assert.match(check(repo, both[0] ?? feature(), { ...opts, key: 'another-key' }).why.join('; '), /signature does not verify/);
  });

  test('check --shard i/n re-proves only its share; the n shards together cover every feature once', async () => {
    const repo = minted(TWO);
    const cli = (...extra: string[]) => runNodeAsync([join(TL, 'prove-anti-forge.ts'), 'check', '--repo', repo, '--verify-live', ...extra],
      { env: process.env });
    const [one, second] = await Promise.all([cli('--shard', '1/2'), cli('--shard', '2/2')]);
    assert.equal(one.status, 0, one.stdout + one.stderr);
    assert.match(one.stdout, /PROVEN {3}math\.add:/);
    assert.doesNotMatch(one.stdout, /math\.add2/);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /PROVEN {3}math\.add2:/);
    for (const bad of [['--shard', '3/2'], ['--shard', 'x'], ['--shard', '1/2', '--only', 'math.add']]) {
      assert.equal((await cli(...bad)).status, 2, bad.join(' '));
    }
  });

  test('hash-only receipts, skips, surviving mutants and edited outputs are all red', () => {
    const repo = minted();
    const out = join(repo, RECEIPT_DIR, 'math.add', 'run-1.tap');
    writeFileSync(out, `${readFileSync(out, 'utf8')}# edited\n`);
    results['edited-output'] = verdictOf(repo);
    assert.match(results['edited-output'], /does not match its digest/);
    const v2 = { schema: 'siso.feature-receipt/2', feature: 'math.add', inputs: { files: 2, sha256: treeOf(repo, ['src/**']).sha256 } };
    writeFileSync(receiptFile(repo), JSON.stringify(v2));
    results['hash-only'] = verdictOf(repo);
    assert.match(results['hash-only'], /has no witness/);
    const skipRepo = fresh();
    writeFileSync(join(skipRepo, 'src', 'add.test.ts'), `${repoFiles['src/add.test.ts'] ?? ''}test.skip('needs a tool', () => {});\n`);
    mint(skipRepo, feature(), opts);
    results['skipped'] = verdictOf(skipRepo);
    assert.match(results['skipped'], /not a clean pass/);
    const liveRepo = fresh();
    writeFileSync(join(liveRepo, 'proof.features.json'), JSON.stringify({ features: [{ ...FEATURES.features[0], planted: [{ id: 'dead', file: 'src/add.ts', from: 'export const add', to: 'export const add' }] }] }));
    const [deadFeature] = parseFeatures(parseJson(readFileSync(join(liveRepo, 'proof.features.json'), 'utf8')));
    assert.ok(deadFeature);
    mint(liveRepo, deadFeature, opts);
    const dead = check(liveRepo, deadFeature, opts);
    assert.ok(!dead.proven && dead.why.some((w) => /survived/.test(w)));
    results['mutant-survives'] = dead.why.join('; ');
    recordScore('forgery-cases', results);
  });

  test('a planted mutant dies only to an assertion: one that stops the module loading (a syntax error) survives', () => {
    const repo = fresh();
    const planted = [{ id: 'add-syntax', file: 'src/add.ts', from: 'a + b;', to: 'a +;' }];
    writeFileSync(join(repo, 'proof.features.json'), JSON.stringify({ features: [{ ...FEATURES.features[0], planted }] }));
    const [f] = parseFeatures(parseJson(readFileSync(join(repo, 'proof.features.json'), 'utf8')));
    assert.ok(f);
    assert.deepEqual(mint(repo, f, opts).planted.map((p) => [p.id, p.killed]), [['add-syntax', false]]);
    const v = check(repo, f, opts);
    assert.ok(!v.proven && v.why.some((w) => /add-syntax survived/.test(w)), v.why.join('; '));
  });

  test('V01: an Ed25519-signed receipt is trusted offline; a recomputed witness keeps a dead signature; unsigned is re-run live', () => {
    const repo = fresh();
    const pair = keygen();
    const signingKey = createPrivateKey(pair.privatePem);
    mint(repo, feature(), { ...opts, signingKey });
    const local = { publicKey: pair.publicKey, liveUnsigned: true };
    assert.equal(verdictOf(repo, local), 'PROVEN');
    writeFileSync(join(repo, 'src', 'add.ts'), 'export const add = (a: number, b: number): number => a + b + 1;\n');
    const parsed = parseReceipt(readReceipt(repo));
    assert.ok(parsed && parsed.ed25519 !== null);
    const forged = { ...parsed, tree: treeOf(repo, ['src/**']) };
    const witness = witnessOf(forged);
    writeFileSync(receiptFile(repo), JSON.stringify({ ...forged, witness }, null, 2));
    assert.match(verdictOf(repo, local), /Ed25519 signature does not verify/);
    writeFileSync(receiptFile(repo), JSON.stringify({ ...forged, witness, ed25519: null }, null, 2));
    assert.equal(verdictOf(repo), 'PROVEN', 'plain offline check cannot tell: that is why local verify re-runs unsigned receipts');
    assert.match(verdictOf(repo, local), /unsigned, re-run live: live run is not a clean pass \(exit 1\)\n\s+not ok 1 - adds\n/, 'names the red test');
    const other = createPrivateKey(keygen().privatePem);
    writeFileSync(receiptFile(repo), JSON.stringify({ ...forged, witness, ed25519: signEd25519(witness, other) }, null, 2));
    assert.match(verdictOf(repo, local), /Ed25519 signature does not verify/, "a forger's own key is not the committed signer");
  });

  test('N03: a live re-run must run the very tests the receipt recorded, not just as many of them', () => {
    const narrow = { features: [{ ...FEATURES.features[0], paths: ['src/add.ts'] }] };
    const repo = fresh();
    writeFileSync(join(repo, 'proof.features.json'), JSON.stringify(narrow));
    const [f] = parseFeatures(narrow);
    assert.ok(f);
    mint(repo, f, opts);
    // Direct verifier files participate in the hash even when the declared globs miss them.
    writeFileSync(join(repo, 'src', 'add.test.ts'), (repoFiles['src/add.test.ts'] ?? '').replace("'zero is neutral'", "'renamed, so another test ran'"));
    assert.match(check(repo, f, opts).why.join('; '), /stale/);
    // Recompute both offline hashes and leave the original test outputs intact. A live replay still rejects the rename.
    const parsed = parseReceipt(readReceipt(repo));
    assert.ok(parsed);
    const changed = { ...parsed, tree: treeOf(repo, f.paths) };
    writeFileSync(receiptFile(repo), JSON.stringify({ ...changed, witness: witnessOf(changed) }));
    assert.equal(check(repo, f, opts).proven, true);
    assert.match(check(repo, f, { ...opts, verifyLive: true }).why.join('; '), /test witness differs/);
    assert.match(check(repo, f, { ...opts, liveUnsigned: true }).why.join('; '), /unsigned, re-run live: live run's test witness differs/);
  });
});

// Re-audit #2's headline exploit, end to end on a copy of bedrock itself (P01): four faults (Q2 the liveness property
// made a tautology, Q5 the CI model check cut to depth 1, X1 the LIVE ssh alias case-fold dropped, X2 the OSS email
// allow-list widened to any local part starting with "no"), then the 6-line re-hash of every stale receipt. On v1.1.1
// `siso-check --no-cache` then printed PASS; now the prove step is red (the witness does not recompute) and so are the
// locks (the property pin and the depth floor), and X1 and X2 each fail a behavioural test of their own.
describe('the headline forgery is red on bedrock itself', { concurrency: true }, () => {
  const FAULTS: ReadonlyArray<readonly [string, RegExp, string]> = [
    ['packages/formal/live-promotion.qnt', /temporal releaseEnds = .*$/m, 'temporal releaseEnds = always(true)'],
    ['.github/workflows/verify.yml', / --inductive=indInv,indInit packages\/formal\/live-promotion\.qnt/, ' --max-steps=1 packages/formal/live-promotion.qnt'],
    ['.agents/hooks/command-guard.ts', /\.filter\(\(n\) => n !== '' && !\/\[\*\?!\]\/\.test\(n\)\)\.map\(\(n\) => n\.toLowerCase\(\)\)/, ".filter((n) => n !== '' && !/[*?!]/.test(n))"],
    ['bin/siso-oss-check.ts', /l === 'noreply' \|\| l === 'no-reply'/, "l.startsWith('no')"],
  ];
  const targetIds = ['hooks.guards', 'tools.oss-check'];
  /** Both receipts, really minted once, each by a process of its own; every test below forges its own clone. Minting in this
   *  process, once a test, held all sixteen tests behind 17 verifier runs in a row. Only a test that asks starts it: begun with the
   *  file, it outlived the one test a mutant runs by name, and its folder's removal turned that green run red. */
  const mintBoth = async (): Promise<string> => {
    const dir = copyOfBedrock();
    oneMistakeEach(dir, targetIds);
    const runs = await mapBounded(targetIds, 2, (id) => runNodeAsync(
      [join(dir, 'packages', 'teeth', 'prove-anti-forge.ts'), 'mint', '--repo', dir, '--receipts', 'docs/proof', '--only', id, '--jobs', '4']));
    for (const r of runs) assert.equal(r.status, 0, r.stdout + r.stderr);
    return dir;
  };
  let minted: Promise<string> | undefined;
  const mintedCopy = async (): Promise<string> => copyOfBedrock(await (minted ??= mintBoth()));

  test('Q2 + Q5 + X1 + X2, then the 6-line re-hash: prove-anti-forge and locks exit 1', async () => {
    const dir = await mintedCopy();
    const features = parseFeatures(parseJson(readFileSync(join(dir, 'proof.features.json'), 'utf8')));
    for (const [file, from, to] of FAULTS) {
      const text = readFileSync(join(dir, file), 'utf8');
      const next = text.replace(from, to);
      assert.notEqual(next, text, `${file}: the fault did not apply`);
      writeFileSync(join(dir, file), next);
    }
    // The forger's script: every receipt whose covered files changed gets the new tree hash. No verifier runs.
    const forged: string[] = [];
    for (const id of targetIds) {
      const f = features.find((x) => x.id === id);
      assert.ok(f);
      const file = join(dir, 'docs', 'proof', `${f.id}.json`);
      const r = parseJson(readFileSync(file, 'utf8'));
      assert.ok(isRecord(r), `${f.id}: minted witness receipt`);
      const now = treeOf(dir, f.paths);
      if (isRecord(r['tree']) && r['tree']['sha256'] !== now.sha256) { r['tree'] = now; writeFileSync(file, JSON.stringify(r, null, 2)); forged.push(f.id); }
    }
    assert.deepEqual(forged.toSorted(), targetIds);
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env['NODE_TEST_CONTEXT']; // inherited, it makes the nested runner report to this one and exit 0 on a failure
    const [proveHooks, proveOss, locks, cg, oss] = await Promise.all([
      runNodeAsync([join(dir, 'packages', 'teeth', 'prove-anti-forge.ts'), 'check', '--repo', dir, '--receipts', 'docs/proof', '--only', 'hooks.guards']),
      runNodeAsync([join(dir, 'packages', 'teeth', 'prove-anti-forge.ts'), 'check', '--repo', dir, '--receipts', 'docs/proof', '--only', 'tools.oss-check']),
      runNodeAsync([join(dir, 'bin', 'siso-check.ts'), '--no-cache', '--only', 'locks', '--repo', dir]),
      runNodeAsync(['--test', 'test/command-guard.test.ts'], { cwd: dir, env }),
      runNodeAsync(['--test', 'bin/siso-oss-check.test.ts'], { cwd: dir, env }),
    ]);
    assert.equal(proveHooks.status, 1, proveHooks.stdout + proveHooks.stderr);
    assert.match(proveHooks.stdout, /UNPROVEN hooks\.guards: [^\n]*witness does not recompute/);
    assert.equal(proveOss.status, 1, proveOss.stdout + proveOss.stderr);
    assert.match(proveOss.stdout, /UNPROVEN tools\.oss-check: [^\n]*witness does not recompute/);
    assert.equal(locks.status, 1, locks.stdout + locks.stderr);
    assert.match(locks.stdout, /formal\/property-changed/);
    assert.match(locks.stdout, /workflow\/model-check-depth/);
    assert.notEqual(cg.status, 0, 'test/command-guard.test.ts must fail on the faulted copy');
    assert.notEqual(oss.status, 0, 'bin/siso-oss-check.test.ts must fail on the faulted copy');
    recordScore('headline-forgery', { faults: FAULTS.length, forgedReceipts: forged, proveExit: proveHooks.status, locksExit: locks.status });
  });

  // Re-audit #3's V01: X1 alone, then Fable's 8 lines that recompute the tree AND the witness of every stale receipt.
  // Offline that receipt is self-consistent; the committed Ed25519 signer refuses the old signature, and a stripped
  // signature makes local check --live-unsigned re-run the verifier live, which fails on X1.
  test('V01: X1 plus a recomputed tree and witness: prove-anti-forge exits 1, signature kept or stripped', async () => {
    const [file, from, to] = FAULTS[2] ?? ['', /$^/, ''];
    const runVariant = async (strip: boolean): Promise<void> => {
      const dir = await mintedCopy();
      const features = parseFeatures(parseJson(readFileSync(join(dir, 'proof.features.json'), 'utf8')));
      const f = features.find((x) => x.id === 'hooks.guards');
      assert.ok(f, 'hooks.guards in proof.features.json');
      const text = readFileSync(join(dir, file), 'utf8');
      assert.notEqual(text.replace(from, to), text, 'X1 did not apply');
      writeFileSync(join(dir, file), text.replace(from, to));
      const receiptPath = join(dir, 'docs', 'proof', `${f.id}.json`);
      const r = parseReceipt(parseJson(readFileSync(receiptPath, 'utf8')));
      assert.ok(r, 'minted hooks.guards receipt');
      const next = { ...r, tree: treeOf(dir, f.paths) };
      writeFileSync(receiptPath, JSON.stringify({ ...next, witness: witnessOf(next), ed25519: strip ? null : { kid: 'test-kid', alg: 'Ed25519', sig: 'AAAA' } }, null, 2));
      const prove = await runNodeAsync([
        join(dir, 'packages', 'teeth', 'prove-anti-forge.ts'), 'check', '--repo', dir, '--receipts', 'docs/proof', '--only', 'hooks.guards', '--live-unsigned',
      ]);
      assert.equal(prove.status, 1, prove.stdout + prove.stderr);
      assert.match(prove.stdout, strip ? /UNPROVEN hooks\.guards: [^\n]*unsigned, re-run live/ : /UNPROVEN hooks\.guards: [^\n]*(Ed25519|re-run live|signer)/);
      recordScore(`v01-forgery-${strip ? 'stripped' : 'kept'}`, { forged: ['hooks.guards'], proveExit: prove.status });
    };
    await Promise.all([runVariant(false), runVariant(true)]);
  });
});
});
