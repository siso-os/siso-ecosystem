// The default path of siso-test: isolated files run in warm workers unless something has to watch or configure them.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { makeTmp, put } from '../../test-support/support.ts';
import { isRecord, parseJson } from '../contract/contract.api.ts';

const BIN = join(import.meta.dirname, '../../bin/siso-test.ts');
const HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
// A warm worker hides what differs from `node --test`. Only the line to its pool can still be told.
const how = (warm: boolean): string => `${HEAD}test('how', () => { assert.equal(process.listenerCount('internalMessage') > 0, ${String(warm)}); });\n`;

function run(t: TestContext, files: Readonly<Record<string, string>>, args: readonly string[], env: Readonly<Record<string, string>> = {}) {
  const root = makeTmp(t, 'suite-warm');
  put(root, { 'package.json': '{"type":"module"}', ...files });
  const names = Object.keys(files).filter((f) => f.endsWith('.test.ts'));
  const r = spawnSync(process.execPath, [BIN, '--repo', root, '--isolation=process', '--mode=cold', '--concurrency=2', '--json', ...args, ...names],
    { encoding: 'utf8', timeout: 60_000, env: { ...process.env, SISO_TEST_WARM: '1', ...env } });
  const report = parseJson(r.stdout);
  assert.ok(isRecord(report) && Array.isArray(report['files']), r.stderr);
  const rows = report['files'].map((f: unknown) => (isRecord(f) ? [f['file'], f['status'], f['counts']] : []));
  return { status: r.status, rows, text: r.stdout };
}

test('an untraced isolated file runs in a warm worker by default', (t) => {
  const r = run(t, { 'a.test.ts': how(true) }, ['--trace=off']);
  assert.equal(r.status, 0, r.text);
});
for (const [name, args, env] of [
  ['--no-warm', ['--trace=off', '--no-warm'], {}],
  ['SISO_TEST_WARM=0', ['--trace=off'], { SISO_TEST_WARM: '0' }],
  ['a traced run', ['--trace=auto'], {}],
  ['a run with a service', ['--trace=off', '--service-daemon', 'daemon.mjs'], {}],
] as const) {
  test(`${name} starts a cold process`, (t) => {
    const daemon = "console.log(JSON.stringify({ env: { SAMPLE: '1' } })); process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);";
    const r = run(t, { 'a.test.ts': how(false), 'daemon.mjs': daemon }, args, env);
    assert.equal(r.status, 0, r.text);
  });
}
test('a file sees the same process both ways, so what it starts with its own flags runs the same', (t) => {
  const flags = 'process.execArgv.filter((a) => /^(?:-e|--eval|--import|--test-timeout)/.test(a)).slice(-1)';
  const seen = `JSON.stringify([process.argv.slice(1), ${flags}, process.env['NODE_TEST_CONTEXT'], typeof process.send,
    Object.getOwnPropertyNames(globalThis).toSorted(), process.stdin.constructor.name, parseArgs({ strict: false }).positionals])`;
  const child = "spawnSync(process.execPath, [...process.execArgv.filter((a) => !a.startsWith('--test')), 'child.mjs'], { encoding: 'utf8' }).stdout";
  const files = { 'child.mjs': "console.log('child ran');\n",
    'a.test.ts': `${HEAD}import { spawnSync } from 'node:child_process';\nimport { parseArgs } from 'node:util';\n`
      + `test('p', () => { assert.equal(${child}, 'child ran\\n'); assert.fail(${seen}); });\n` };
  const said = (args: readonly string[]): string => {
    const { text } = run(t, files, ['--trace=off', ...args]);
    return /"p: [^\n]*/.exec(text)?.[0].replaceAll(/suite-warm-?\w+/g, '') ?? '';
  };
  const warm = said([]);
  assert.match(warm, /child-v8/);
  assert.equal(warm, said(['--no-warm']));
});
test('both ways give the same verdicts and counts', (t) => {
  const files = {
    'empty.test.ts': 'export {};\n', 'fail.test.ts': `${HEAD}test('no', () => { assert.equal(1, 2); });\n`,
    'code.test.ts': `${HEAD}test('ok', () => { assert.ok(true); });\nprocess.exitCode = 3;\n`,
    'late.test.ts': `${HEAD}test('ok', () => { assert.ok(true); });\nsetTimeout(() => { throw new Error('late'); }, 5);\n`,
    'skip.test.ts': `${HEAD}test.skip('later', () => { assert.ok(true); });\n`,
    'good.test.ts': `${HEAD}test('zone', () => { assert.equal(process.env['TZ'], 'UTC'); assert.ok(process.env['NODE_COMPILE_CACHE']); });\n`,
  };
  const warm = run(t, files, ['--trace=off']), cold = run(t, files, ['--trace=off', '--no-warm']);
  assert.deepEqual([warm.status, cold.status], [1, 1]);
  const verdict = (rows: readonly unknown[][]) => rows.map(([file, status]) => `${String(file)} ${String(status)}`);
  assert.deepEqual(verdict(warm.rows), verdict(cold.rows));
  assert.deepEqual(verdict(warm.rows).filter((x) => x.endsWith(' pass')), ['good.test.ts pass']);
});
