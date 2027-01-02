import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson, sha256 } from '../../contract/contract.api.ts';
import type { TraceStep } from './def-use.ts';
import {
  isSafeRelativePath, lockTrace, matchPathGlob, replaySpell, TRACE_LOCK_SCHEMA, traceLockMain, verifySpell,
  type SpellManifest, type StepRunRequest,
} from './trace-lock.ts';

const TREE_A = 'a'.repeat(64);
const TREE_B = 'b'.repeat(64);
const FAKE_GH_TOKEN = `ghp_${'A1b2C3d4'.repeat(5)}`;
const FAKE_BEARER = `Bearer ${'AbCdEfGh1234567890XyZ'.repeat(1)}`;
const FAKE_ENV = `API_TOKEN=${'ZxCvBnM1234567890'.repeat(1)}`;

const GREEN_TRACE: readonly TraceStep[] = [
  { step: 0, tool: 'read_file', args: { path: 'src/dead.ts' }, output: 'unused', sideEffect: 'none' },
  { step: 1, tool: 'read_file', args: { path: 'src/file-one.ts' }, output: { mod: 'pkg-alpha', lines: [10] }, sideEffect: 'none' },
  {
    step: 2,
    tool: 'run_cmd',
    args: { cmd: 'lint src/file-one.ts', readPath: ['src/file-one.ts'], flags: { count: 2, ok: false, nil: null } },
    output: { target: 'out/pkg-alpha.json' },
    sideEffect: 'none',
  },
  {
    step: 3,
    tool: 'write_file',
    args: { writePath: 'out/pkg-alpha.json', payload: [{ name: 'pkg-alpha' }] },
    output: { written: 'out/pkg-alpha.json' },
    sideEffect: 'reversible',
  },
];

const GREEN_INPUTS = {
  targetPath: 'src/file-one.ts',
  limit: 1,
  strict: true,
  tags: ['fast'],
  meta: { mode: 'seal' },
  empty: null,
} as const;

test('isSafeRelativePath and matchPathGlob enforce containment and glob semantics', () => {
  assert.equal(isSafeRelativePath('src/a.ts'), true);
  assert.equal(isSafeRelativePath(''), false);
  assert.equal(isSafeRelativePath('/etc/passwd'), false);
  assert.equal(isSafeRelativePath('C:/windows/win.ini'), false);
  assert.equal(isSafeRelativePath('src/../secret.ts'), false);
  assert.equal(isSafeRelativePath('src/a\0b.ts'), false);
  assert.equal(isSafeRelativePath('src\\a.ts'), false);

  assert.equal(matchPathGlob('src/**/*.ts', 'src/a.ts'), true);
  assert.equal(matchPathGlob('src/**/*.ts', 'src/deep/nested/b.ts'), true);
  assert.equal(matchPathGlob('src/mod-?.ts', 'src/mod-1.ts'), true);
  assert.equal(matchPathGlob('src/mod-?.ts', 'src/mod-12.ts'), false);
  assert.equal(matchPathGlob('src/*.ts', 'src/a/b.ts'), false);
  assert.equal(matchPathGlob('src/a*b.ts', 'src/axxxb.ts'), true);
  assert.equal(matchPathGlob('src/a*b.ts', 'src/axxxc.ts'), false);
  assert.equal(matchPathGlob('src/a**', 'src/a'), true);
  assert.equal(matchPathGlob('src/**', '../escape.ts'), false);
  assert.equal(matchPathGlob('../bad/**', 'src/a.ts'), false);
});

