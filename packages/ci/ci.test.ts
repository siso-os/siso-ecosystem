// Direct tests for packages/ci (proof-store volatility/status, unified ciMain CLI, and kit ci dispatch).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CI_VERBS, ciMain } from './cli.ts';
import { assessCacheability, proofStoreStatus, signProofEnvelope, VOLATILITY_CLASSES } from './proof-store.ts';
import { CI_TELEMETRY_SCHEMA, formatCiTelemetry } from './index.ts';
import { barrelsMain } from './wildcard-barrel.ts';
import { main as kitMain } from '../kit/kit.ts';

const SHA_CO = '11bd71901bbe5b1630ceea73d27597364c9af683';
const CLEAN_WF = `name: ok
on: push
env:
  NODE_COMPILE_CACHE: /tmp/cc
jobs:
  check:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@${SHA_CO}
      - run: npm test
`;

test('assessCacheability names volatility classes (S12-005) and proofStoreStatus reports exact F05 posture', async (t) => {
  assert.equal(VOLATILITY_CLASSES.includes('git-history'), true);
  assert.deepEqual(assessCacheability([]), { cacheable: true, blockedBy: [] });
  assert.deepEqual(assessCacheability(['network']), { cacheable: false, blockedBy: ['network'] });
  assert.deepEqual(assessCacheability(['network'], true), { cacheable: true, blockedBy: [] });
  assert.deepEqual(assessCacheability(['network', 'sudo'], true), { cacheable: false, blockedBy: ['sudo'] });

  const dir = mkdtempSync(join(tmpdir(), 'ci-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pubFile = join(dir, 'ci-signer.json');
  const outLines: string[] = [];
  const privFile = join(dir, 'ci-signing-key.pem');

  // Generate real keypair via CLI and test disabled -> read-only -> trunk-read-write transitions.
  const code = await ciMain(['proof', 'keygen', '--kid', 'k-test', '--out', dir], { stdout: (s) => outLines.push(s) });
  assert.equal(code, 0);
  assert.ok(existsSync(pubFile) && existsSync(privFile));
  assert.match(outLines.join(''), /kid=k-test/);

  const remoteEnv = { SISO_R2_ENDPOINT: 'https://r2.example.invalid', SISO_R2_BUCKET: 'b', SISO_R2_ACCESS_KEY_ID: 'a', SISO_R2_SECRET_ACCESS_KEY: 's' };
  assert.equal(proofStoreStatus({}).mode, 'disabled');
  assert.equal(proofStoreStatus({ ...remoteEnv }).mode, 'disabled');
  const prEnv = { ...remoteEnv, SISO_CI_SIGNER_PUB_FILE: pubFile, GITHUB_EVENT_NAME: 'pull_request', SISO_CI_SIGNING_KEY_FILE: privFile };
  assert.deepEqual(
    proofStoreStatus(prEnv),
    { mode: 'read-only', hasRemote: true, hasPublicKey: true, canPublish: false, publishReason: 'pr-event-readonly' },
  );
  const trunkEnv = {
    GITHUB_ACTIONS: 'true',
    ...remoteEnv, SISO_CI_SIGNER_PUB_FILE: pubFile, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', SISO_CI_SIGNING_KEY_FILE: privFile,
  };
  assert.deepEqual(
    proofStoreStatus(trunkEnv),
    { mode: 'trunk-read-write', hasRemote: true, hasPublicKey: true, canPublish: true, publishReason: 'trunk-signed' },
  );
  assert.equal(proofStoreStatus({ ...trunkEnv, GITHUB_REF: '' }).mode, 'read-only');
  assert.equal(proofStoreStatus({ ...trunkEnv, GITHUB_EVENT_NAME: 'workflow_run' }).canPublish, false);
});

test('ciMain handles help, physics, status, proof keygen/status/verify, train usage, unknown verbs, and kit ci route', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(root, '.github', 'workflows', 'clean.yml'), CLEAN_WF);

  assert.ok(CI_VERBS.includes('physics') && CI_VERBS.includes('proof'));
  const tel = { schema: CI_TELEMETRY_SCHEMA, ok: true, wallMs: 12, passed: 1, failed: 0, cached: 1, ran: 0, tokens: 10 } as const;
  assert.match(formatCiTelemetry(tel), /^CI_TELEMETRY \{/);

  const capture = async (argv: readonly string[], env: NodeJS.ProcessEnv = {}) => {
    let out = '', err = '';
    const code = await ciMain(argv, { repo: root, env, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
    return { code, out, err };
  };

  const helpRes = await capture(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.out, /^usage: siso ci <physics\|/);
  assert.equal((await capture([])).code, 2);
  const bad = await capture(['bogus']);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /unknown verb "bogus"/);

  const physOk = await capture(['physics', root]);
  assert.equal(physOk.code, 0);
  assert.match(physOk.out, /CI PHYSICS PASS/);

  const statusOk = await capture(['status', root]);
  assert.equal(statusOk.code, 0);
  assert.equal(JSON.parse(statusOk.out).physicsFindings, 0);

  // Plant floating action violation -> physics & status turn red (exit 1).
  writeFileSync(join(root, '.github', 'workflows', 'bad.yml'), CLEAN_WF.replace(`@${SHA_CO}`, '@v4'));
  const physBad = await capture(['physics']);
  assert.equal(physBad.code, 1);
  assert.match(physBad.out, /ci-physics\/floating-action-ref/);
  assert.equal((await capture(['status'])).code, 1);

  // Proof subcommands: status, keygen stdout, keygen --out, verify pass + verify fail + bad usage.
  const ps = await capture(['proof', 'status']);
  assert.equal(ps.code, 0);
  assert.equal(JSON.parse(ps.out).mode, 'disabled');

  const kgStdout = await capture(['proof', 'keygen']);
  assert.equal(kgStdout.code, 0);
  assert.equal(JSON.parse(kgStdout.out).kid, 'ci-1');

  const keyDir = join(root, 'keys');
  assert.equal((await capture(['proof', 'keygen', '--kid', 'k9', '--out', keyDir])).code, 0);
  const keyHex = 'c'.repeat(64);
  const priv = createPrivateKey(readFileSync(join(keyDir, 'ci-signing-key.pem'), 'utf8'));
  const envFile = join(root, 'env.json');
  writeFileSync(envFile, JSON.stringify(signProofEnvelope({ key: keyHex, salt: 's', verdict: 'pass', trunkSha: 't1', runId: '1', kid: 'k9' }, priv)));

  const verOk = await capture(['proof', 'verify', envFile, '--key', keyHex, '--signer', join(keyDir, 'ci-signer.json')]);
  assert.equal(verOk.code, 0);
  assert.equal(JSON.parse(verOk.out).trunkSha, 't1');

  const verWrong = await capture(['proof', 'verify', envFile, '--key', 'd'.repeat(64), '--signer', join(keyDir, 'ci-signer.json')]);
  assert.equal(verWrong.code, 1);
  assert.equal(JSON.parse(verWrong.out).reason, 'key-mismatch');

  const verUsage = await capture(['proof', 'verify']);
  assert.equal(verUsage.code, 2);
  assert.match(verUsage.err, /usage: siso ci proof verify/);
  assert.equal((await capture(['proof', 'verify', join(root, 'missing.json'), '--key', keyHex, '--signer', join(keyDir, 'ci-signer.json')])).code, 2);
  const proofUnk = await capture(['proof', 'unknown']);
  assert.equal(proofUnk.code, 2);
  assert.match(proofUnk.err, /usage: siso ci proof </);
  const trainUsage = await capture(['train']);
  assert.equal(trainUsage.code, 2);
  assert.match(trainUsage.err, /usage: siso ci train/);

  // runKitBin via default kitRoot (--help exits 0) and custom kitRoot (missing script -> exit 2, stub script -> exit 0/1).
  assert.equal(await ciMain(['check', '--help']), 0);
  assert.equal(await ciMain(['check'], { repo: root, kitRoot: root }), 2);
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'bin', 'siso-check.ts'), 'process.exit(process.env.FAKE_FAIL === "1" ? 1 : 0);\n');
  assert.equal(await ciMain(['check'], { repo: root, kitRoot: root, env: { ...process.env } }), 0);
  assert.equal(await ciMain(['check'], { repo: root, kitRoot: root, env: { ...process.env, FAKE_FAIL: '1' } }), 1);

  // train against a real disposable git repo rejects an invalid leaf worktree cleanly with exit 1 + JSON receipt.
  const gitRepo = join(root, 'repo');
  mkdirSync(gitRepo, { recursive: true });
  const git = (args: string[]) => execFileSync('git', ['-C', gitRepo, ...args], { stdio: 'ignore' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'ci@example.invalid']);
  git(['config', 'user.name', 'ci']);
  writeFileSync(join(gitRepo, 'README.md'), 'init\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  await assert.rejects(
    () => ciMain(['train', '--base', 'main', join(root, 'not-a-leaf')], { repo: gitRepo, kitRoot: root }),
    /MISSING_LEAF_SCOPE/,
  );

  // Kit route `siso-kit ci --help` delegates cleanly with exit 0.
  assert.equal(await kitMain(['ci', '--help']), 0);
});

