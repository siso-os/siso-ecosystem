import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { packedRunMain } from './packed-run.ts';

function consumer(t: TestContext, over: Record<string, unknown> = {}) {
  const repo = makeTmp(t, 'packed-run');
  const contract = {
    schema: 'siso.bedrock-ci/1',
    checks: [{ name: 'types', cmd: [process.execPath, 'check.mjs'] }, { name: 'test', cmd: ['node', '--test'] }], testGlobs: ['**/*.test.mjs'],
    clocks: { edit: ['types'], pr: ['types', 'test'], trunk: ['types', 'test'] },
    runner: { runsOn: 'ubuntu-24.04', cacheDir: 'build', pgPoolMode: 'off', tests: { check: 'test', with: 'siso-test' } },
    gates: { static: true }, cachePolicy: { edit: 'read-only', pr: 'read-only', trunk: 'read-only' }, ...over,
  };
  put(repo, { 'bedrock-ci.json': contract, 'check.mjs': '', 'a.test.mjs': "import { test } from 'node:test';\ntest('holds', () => {});\n" });
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  const run = async (...args: string[]) => {
    let out = '', err = '';
    const code = await packedRunMain(args, repo, { PATH: process.env['PATH'], HOME: repo, SISO_CI_TMPFS: '0' }, s => { out += s; }, s => { err += s; });
    return { code, out, err };
  };
  return { repo, run };
}

test('it runs the checks of the clock and the tests, and says which runner it used', async t => {
  const { run } = consumer(t), { code, out } = await run('--clock', 'pr');
  assert.equal(code, 0, out);
  assert.match(out, /PASS types \d+ ms/);
  assert.match(out, /"stage":"tests","ok":true,"files":1.*"runner":"node --test"/);
  assert.match(out, /"engine":"packed","stages":\["static","tests"\],"notRun":\[\]/);
  assert.doesNotMatch((await run('--clock', 'edit')).out, /"stage":"tests"/);
});

test('a gate of the kit stops the run before any check, or is named as not run', async t => {
  const { run } = consumer(t, { gates: { static: true, 'fast-gates': true, 'evidence-ledger': true } });
  await assert.rejects(run('--clock', 'pr'), /nothing ran: fast-gates, evidence-ledger can only run with the whole kit/);
  await assert.rejects(run('--clock', 'pr', '--without', 'fast-gates'), /nothing ran: evidence-ledger/);
  await assert.rejects(run('--clock', 'pr', '--without', 'static'), /--without takes only gates of this contract/);
  await assert.rejects(run('--clock', 'trunk'), /trunk clock/);
  const { code, out, err } = await run('--clock', 'pr', '--without', 'fast-gates,evidence-ledger');
  assert.equal(code, 0, out);
  assert.match(out, /"notRun":\["fast-gates","evidence-ledger"\]/);
  assert.match(err, /^NOT RUN fast-gates, evidence-ledger/);
});

test('a red test, a red check, a missing program and a broken data fence are red, with a digest that holds no secret', async t => {
  const { repo, run } = consumer(t), secret = 'q9'.repeat(18);
  put(repo, { 'b.test.mjs': `import { test } from 'node:test';\ntest('pays once', () => { throw new Error('refused, api_key=${secret} in ${repo}/b'); });\n` });
  const red = await run('--clock', 'pr');
  assert.equal(red.code, 1);
  assert.match(red.err, /pays once/);
  assert.ok(Buffer.byteLength(red.err) < 4096);
  assert.ok(!(red.out + red.err).includes(secret) && !red.err.includes(repo));
  put(repo, { 'check.mjs': 'process.exitCode = 3;' });
  const check = await run('--clock', 'edit');
  assert.equal(check.code, 1);
  assert.match(check.err, /FAIL static[^]*types/);
  const missing = consumer(t, { checks: [{ name: 'types', cmd: ['no-such-program'] }, { name: 'test', cmd: ['node', '--test'] }] });
  assert.equal((await missing.run('--clock', 'edit')).code, 1);
  const fence = consumer(t, { residency: { mode: 'local_only', forbiddenPaths: ['*.dump'] } });
  put(fence.repo, { 'people.dump': '' });
  const closed = await fence.run('--clock', 'edit');
  assert.equal(closed.code, 1);
  assert.match(closed.err, /people\.dump/);
  assert.doesNotMatch(closed.out, /PASS/);
});