test('lockTrace compiles a green trace into a 0-LLM sealed spell, verifies, and replays deterministically', async () => {
  const locked = lockTrace(GREEN_TRACE, {
    name: '  lint-and-emit  ',
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['src/**/*.ts'], write: ['out/**/*.json'] },
    inputTreeDigest: TREE_A,
    expectedExitCodes: { 2: 0, 3: 0 },
  });
  assert.equal(locked.ok, true);
  const { spell } = locked;
  assert.equal(spell.schema, TRACE_LOCK_SCHEMA);
  assert.equal(spell.name, 'lint-and-emit');
  assert.equal(spell.llmTokens, 0);
  assert.equal(spell.inputTreeDigest, TREE_A);
  assert.equal(spell.steps.length, 3);
  assert.deepEqual(spell.allowedPaths, { read: ['src/**/*.ts'], write: ['out/**/*.json'] });
  assert.deepEqual(spell.inputSchema, [
    { name: 'empty', type: 'null', required: true },
    { name: 'limit', type: 'number', required: true },
    { name: 'meta', type: 'object', required: true },
    { name: 'strict', type: 'boolean', required: true },
    { name: 'tags', type: 'array', required: true },
    { name: 'targetPath', type: 'string', required: true },
  ]);
  assert.equal(spell.steps[0]?.commandTemplate, 'read_file(path=${inputs.targetPath})');
  assert.equal(spell.steps[1]?.commandTemplate, 'lint ${inputs.targetPath}');
  assert.match(spell.steps[2]?.commandTemplate ?? '', /^write_file\(/);
  assert.doesNotMatch(spell.source, /pkg-alpha|file-one/);

  const verified = verifySpell(spell, { expectedInputTreeDigest: TREE_A });
  assert.deepEqual(verified, { ok: true, spellDigest: spell.spellDigest });

  const seen: StepRunRequest[] = [];
  const replayed = await replaySpell(spell, {
    inputs: { ...GREEN_INPUTS, targetPath: 'src/sub/mod-beta.ts' },
    currentTreeDigest: TREE_A,
    runner: (req) => {
      seen.push(req);
      if (req.step === 1) return { exitCode: 0, output: { mod: 'mod-beta', lines: [42] } };
      if (req.step === 2) return { exitCode: 0, output: { target: 'out/sub/mod-beta.json' } };
      return { exitCode: 0, output: { written: 'out/sub/mod-beta.json' } };
    },
  });
  assert.equal(replayed.ok, true);
  assert.equal(replayed.stepsRun, 3);
  assert.deepEqual(replayed.result, { written: 'out/sub/mod-beta.json' });
  assert.deepEqual(replayed.outputs[1], { mod: 'mod-beta', lines: [42] });
  assert.equal(seen[0]?.command, 'read_file(path="src/sub/mod-beta.ts")');
  assert.equal(seen[1]?.command, 'lint src/sub/mod-beta.ts');
  assert.equal(Object.getPrototypeOf(seen[2]?.args), null);
  assert.equal(JSON.stringify(seen[2]?.args), '{"payload":[{"name":"mod-beta"}],"writePath":"out/sub/mod-beta.json"}');
});

test('lockTrace derives allowedPaths when omitted and enforces irreversible branch coverage', () => {
  const irrev: TraceStep[] = [
    { step: 1, tool: 'publish', args: { path: 'dist/pkg.tgz' }, output: 'ok', sideEffect: 'irreversible' },
  ];
  const failCov = lockTrace(irrev, { name: 'pub', inputTreeDigest: TREE_A });
  assert.equal(failCov.ok, false);
  assert.equal(failCov.reason, 'COMPILE_FAILED');
  assert.match(failCov.detail, /INCOMPLETE_COVERAGE/);

  const okCov = lockTrace(irrev, {
    name: 'pub',
    inputTreeDigest: TREE_A,
    coverage: { 1: { required: ['ok', 'err'], observed: ['ok', 'err'] } },
  });
  assert.equal(okCov.ok, true);
  assert.deepEqual(okCov.spell.allowedPaths, { read: [], write: ['dist/pkg.tgz'] });
});

test('planted violation: secret leak in trace args, output, inputs, or spell source is rejected fail-closed', async () => {
  const badArgTrace: TraceStep[] = [
    { step: 1, tool: 'fetch', args: { header: FAKE_BEARER }, output: 'ok', sideEffect: 'none' },
  ];
  const r1 = lockTrace(badArgTrace, { name: 'bad-arg', inputTreeDigest: TREE_A });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'SECRET_DETECTED');
  assert.ok((r1.findings?.length ?? 0) > 0);
  assert.doesNotMatch(JSON.stringify(r1), /AbCdEfGh1234567890XyZ/);

  const badOutTrace: TraceStep[] = [
    { step: 1, tool: 'read_env', args: { path: 'src/a.ts' }, output: { raw: [FAKE_GH_TOKEN] }, sideEffect: 'none' },
  ];
  const r2 = lockTrace(badOutTrace, { name: 'bad-out', inputTreeDigest: TREE_A });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'SECRET_DETECTED');
  assert.doesNotMatch(JSON.stringify(r2), new RegExp(FAKE_GH_TOKEN));

  const r3 = lockTrace(GREEN_TRACE, {
    name: 'bad-input',
    inputs: { ...GREEN_INPUTS, targetPath: FAKE_ENV },
    inputTreeDigest: TREE_A,
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'SECRET_DETECTED');

  const locked = lockTrace(GREEN_TRACE, {
    name: 'clean',
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['src/**/*.ts'], write: ['out/**/*.json'] },
    inputTreeDigest: TREE_A,
  });
  assert.equal(locked.ok, true);

  // Runtime input containing secret is rejected before running any step
  let ran = 0;
  const r4 = await replaySpell(locked.spell, {
    inputs: { ...GREEN_INPUTS, targetPath: FAKE_GH_TOKEN },
    runner: () => { ran++; return { exitCode: 0, output: 'ok' }; },
  });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, 'SECRET_DETECTED');
  assert.equal(ran, 0);

  // Tampered spell source containing a secret is rejected by verifySpell
  const taintedSource = `${locked.spell.source}\n// ${FAKE_GH_TOKEN}\n`;
  const vSecret = verifySpell({ ...locked.spell, source: taintedSource, sourceSeal: sha256(taintedSource) });
  assert.equal(vSecret.ok, false);
  assert.equal(vSecret.reason, 'SECRET_DETECTED');
});

