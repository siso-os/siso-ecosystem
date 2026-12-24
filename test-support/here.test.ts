import assert from 'node:assert/strict';
import { test } from 'node:test';
import { here } from './here.ts';

test('here: the exit code, and each output apart', async () => {
  const main = (argv: readonly string[]): number => {
    process.stdout.write(`${argv.join('+')}\n`);
    process.stdout.write('more');
    process.stderr.write('oops');
    return 3;
  };
  assert.deepEqual(await here(main, 'a', 'b'), { status: 3, stdout: 'a+b\nmore', stderr: 'oops' });
});

test('here: a write says that it went well, and bytes go on to whoever wrote them', async (t) => {
  const real = t.mock.method(process.stdout, 'write', () => false), answers: boolean[] = [];
  const { stdout } = await here(async () => {
    await Promise.resolve();
    answers.push(process.stdout.write('text'), process.stdout.write(Buffer.from('bytes')));
    return 0;
  });
  const seen = real.mock.calls.map((c) => String(c.arguments));
  real.mock.restore();
  assert.deepEqual({ stdout, answers, seen }, { stdout: 'text', answers: [true, false], seen: ['bytes'] });
});

test('here: a line that somebody else writes meanwhile is not the command\'s', async (t) => {
  const real = t.mock.method(process.stdout, 'write', () => true);
  let begin = (): void => {};
  const begun = new Promise<void>((done) => { begin = done; }), runner = begun.then(() => process.stdout.write('ok 1 - the case before this one\n'));
  const { stdout } = await here(async () => {
    process.stdout.write('PASS');
    begin();
    await runner;
    process.stdout.write(' run');
    return 0;
  });
  const seen = real.mock.calls.map((c) => String(c.arguments));
  real.mock.restore();
  assert.deepEqual({ stdout, seen }, { stdout: 'PASS run', seen: ['ok 1 - the case before this one\n'] });
});

test('here: the outputs are back afterwards, also when the command throws', async () => {
  const writes = (): unknown[] => [process.stdout, process.stderr].map((o): unknown => Reflect.get(o, 'write')), before = writes();
  await assert.rejects(here(() => { throw new Error('no'); }), /^Error: no$/);
  assert.deepEqual(writes(), before);
});
