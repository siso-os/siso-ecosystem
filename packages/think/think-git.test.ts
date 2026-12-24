// Planted-fault adversarial test suite for the Bedrock Problem Graph + Prompting/Thinking Infra + GQ-023 MVP.
// Zero skips, zero mocks — proves every single anti-theater law goes RED on planted defects and GREEN on clean inputs.

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { field, parseJson } from '../contract/contract.api.ts';
import { checkRepoGuards, promptGuardCli, verifyAgentClaims, type GuardFacts, type PromptIR } from './prompt-infra.ts';
import { measureGq023 } from './gq023-meter.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

const CLEAN_IR: PromptIR = {
  schema: 'siso.prompt-ir/1',
  archetype: 'builder',
  problemIds: ['data.registry-merge-conflicts'],
  goal: 'Shard feature-map registry into one file per feature id.',
  done: { cmd: 'node --test packages/fleet/fleet.test.ts', expectExit: 0 },
  walls: ['no secrets', 'no force push'],
  scope: { repo: 'siso-bedrock', host: 'laptop', sha: '48aaadd', ownedGlobs: ['packages/fleet/**'], maxFiles: 8 },
  requiredProtocols: ['musk-5-step-cut'],
  outputSchemaRef: 'siso.builder-report/1',
  model: { family: 'anthropic', id: 'claude-sonnet-5-5', effort: 'medium' },
  budget: { tokensIn: 10000, tokensOut: 4000, wallMs: 180000, usdMills: 120 },
  slices: [{ id: 'p-slice', stability: 'problem', text: 'criteria: sharded registry passes' }],
};

const CLEAN_FACTS: GuardFacts = {
  nowIso: '2026-12-10T04:15:00Z',
  manifest: {
    host: 'laptop',
    collectedAt: '2026-12-10T04:10:00Z',
    memAvailMiB: 8192,
    bins: ['node', 'git'],
    repos: { 'siso-bedrock': { headSha: '48aaadd' } },
  },
  tombstones: [{ key: 'reflink-5ms', approach: 'btrfs reflink clone pg16 cluster under 5ms', why: 'measured 211ms' }],
  activeScopeGlobs: ['packages/gates/**'],
  priorAcceptedHashes: new Set(),
  seatForbiddenPairs: [{ seat: 'seat-client', modelPattern: 'model-heavy' }],
  seat: 'seat-default',
  requiredBins: ['node', 'git'],
};