test('planted violation: path escape on lock and on replay is blocked before runner executes', async () => {
  const badRead = lockTrace(GREEN_TRACE, {
    name: 'narrow-read',
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['other/**'], write: ['out/**'] },
    inputTreeDigest: TREE_A,
  });
  assert.equal(badRead.ok, false);
  assert.equal(badRead.reason, 'PATH_VIOLATION');
  assert.match(badRead.detail, /allowedPaths\.read/);

  const badWrite = lockTrace(GREEN_TRACE, {
    name: 'narrow-write',
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['src/**'], write: ['dist/**'] },
    inputTreeDigest: TREE_A,
  });
  assert.equal(badWrite.ok, false);
  assert.equal(badWrite.reason, 'PATH_VIOLATION');
  assert.match(badWrite.detail, /allowedPaths\.write/);

  const badGlob = lockTrace(GREEN_TRACE, {
    name: 'unsafe-glob',
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['../etc/**'], write: ['out/**'] },
    inputTreeDigest: TREE_A,
  });
  assert.equal(badGlob.ok, false);
  assert.equal(badGlob.reason, 'PATH_VIOLATION');
  assert.match(badGlob.detail, /unsafe path glob/);

  const locked = lockTrace(GREEN_TRACE, {
    name: 'path-guard',
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['src/**/*.ts'], write: ['out/**/*.json'] },
    inputTreeDigest: TREE_A,
  });
  assert.equal(locked.ok, true);

  let called = 0;
  const readEscape = await replaySpell(locked.spell, {
    inputs: { ...GREEN_INPUTS, targetPath: '../etc/passwd' },
    runner: () => { called++; return { exitCode: 0, output: {} }; },
  });
  assert.equal(readEscape.ok, false);
  assert.equal(readEscape.reason, 'PATH_ESCAPE');
  assert.equal(readEscape.step, 1);
  assert.equal(called, 0);

  const writeEscape = await replaySpell(locked.spell, {
    inputs: { ...GREEN_INPUTS, targetPath: 'src/ok.ts' },
    runner: (req) => {
      called++;
      if (req.step === 1) return { exitCode: 0, output: { mod: 'ok', lines: [1] } };
      if (req.step === 2) return { exitCode: 0, output: { target: '../outside.json' } };
      return { exitCode: 0, output: 'should-never-run' };
    },
  });
  assert.equal(writeEscape.ok, false);
  assert.equal(writeEscape.reason, 'PATH_ESCAPE');
  assert.equal(writeEscape.step, 3);
  assert.equal(called, 2);
});

