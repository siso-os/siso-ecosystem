import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson } from '../packages/contract/contract.api.ts';
import { TEST_COSTS } from '../packages/testloop/index.ts';
import { makeTmp, put, runTs } from '../test-support/harness.ts';

test('siso-test advertises the service flags and keeps opt-in byte and token telemetry separate from JSON', (t) => {
  const repo = makeTmp(t, 'telemetry');
  put(repo, { 'test/a.test.ts': "import { test } from 'node:test'; test('green', () => {});" });
  const run = (...args: string[]) => runTs('bin/siso-test.ts', ['--repo', repo, '--trace=off', ...args], {
    env: { SISO_LAPTOP_GUARD: '1', CI: 'false', SISO_COMPACT: '0' },
  });
  const blocked = run('--mode=cold');
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /SISO_LAPTOP_GUARD=1 blocked/);
  assert.match(blocked.stderr, /--telemetry.*--service-daemon PATH.*--service-env NAME/);
  const invalid = run('--service-digest', 'bad');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /invalid service digest/);
  const normal = run('--compact');
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /^PASS 1\/1 files/);
  assert.doesNotMatch(normal.stderr, /CI_TELEMETRY/);
  const result = run('--telemetry', '--json');
  assert.equal(result.status, 0, result.stderr);
  const body = parseJson(result.stdout) as { schema: string; processMs: number };
  assert.equal(body.schema, 'siso.test/1');
  const telemetry = parseJson(result.stderr.split('CI_TELEMETRY ')[1] ?? '') as Record<string, unknown>;
  assert.deepEqual(telemetry, { schema: 'siso.ci-telemetry/1', ok: true, passed: 1, failed: 0, cached: 1, ran: 0,
    rawBytes: Buffer.byteLength(result.stdout), tokens: Math.ceil(Buffer.byteLength(result.stdout) / 4), tokenUnit: 'est.', wallMs: body.processMs });
});

test('siso-test --shard runs this runner\'s files and no others, and refuses a share that is none', (t) => {
  const repo = makeTmp(t, 'shard'), green = "import { test } from 'node:test'; test('green', () => {});";
  put(repo, { 'test/a.test.ts': green, 'test/b.test.ts': green, 'test/c.test.ts': green });
  const run = (shard: string) => runTs('bin/siso-test.ts', ['--repo', repo, '--trace=off', '--json', '--shard', shard],
    { env: { CI: 'true', SISO_COMPACT: '0' } });
  const ran = ['1/2', '2/2'].map((shard) => {
    const r = run(shard);
    assert.equal(r.status, 0, r.stderr);
    return (parseJson(r.stdout) as { files: { file: string }[] }).files.map((f) => f.file);
  });
  assert.deepEqual(ran.map((files) => files.length).toSorted((a, b) => a - b), [1, 2]);
  assert.deepEqual(ran.flat().toSorted(), ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts']);
  assert.match(run('3/2').stderr, /--shard 3\/2: i\/n/);
});

test('a machine that never ran the suite starts the costliest file first, by the committed costs', (t) => {
  const repo = makeTmp(t, 'order'), log = join(repo, 'order.log');
  const says = (name: string): string => `import { test } from 'node:test'; import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process'; test('t', () => { spawnSync('true'); appendFileSync(${JSON.stringify(log)}, '${name} '); });`;
  put(repo, { 'test/a.test.ts': says('a'), 'test/b.test.ts': says('b'), 'test/c.test.ts': says('c'),
    [TEST_COSTS]: { 'test/b.test.ts': 9000, 'test/c.test.ts': 5000 } });
  const r = runTs('bin/siso-test.ts', ['--repo', repo, '--mode=cold', '--trace=off', '--concurrency=1'], { env: { CI: 'true', SISO_COMPACT: '0' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(log, 'utf8'), 'b c a ');
});