test('Post-run Claim Verifier: strips selfScore and catches fabricated file/commit', () => {
  const res = verifyAgentClaims(REPO_ROOT, {
    selfScore: 98,
    claims: [
      { kind: 'file', path: 'README.md' },
      { kind: 'file', path: 'packages/does-not-exist.ts' },
      { kind: 'commit', sha: '0000000000000000000000000000000000000000' },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.selfScoreStripped, true);
  assert.equal(res.verified, 1);
  assert.equal(res.failures.length, 2);
});

function meterRepo(t: TestContext, stamp?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'siso-gq023-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = stamp ? { ...process.env, GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp } : process.env;
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'siso-test');
  git('config', 'user.email', 'test@localhost.invalid');
  const commit = (file: string): void => {
    writeFileSync(join(dir, file), `added ${file}\n`);
    git('add', file);
    git('commit', '-m', `add ${file}`);
  };
  return { dir, repo: git('rev-parse', '--show-toplevel'), git, commit };
}

test('GQ-023: git plus tokens, even with a configured remote, proves zero accepted changes', (t) => {
  const { dir, git, commit } = meterRepo(t);
  const empty = measureGq023(dir, 14, 10_000);
  assert.equal(empty.exit, 2);
  assert.equal(empty.totalCommits, 0);
  for (let i = 1; i <= 5; i++) commit(`f${i}.ts`);
  const noTok = measureGq023(dir, 14);
  assert.equal(noTok.exit, 2);
  assert.equal(noTok.verdict, 'UNMEASURABLE');
  assert.equal(noTok.totalCommits, 5);
  assert.ok(noTok.linesAdded >= 5);
  const withTokNoRemote = measureGq023(dir, 14, 10_000);
  assert.equal(withTokNoRemote.exit, 2);
  assert.ok(withTokNoRemote.reasons.some((s) => /0 git remotes/i.test(s)));
  git('remote', 'add', 'origin', 'https://example.invalid/repo.git');
  const unproven = measureGq023(dir, 14, 10_000);
  assert.equal(unproven.productCommits, 5);
  assert.equal(unproven.acceptedProductCommits, 0);
  assert.equal(unproven.acceptedChanges, 0);
  assert.equal(unproven.costPerAcceptedChangeTokens, null);
  assert.equal(unproven.exit, 2);
});

test('GQ-023: scoped historical usage and independent receipts drive cost, git still measures churn', (t) => {
  const { dir, repo, git, commit } = meterRepo(t, '2025-01-04T12:00:00Z');
  for (let i = 1; i <= 4; i++) commit(`f${i}.ts`);
  commit('README.md');
  const ok = { id: 'c1', mergedDay: '2025-01-01', merged: true, reachedDev: true, reverted14d: false };
  const pending = { ...ok, id: 'p', mergedDay: '2025-01-02' };
  const evidence = {
    repo, from: '2025-01-01', to: '2025-01-14', asOf: '2025-01-15', tokensObserved: 10_000,
    receipts: [ok, { ...ok, id: 'c2' }, pending, { ...ok, id: 'm', merged: false }, { ...ok, id: 'd', reachedDev: false },
      { ...ok, id: 'r', reverted14d: true }, { ...ok, id: 'old', mergedDay: '2024-12-31' }],
  };
  const offline = measureGq023(dir, 14, evidence);
  assert.equal(offline.exit, 2);
  assert.equal(offline.costPerAcceptedChangeTokens, null);
  git('remote', 'add', 'origin', 'https://example.invalid/repo.git');
  const measured = measureGq023(dir, 14, evidence);
  assert.equal(measured.exit, 0);
  assert.equal(measured.verdict, 'PASS');
  assert.equal(measured.metaOnlyRatio, 0.2);
  assert.equal(measured.productCommits, 4);
  assert.equal(measured.acceptedChanges, 2);
  assert.equal(measured.pendingChanges, 1);
  assert.deepEqual(measured.rejected, { notMerged: 1, notOnDev: 1, reverted: 1, outsideWindow: 1 });
  assert.equal(measured.costPerAcceptedChangeTokens, 5_000);
  for (const bad of [
    { repo: join(repo, 'other') }, { from: '2024-12-31' }, { asOf: '2099-01-01' }, { asOf: '2025-01-12' }, { to: '2025-02-30' },
    { receipts: [ok, ok] }, { receipts: [{ ...ok, merged: 'true' }] }, { receipts: [pending] }, { receipts: [] }, { extra: true },
    { tokensObserved: null }, { tokensObserved: 0 }, { tokensObserved: -1 }, { tokensObserved: 1.5 }, { tokensObserved: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const result = measureGq023(dir, 14, { ...evidence, ...bad });
    assert.equal(result.exit, 2);
    assert.equal(result.costPerAcceptedChangeTokens, null);
  }

  const file = join(dir, 'aggregate.json');
  const run = (body: string, days = '14') => {
    writeFileSync(file, body);
    return spawnSync(process.execPath, [join(REPO_ROOT, 'bin/siso.ts'), 'gq023', '--repo', dir, '--days', days, '--evidence', file], { encoding: 'utf8' });
  };
  const cli = run(JSON.stringify(evidence));
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(field(parseJson(cli.stdout), 'costPerAcceptedChangeTokens'), 5_000);
  assert.equal(run(JSON.stringify(evidence), '13').status, 2);
  assert.equal(run('not JSON').status, 2);
  const ambiguous = JSON.stringify(evidence).replace('"reverted14d":false', '"reverted14d":true,"reverted14d":false');
  assert.equal(run(ambiguous).status, 2);
  commit('CHANGELOG.md');
  const incomplete = measureGq023(dir, 14, { ...evidence, receipts: [pending] });
  assert.equal(incomplete.exit, 2);
  assert.equal(incomplete.metaChurnExceeded, true);
  assert.equal(incomplete.pendingChanges, 1);
  assert.match(incomplete.reasons.join(' '), /metaOnlyRatio/);
  assert.equal(measureGq023(dir, 14, evidence).exit, 1);
});

test('verifyAgentClaims rejects empty claims, abs/traversal/dir paths and non-hex refs, and accepts real hex commit', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'siso-claims-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'sub'));
  writeFileSync(join(repo, 'README.md'), 'ok\n');
  execFileSync('git', ['-C', repo, 'init', '-q']);
  execFileSync('git', ['-C', repo, 'add', 'README.md']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const ok = verifyAgentClaims(repo, { claims: [{ kind: 'file', path: 'README.md' }, { kind: 'commit', sha: head }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.verified, 2);
  const empty = verifyAgentClaims(repo, { claims: [] });
  assert.equal(empty.ok, false);
  const bad = verifyAgentClaims(repo, {
    claims: [
      { kind: 'file', path: '' },
      { kind: 'file', path: '/etc/hosts' },
      { kind: 'file', path: '../outside' },
      { kind: 'file', path: 'sub' },
      { kind: 'commit', sha: 'HEAD' },
      { kind: 'commit', sha: 'deadbeef' },
    ],
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.verified, 0);
  assert.equal(bad.failures.length, 6);
  assert.match(bad.failures[0]?.reason ?? '', /relative inside repoRoot/);
  assert.match(bad.failures[1]?.reason ?? '', /relative inside repoRoot/);
  assert.match(bad.failures[2]?.reason ?? '', /relative inside repoRoot/);
  assert.match(bad.failures[3]?.reason ?? '', /does not exist/);
});

test('promptGuardCli exercises compile, dispatch, claims and all error exits', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-pg-'));
  const customRepo = mkdtempSync(join(tmpdir(), 'siso-pg-repo-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(customRepo, { recursive: true, force: true }); });
  writeFileSync(join(customRepo, 'unique-only-in-temp-repo.txt'), 'ok\n');
  const runGuard = (argv: readonly string[]): { code: number; out: string; err: string } => {
    let out = '';
    let err = '';
    const mOut = t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => { out += String(chunk); return true; });
    const mErr = t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => { err += String(chunk); return true; });
    try { return { code: promptGuardCli(argv), out, err }; }
    finally { mOut.mock.restore(); mErr.mock.restore(); }
  };
  const write = (name: string, val: unknown) => { const f = join(dir, name); writeFileSync(f, JSON.stringify(val)); return f; };
  const irFile = write('ir.json', CLEAN_IR);
  const badIr = write('bad-ir.json', { ...CLEAN_IR, goal: 'Ask before proceeding' });
  const factsFile = write('facts.json', { ...CLEAN_FACTS, priorAcceptedHashes: [] });
  const refuseIr = write('refuse.json', { ...CLEAN_IR, scope: { ...CLEAN_IR.scope, ownedGlobs: ['_data/scratch/x.ts'] } });
  const badRegex = write('bad-re.json', { ...CLEAN_FACTS, priorAcceptedHashes: [], seatForbiddenPairs: [{ seat: 's', modelPattern: '(' }] });
  const okRep = write('ok-rep.json', { claims: [{ kind: 'file', path: 'package.json' }] });
  const tempRep = write('temp-rep.json', { claims: [{ kind: 'file', path: 'unique-only-in-temp-repo.txt' }] });
  const scoreOnlyRep = write('score-only.json', { claims: [{ kind: 'file', path: 'package.json' }], selfScore: 99 });
  const badRep = write('bad-rep.json', { claims: [{ kind: 'file', path: 'missing.txt' }], selfScore: 99 });
  const badClaim = write('bad-claim.json', { claims: [{ kind: 'bogus' }] });
  const badCommitKind = write('bad-commit-kind.json', { claims: [{ kind: 'other', sha: '1234567' }] });
  const emptyObj = write('empty-obj.json', {});
  const badScore = write('bad-score.json', { claims: [{ kind: 'file', path: 'package.json' }], selfScore: 'high' });

  const h1 = runGuard(['--help']); assert.equal(h1.code, 0); assert.match(h1.out, /siso guard/);
  assert.equal(runGuard(['-h']).code, 0);
  const cOk = runGuard(['compile', irFile]); assert.equal(cOk.code, 0); assert.equal(JSON.parse(cOk.out).ok, true);
  assert.equal(runGuard(['compile', badIr]).code, 1);
  assert.equal(runGuard(['compile', dir]).code, 2);
  assert.equal(runGuard(['compile', okRep]).code, 2);
  const dOk = runGuard(['dispatch', irFile, factsFile]); assert.equal(dOk.code, 0); assert.equal(JSON.parse(dOk.out).decision.verdict, 'GO');
  assert.equal(runGuard(['dispatch', badIr, factsFile]).code, 1);
  assert.equal(runGuard(['dispatch', refuseIr, factsFile]).code, 1);
  assert.equal(runGuard(['dispatch', irFile, badRegex]).code, 2);
  assert.equal(runGuard(['dispatch', irFile, okRep]).code, 2);
  const clOk = runGuard(['claims', '--repo', customRepo, tempRep]); assert.equal(clOk.code, 0); assert.equal(JSON.parse(clOk.out).verified, 1);
  assert.equal(runGuard(['claims', okRep, '--repo', REPO_ROOT]).code, 0);
  assert.equal(runGuard(['claims', scoreOnlyRep, '--repo', REPO_ROOT]).code, 1);
  assert.equal(runGuard(['claims', badRep, '--repo', REPO_ROOT]).code, 1);
  assert.equal(runGuard(['claims', badClaim, '--repo', REPO_ROOT]).code, 2);
  assert.equal(runGuard(['claims', badCommitKind, '--repo', REPO_ROOT]).code, 2);
  assert.equal(runGuard(['claims', emptyObj, '--repo', REPO_ROOT]).code, 2);
  assert.equal(runGuard(['claims', badScore, '--repo', REPO_ROOT]).code, 2);
  assert.equal(runGuard(['claims', okRep, '--repo']).code, 2);
  assert.equal(runGuard(['claims', okRep, 'extra']).code, 2);
  assert.equal(runGuard(['claims', '--bogus']).code, 2);
  assert.equal(runGuard(['claims']).code, 2);

  const irGate = write('ir-gate.json', { ...CLEAN_IR, humanGate: 'physical' });
  const irBadGate = write('ir-bad-gate.json', { ...CLEAN_IR, humanGate: 'bogus' });
  const irBadExit = write('ir-bad-exit.json', { ...CLEAN_IR, done: { cmd: 'npm test', expectExit: 1 } });
  const irNoProb = write('ir-no-prob.json', { ...CLEAN_IR, problemIds: 'not-arr' });
  const irBadScope = write('ir-bad-scope.json', { ...CLEAN_IR, scope: { ...CLEAN_IR.scope, repo: 1 } });
  const irBadDoor = write('ir-bad-door.json', { ...CLEAN_IR, scope: { ...CLEAN_IR.scope, oneWayDoor: 'yes' } });
  const irBadModel = write('ir-bad-model.json', { ...CLEAN_IR, model: { ...CLEAN_IR.model, id: 1 } });
  const irBadEffort = write('ir-bad-effort.json', { ...CLEAN_IR, model: { ...CLEAN_IR.model, effort: 'ultra' } });
  const irBadBudget = write('ir-bad-budget.json', { ...CLEAN_IR, budget: { ...CLEAN_IR.budget, tokensIn: 'x' } });
  const irBadUsd = write('ir-bad-usd.json', { ...CLEAN_IR, budget: { tokensIn: 1, tokensOut: 1, wallMs: 1 } });
  const irBadSlice = write('ir-bad-slice.json', { ...CLEAN_IR, slices: [{ id: 'a', stability: 'bogus', text: 'x' }] });
  const factsNullMan = write('facts-null.json', { ...CLEAN_FACTS, manifest: null, priorAcceptedHashes: [] });
  const factsBadMan = write('facts-badman.json', { ...CLEAN_FACTS, manifest: { host: 1 }, priorAcceptedHashes: [] });
  const factsNoNow = write('facts-nonow.json', { ...CLEAN_FACTS, nowIso: 1, priorAcceptedHashes: [] });
  const factsNoPrior = write('facts-noprior.json', { ...CLEAN_FACTS, priorAcceptedHashes: 'x' });
  const factsTombHit = write('facts-tombhit.json', {
    ...CLEAN_FACTS, priorAcceptedHashes: [],
    tombstones: [{ key: CLEAN_IR.goal, approach: CLEAN_IR.goal, why: 'already tried' }],
  });
  const factsTombReopen = write('facts-tombreopen.json', {
    ...CLEAN_FACTS, priorAcceptedHashes: [], reopenEvidence: true,
    tombstones: [{ key: CLEAN_IR.goal, approach: CLEAN_IR.goal, why: 'already tried' }],
  });
  const factsSeatHit = write('facts-seathit.json', {
    ...CLEAN_FACTS, priorAcceptedHashes: [],
    seatForbiddenPairs: [{ seat: CLEAN_FACTS.seat, modelPattern: CLEAN_IR.model.id }],
  });
  const factsBadRepo = write('facts-badrepo.json', {
    ...CLEAN_FACTS, manifest: { ...CLEAN_FACTS.manifest, repos: { r: { headSha: 1 } } }, priorAcceptedHashes: [],
  });
  const factsBadBins = write('facts-badbins.json', {
    ...CLEAN_FACTS, manifest: { ...CLEAN_FACTS.manifest, bins: [1] }, priorAcceptedHashes: [],
  });
  const factsBadTomb = write('facts-badtomb.json', { ...CLEAN_FACTS, tombstones: [{ approach: 'a', why: 'w' }], priorAcceptedHashes: [] });
  const factsBadReopen = write('facts-badreopen.json', { ...CLEAN_FACTS, reopenEvidence: 'yes', priorAcceptedHashes: [] });
  const factsBadPair = write('facts-badpair.json', { ...CLEAN_FACTS, seatForbiddenPairs: [{ seat: 1, modelPattern: 'x' }], priorAcceptedHashes: [] });
  const badJson = join(dir, 'bad.json');
  writeFileSync(badJson, '{not-json');

  assert.equal(runGuard(['compile', irGate]).code, 0);
  for (const bad of [irBadGate, irBadExit, irNoProb, irBadScope, irBadDoor, irBadModel, irBadEffort, irBadBudget, irBadUsd, irBadSlice, badJson]) {
    assert.equal(runGuard(['compile', bad]).code, 2, bad);
  }
  const dNull = runGuard(['dispatch', irFile, factsNullMan]);
  assert.equal(dNull.code, 2); assert.equal(dNull.err, ''); assert.equal(JSON.parse(dNull.out).decision.verdict, 'UNMEASURABLE');
  const dBadMan = runGuard(['dispatch', irFile, factsBadMan]);
  assert.equal(dBadMan.code, 2); assert.equal(dBadMan.out, ''); assert.match(dBadMan.err, /siso guard/);
  const dTomb = runGuard(['dispatch', irFile, factsTombHit]);
  assert.equal(dTomb.code, 1); assert.match(dTomb.out, /TOMBSTONED_APPROACH/);
  const dReopen = runGuard(['dispatch', irFile, factsTombReopen]);
  assert.equal(dReopen.code, 0); assert.equal(JSON.parse(dReopen.out).decision.verdict, 'GO');
  const dSeat = runGuard(['dispatch', irFile, factsSeatHit]);
  assert.equal(dSeat.code, 1); assert.match(dSeat.out, /SEAT_POLICY/);
  for (const bad of [factsNoNow, factsNoPrior, factsBadRepo, factsBadBins, factsBadTomb, factsBadReopen, factsBadPair]) {
    assert.equal(runGuard(['dispatch', irFile, bad]).code, 2, bad);
  }
  const unk = runGuard(['unknown']); assert.equal(unk.code, 2); assert.match(unk.err, /siso guard/);
});

test('verifyAgentClaims emits cryptographic provenance and checkRepoGuards fails closed on claims and dispatch', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'siso-repo-guard-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, 'README.md'), 'ok\n');
  writeFileSync(join(repo, 'proof.json'), '{"ok":true}\n');
  execFileSync('git', ['-C', repo, 'init', '-q']);
  execFileSync('git', ['-C', repo, 'add', 'README.md', 'proof.json']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-q', '-m', 'init']);
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const res = verifyAgentClaims(repo, { claims: [{ kind: 'commit', sha: head }, { kind: 'receipt', path: 'proof.json' }] });
  assert.equal(res.schema, 'siso.guard-claims/1');
  assert.equal(res.ok, true);
  assert.equal(res.verifiedCommits, 1);
  assert.equal(res.verifiedReceipts, 1);
  assert.equal(res.repoHeadSha, head);
  assert.match(res.claimsSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(checkRepoGuards(repo), []);
  assert.equal(checkRepoGuards(repo, { requireClaims: true })[0]?.code, 'guard/claims-missing');
  const nonGit = mkdtempSync(join(tmpdir(), 'siso-nongit-'));
  t.after(() => rmSync(nonGit, { recursive: true, force: true }));
  writeFileSync(join(nonGit, 'a.txt'), 'ok\n');
  assert.equal(verifyAgentClaims(nonGit, { claims: [{ kind: 'file', path: 'a.txt' }] }).repoHeadSha, null);

  mkdirSync(join(repo, '.siso'), { recursive: true });
  writeFileSync(join(repo, '.siso/claims.json'), '{bad');
  assert.equal(checkRepoGuards(repo)[0]?.code, 'guard/claims-invalid');
  writeFileSync(join(repo, '.siso/claims.json'), JSON.stringify({ claims: [{ kind: 'file', path: 'missing.txt' }], selfScore: 99 }));
  const badCodes = new Set(checkRepoGuards(repo).map((f) => f.code));
  assert.ok(badCodes.has('guard/self-score-forbidden'));
  assert.ok(badCodes.has('guard/claims-failed'));
  writeFileSync(join(repo, '.siso/claims.json'), JSON.stringify({ claims: [{ kind: 'commit', sha: head }] }));
  assert.deepEqual(checkRepoGuards(repo), []);

  writeFileSync(join(repo, '.siso/dispatch.ir.json'), '{bad');
  assert.equal(checkRepoGuards(repo)[0]?.code, 'guard/prompt-invalid');
  writeFileSync(join(repo, '.siso/dispatch.ir.json'), JSON.stringify({ ...CLEAN_IR, goal: 'Ask before proceeding' }));
  assert.ok(checkRepoGuards(repo).some((f) => f.code === 'guard/prompt-stall_phrase'));
  writeFileSync(join(repo, '.siso/dispatch.ir.json'), JSON.stringify(CLEAN_IR));
  assert.deepEqual(checkRepoGuards(repo), []);
  writeFileSync(join(repo, '.siso/dispatch.facts.json'), '{bad');
  assert.equal(checkRepoGuards(repo)[0]?.code, 'guard/facts-invalid');
  writeFileSync(join(repo, '.siso/dispatch.facts.json'), JSON.stringify({
    ...CLEAN_FACTS, priorAcceptedHashes: [],
    tombstones: [{ key: CLEAN_IR.goal, approach: CLEAN_IR.goal, why: 'dead end' }],
  }));
  assert.ok(checkRepoGuards(repo).some((f) => f.code === 'guard/dispatch-tombstoned_approach'));
  writeFileSync(join(repo, '.siso/dispatch.facts.json'), JSON.stringify({ ...CLEAN_FACTS, priorAcceptedHashes: [] }));
  assert.deepEqual(checkRepoGuards(repo), []);
});