test('planted violation: digest tamper, sourceSeal tamper, tree drift, schema errors, and invalid inputs', async () => {
  assert.equal(lockTrace(GREEN_TRACE, { name: '   ', inputTreeDigest: TREE_A }).ok, false);
  assert.equal(lockTrace(GREEN_TRACE, { name: 'ok', inputTreeDigest: 'not-hex' }).ok, false);

  const locked = lockTrace(GREEN_TRACE, {
    name: 'seal-check',
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['src/**/*.ts'], write: ['out/**/*.json'] },
    inputTreeDigest: TREE_A,
  });
  assert.equal(locked.ok, true);
  const { spell } = locked;

  // Invalid schema / fields / digests / globs
  const expectVerifyFail = (candidate: unknown, reason: string): void => {
    const res = verifySpell(candidate);
    assert.equal(res.ok, false);
    assert.equal(res.reason, reason);
  };
  expectVerifyFail(null, 'INVALID_SCHEMA');
  expectVerifyFail({ ...spell, llmTokens: 1 }, 'INVALID_SCHEMA');
  expectVerifyFail({ ...spell, name: '' }, 'INVALID_SCHEMA');
  expectVerifyFail({ ...spell, steps: [] }, 'INVALID_SCHEMA');
  expectVerifyFail({ ...spell, sourceSeal: 'bad' }, 'INVALID_SCHEMA');
  expectVerifyFail({ ...spell, allowedPaths: { read: ['/abs'], write: [] } }, 'INVALID_PATH_GLOB');

  // Tampered source -> SEAL_MISMATCH
  const sealBad = verifySpell({ ...spell, source: `${spell.source}\n// tamper` });
  assert.equal(sealBad.ok, false);
  assert.equal(sealBad.reason, 'SEAL_MISMATCH');

  // Tampered metadata -> DIGEST_MISMATCH
  const digestBad = verifySpell({ ...spell, name: 'hijacked' });
  assert.equal(digestBad.ok, false);
  assert.equal(digestBad.reason, 'DIGEST_MISMATCH');

  // Tree drift -> TREE_DRIFT
  const drifted = verifySpell(spell, { expectedInputTreeDigest: TREE_B });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.reason, 'TREE_DRIFT');

  // Replay fails closed on tampered spell or tree drift
  const replayDrift = await replaySpell(spell, {
    inputs: GREEN_INPUTS,
    currentTreeDigest: TREE_B,
    runner: () => ({ exitCode: 0, output: null }),
  });
  assert.equal(replayDrift.ok, false);
  assert.equal(replayDrift.reason, 'VERIFY_FAILED');
  assert.match(replayDrift.detail, /TREE_DRIFT/);

  // Missing required input & wrong input type
  const missingIn = await replaySpell(spell, {
    inputs: { limit: 1 },
    runner: () => ({ exitCode: 0, output: null }),
  });
  assert.equal(missingIn.ok, false);
  assert.equal(missingIn.reason, 'INPUT_INVALID');

  const wrongType = await replaySpell(spell, {
    inputs: { ...GREEN_INPUTS, limit: 'wrong' },
    runner: () => ({ exitCode: 0, output: null }),
  });
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.reason, 'INPUT_INVALID');
});