test('ci exposes replay, rule hygiene, bench and the matrix scanner through their existing engines', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'ci-verbs-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const capture = async (...args: string[]) => {
    let out = '', err = '';
    const code = await ciMain(args, { repo, kitRoot: repo, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
    return { code, out, err };
  };
  assert.match((await capture('--help')).out, /pr-bench\|matrix\|bench\|hygiene/);
  assert.match((await capture('pr-bench', '-h')).out, /--replay/);
  assert.match((await capture('hygiene', '-h')).out, /--ledger/);
  assert.equal((await capture('hygiene')).code, 2);
  writeFileSync(join(repo, 'rules.json'), JSON.stringify({ rules: [{ id: 'quiet' }] }));
  writeFileSync(join(repo, 'events.jsonl'), JSON.stringify({ ruleId: 'active', kind: 'fire', tsMs: Date.now() }));
  const h = await capture('hygiene', '--ledger', 'events.jsonl');
  assert.equal(h.code, 0, h.err);
  assert.match(h.out, /"schema":"siso.rule-hygiene\/1"/);
  assert.match(h.out, /"totalRules":2,"healthy":1/);
  assert.match(h.out, /"reapIdle":\[\{"ruleId":"quiet"/);
  writeFileSync(join(repo, 'rules.json'), '{}');
  assert.match((await capture('hygiene', '--ledger', 'events.jsonl')).err, /invalid rules/);
  writeFileSync(join(repo, 'rules.json'), '{"rules":[{}]}');
  assert.match((await capture('hygiene', '--ledger', 'events.jsonl')).err, /missing rule/);
  assert.equal((await capture('bench')).code, 2);
  mkdirSync(join(repo, 'bin'));
  writeFileSync(join(repo, 'bin/siso-bench.ts'), 'process.exitCode = process.argv[2] === "--check" ? 0 : 1;');
  assert.equal((await capture('bench', '--check')).code, 0);
  assert.equal((await capture('matrix', '--mode', 'scan', '--out-dir', repo)).code, 0);
  assert.ok(existsSync(join(repo, 'BENCH-AUTO-MANIFEST.json')));
  assert.deepEqual(await capture('matrix', '--mode', 'bad'), { code: 2, out: '', err: 'matrix: unknown mode\n' });
});

test(
  'barrelsMain caches Git blobs (0o600), isolates .ts/.tsx, bypasses dirty/assume-unchanged/untracked, obeys env switches, and recovers from tampered packs',
  (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-barrels-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const cacheDir = join(root, 'cache');
  const fakeHome = join(root, 'home');
  mkdirSync(repo, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    },
  }).trim();

  const jsxTrap = 'export const view = <div>\nexport * from "./dep.ts";\n</div>;\n';
  git('init', '-q', '-b', 'main');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'dep.ts'), 'export const dep = 1;\n');
  writeFileSync(join(repo, 'clean.ts'), 'export { dep } from "./dep.ts";\n');
  writeFileSync(join(repo, 'wild.ts'), 'export * from "./dep.ts";\n');
  // Identical bytes committed under both .tsx and .ts in both sort orders.
  writeFileSync(join(repo, '0-jsx.tsx'), jsxTrap);
  writeFileSync(join(repo, '1-ts.ts'), jsxTrap);
  writeFileSync(join(repo, '2-ts.ts'), jsxTrap);
  writeFileSync(join(repo, '3-jsx.tsx'), jsxTrap);
  git('add', '.');
  git('commit', '-q', '-m', 'init');

  const envKeys = [
    'SISO_WILDCARD_BARREL_CACHE',
    'SISO_WILDCARD_BARREL_CACHE_DIR',
    'SISO_WILDCARD_BARREL_CACHE_READ_ONLY',
    'SISO_TEST_OBS_DIR',
    'SISO_TEST_CAS_DIR',
    'SISO_TEST_CAS_READ_ONLY',
    'HOME',
  ] as const;
  const saved = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const runBarrels = (overrides: Readonly<Record<string, string | undefined>>) => {
    for (const k of envKeys) delete process.env[k];
    process.env['HOME'] = fakeHome;
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    let out = '', err = '';
    const code = barrelsMain(['--repo', repo, '--full'], repo, (s) => { out += s; }, (s) => { err += s; });
    return { code, out, err };
  };

  // Uncached baseline: catches wild.ts and both .ts files, but NOT the .tsx files with identical bytes.
  const uncached = runBarrels({ SISO_WILDCARD_BARREL_CACHE: '0', SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir });
  assert.equal(uncached.code, 1);
  assert.match(uncached.err, /1-ts\.ts/);
  assert.match(uncached.err, /2-ts\.ts/);
  assert.match(uncached.err, /wild\.ts/);
  assert.doesNotMatch(uncached.err, /0-jsx\.tsx/);
  assert.doesNotMatch(uncached.err, /3-jsx\.tsx/);
  assert.equal(existsSync(cacheDir), false);

  // Env switches: OBS dir and read-only flags prevent writing any pack.
  assert.deepEqual(runBarrels({ SISO_TEST_OBS_DIR: join(root, 'obs'), SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir }), uncached);
  assert.equal(existsSync(cacheDir), false);
  assert.deepEqual(runBarrels({ SISO_WILDCARD_BARREL_CACHE_READ_ONLY: '1', SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir }), uncached);
  assert.equal(existsSync(cacheDir), false);
  assert.deepEqual(runBarrels({ SISO_TEST_CAS_READ_ONLY: '1', SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir }), uncached);
  assert.equal(existsSync(cacheDir), false);

  // Cold cached run writes a 0o600 v1-*.pack with exact output parity.
  const cold = runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir });
  assert.deepEqual(cold, uncached);
  const packs = readdirSync(cacheDir).filter((f) => /^v1-[0-9a-f]{16}\.pack$/.test(f));
  assert.equal(packs.length, 1);
  const packPath = join(cacheDir, packs[0] ?? '');
  assert.equal(statSync(packPath).mode & 0o777, 0o600);

  // Warm cached run matches byte-for-byte and skips loading TypeScript in a fresh process.
  const warm = runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir });
  assert.deepEqual(warm, uncached);
  const probe = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    [
      'import { createRequire } from "node:module";',
      'import { barrelsMain } from "./packages/ci/wildcard-barrel.ts";',
      'const req = createRequire(import.meta.url);',
      'let err = "";',
      'const code = barrelsMain(["--repo", process.argv[1], "--full"], process.argv[1], () => {}, (s) => { err += s; });',
      'const tsLoaded = Object.keys(req.cache).some((k) => k.includes("/typescript/"));',
      'console.log(JSON.stringify({ code, err, tsLoaded }));',
    ].join('\n'),
    repo,
  ], {
    encoding: 'utf8',
    env: { ...process.env, SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir, HOME: fakeHome },
  });
  const parsedProbe = JSON.parse(probe.trim()) as { code: number; err: string; tsLoaded: boolean };
  assert.equal(parsedProbe.code, uncached.code);
  assert.equal(parsedProbe.err, uncached.err);
  assert.equal(parsedProbe.tsLoaded, false);

  // SISO_TEST_CAS_DIR derives sibling wildcard-barrels dir; "off" falls back to HOME/.cache/siso-ci/wildcard-barrels.
  const casSibling = join(root, 'cas-parent', 'cas');
  assert.deepEqual(runBarrels({ SISO_TEST_CAS_DIR: casSibling }), uncached);
  assert.equal(readdirSync(join(root, 'cas-parent', 'wildcard-barrels')).length, 1);
  assert.deepEqual(runBarrels({ SISO_TEST_CAS_DIR: 'off' }), uncached);
  assert.equal(readdirSync(join(fakeHome, '.cache', 'siso-ci', 'wildcard-barrels')).length, 1);

  // Dirty tracked file bypasses cache without poisoning the clean blob entry.
  const cleanOrig = readFileSync(join(repo, 'clean.ts'), 'utf8');
  writeFileSync(join(repo, 'clean.ts'), 'export * from "./dirty.ts";\n');
  const dirtyRes = runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir });
  assert.equal(dirtyRes.code, 1);
  assert.match(dirtyRes.err, /clean\.ts.*dirty\.ts/);
  writeFileSync(join(repo, 'clean.ts'), cleanOrig);
  assert.deepEqual(runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir }), uncached);

  // Untracked file is ignored and never pollutes cache.
  writeFileSync(join(repo, 'untracked.ts'), 'export * from "./u.ts";\n');
  assert.deepEqual(runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir }), uncached);
  rmSync(join(repo, 'untracked.ts'));

  // assume-unchanged (tag h) bypasses cache without poisoning.
  git('update-index', '--assume-unchanged', 'clean.ts');
  writeFileSync(join(repo, 'clean.ts'), 'export * from "./assumed.ts";\n');
  const assumedRes = runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir });
  assert.equal(assumedRes.code, 1);
  assert.match(assumedRes.err, /clean\.ts.*assumed\.ts/);
  git('update-index', '--no-assume-unchanged', 'clean.ts');
  writeFileSync(join(repo, 'clean.ts'), cleanOrig);
  assert.deepEqual(runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir }), uncached);

  // Corrupt JSON pack fails closed and is atomically replaced with a valid 0o600 pack.
  writeFileSync(packPath, '{corrupt');
  assert.deepEqual(runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir }), uncached);
  assert.equal(statSync(packPath).mode & 0o777, 0o600);
  const validPack = JSON.parse(readFileSync(packPath, 'utf8')) as {
    schema: string;
    rulesDigest: string;
    bodySha256: string;
    entries: Record<string, unknown>;
  };

  // Tampered entry claiming [] with stale checksum fails closed and self-heals.
  const wildKey = `${git('hash-object', 'wild.ts')}:T`;
  writeFileSync(packPath, JSON.stringify({
    ...validPack,
    entries: { ...validPack.entries, [wildKey]: [] },
  }));
  assert.deepEqual(runBarrels({ SISO_WILDCARD_BARREL_CACHE_DIR: cacheDir }), uncached);
  const healed = JSON.parse(readFileSync(packPath, 'utf8')) as { entries: Record<string, unknown> };
  assert.deepEqual(healed.entries[wildKey], [['./dep.ts', false, 1]]);
});