test('planted violation: non-zero step exit and runner/binding errors abort immediately', async () => {
  const locked = lockTrace(GREEN_TRACE, {
    name: 'abort-check',
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['src/**/*.ts'], write: ['out/**/*.json'] },
    inputTreeDigest: TREE_A,
  });
  assert.equal(locked.ok, true);

  const ranSteps: number[] = [];
  const aborted = await replaySpell(locked.spell, {
    inputs: GREEN_INPUTS,
    runner: (req) => {
      ranSteps.push(req.step);
      if (req.step === 1) return { exitCode: 0, output: { mod: 'mod-alpha', lines: [1] } };
      return { exitCode: 2, output: 'lint failed' };
    },
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.reason, 'NON_ZERO_EXIT');
  assert.equal(aborted.step, 2);
  assert.equal(aborted.exitCode, 2);
  assert.deepEqual(ranSteps, [1, 2]);

  // Missing output binding during replay -> RUNNER_ERROR
  const badOut = await replaySpell(locked.spell, {
    inputs: GREEN_INPUTS,
    runner: (req) => {
      if (req.step === 1) return { exitCode: 0, output: {} };
      return { exitCode: 0, output: {} };
    },
  });
  assert.equal(badOut.ok, false);
  assert.equal(badOut.reason, 'RUNNER_ERROR');
  assert.equal(badOut.step, 3);

  // Runner throws -> RUNNER_ERROR
  const thrown = await replaySpell(locked.spell, {
    inputs: GREEN_INPUTS,
    runner: () => { throw new Error('disk offline'); },
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.reason, 'RUNNER_ERROR');
  assert.match(thrown.detail, /disk offline/);
});

test('CLI traceLockMain and bin/siso-trace-lock.ts support lock, verify, and replay end-to-end', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-trace-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracePath = join(dir, 'trace.json');
  const spellPath = join(dir, 'spell.json');
  const inputsPath = join(dir, 'inputs.json');
  writeFileSync(tracePath, JSON.stringify({
    trace: GREEN_TRACE,
    inputs: GREEN_INPUTS,
    allowedPaths: { read: ['src/**/*.ts'], write: ['out/**/*.json'] },
  }));
  writeFileSync(inputsPath, JSON.stringify({ ...GREEN_INPUTS, targetPath: 'src/cli.ts' }));

  const logs: string[] = [];
  const errs: string[] = [];
  const deps = { stdout: (s: string) => { logs.push(s); }, stderr: (s: string) => { errs.push(s); } };

  // Bad usage & invalid trace file
  errs.length = 0;
  assert.equal(await traceLockMain(['bogus'], deps), 2);
  assert.match(errs.join(''), /usage: siso-trace-lock\.ts lock\|verify\|replay/);
  const badJsonPath = join(dir, 'bad.json');
  writeFileSync(badJsonPath, '[]');
  assert.equal(await traceLockMain(['lock', badJsonPath, '--name', 'x', '--tree', TREE_A], deps), 2);
  assert.equal(await traceLockMain(['lock', join(dir, 'missing.json'), '--name', 'x', '--tree', TREE_A], deps), 2);

  // Lock irreversible trace with coverage via CLI
  const covTracePath = join(dir, 'cov-trace.json');
  const covSpellPath = join(dir, 'cov-spell.json');
  writeFileSync(covTracePath, JSON.stringify({
    trace: [{ step: 1, tool: 'emit', args: { path: 'out/a.txt' }, output: 'ok', sideEffect: 'irreversible' }],
    coverage: { 1: { required: ['ok', 'err'], observed: ['ok', 'err'] } },
  }));
  assert.equal(await traceLockMain(['lock', covTracePath, '--name', 'cov', '--tree', TREE_A, '--out', covSpellPath], deps), 0);
  logs.length = 0;
  assert.equal(await traceLockMain(['replay', covSpellPath, '--tree', TREE_A], deps), 0);
  assert.match(logs.join(''), /replayed 1 step/);

  // Lock to file
  assert.equal(await traceLockMain(['lock', tracePath, '--name', 'cli-spell', '--tree', TREE_A, '--out', spellPath], deps), 0);
  const saved = parseJson(readFileSync(spellPath, 'utf8')) as SpellManifest;
  assert.equal(saved.name, 'cli-spell');

  // Lock failure (--json and plain)
  assert.equal(await traceLockMain(['lock', tracePath, '--name', '', '--tree', TREE_A, '--json'], deps), 1);
  assert.equal(await traceLockMain(['lock', tracePath, '--name', '', '--tree', TREE_A], deps), 1);

  // Lock to stdout
  logs.length = 0;
  assert.equal(await traceLockMain(['lock', tracePath, '--name', 'stdout-spell', '--tree', TREE_A], deps), 0);
  assert.equal((parseJson(logs.join('')) as SpellManifest).name, 'stdout-spell');

  // Verify ok + drift (--json and plain)
  logs.length = 0;
  assert.equal(await traceLockMain(['verify', spellPath, '--tree', TREE_A, '--json'], deps), 0);
  assert.equal((parseJson(logs.join('')) as { ok: boolean }).ok, true);
  assert.equal(await traceLockMain(['verify', spellPath, '--tree', TREE_A], deps), 0);
  assert.equal(await traceLockMain(['verify', spellPath, '--tree', TREE_B], deps), 1);

  // Replay ok + failure
  logs.length = 0;
  const rcReplay = await traceLockMain(['replay', spellPath, '--inputs', inputsPath, '--tree', TREE_A, '--json'], {
    ...deps,
    runner: (req) => {
      if (req.step === 1) return { exitCode: 0, output: { mod: 'cli', lines: [1] } };
      if (req.step === 2) return { exitCode: 0, output: { target: 'out/cli.json' } };
      return { exitCode: 0, output: { written: 'out/cli.json' } };
    },
  });
  assert.equal(rcReplay, 0);
  assert.equal((parseJson(logs.join('')) as { stepsRun: number }).stepsRun, 3);
  assert.equal(await traceLockMain(['replay', spellPath, '--inputs', inputsPath, '--tree', TREE_B], deps), 1);

  // Importing bin entrypoint must not trigger main; executing bin entrypoint works (both exit 0 stdout and exit 1 stderr)
  const prevExit = process.exitCode;
  await import('../../../bin/siso-trace-lock.ts');
  assert.equal(process.exitCode, prevExit);
  const binPath = join(import.meta.dirname, '../../../bin/siso-trace-lock.ts');
  const binOut = execFileSync(process.execPath, [binPath, 'verify', spellPath, '--tree', TREE_A, '--json'], { encoding: 'utf8' });
  assert.equal((parseJson(binOut) as { ok: boolean }).ok, true);
  const binErr = spawnSync(process.execPath, [binPath, 'verify', spellPath, '--tree', TREE_B], { encoding: 'utf8' });
  assert.equal(binErr.status, 1);
  assert.match(binErr.stderr, /TREE_DRIFT/);
});
