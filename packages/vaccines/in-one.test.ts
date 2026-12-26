// Many old bugs in one thread: a run may not see what the one before it left, and a thread that cannot be trusted names no bug at all.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { askInOne } from './index.ts';
import type { Ask } from './in-one.ts';

const HEAD = "import assert from 'node:assert/strict';\nimport test, { beforeEach } from 'node:test';\nimport { price, state } from './code.ts';\n";
const CODE = 'export const state: { left?: number } = {};\nexport function price(): number {\n  // here\n  return 2;\n}\n';
const FILES: Readonly<Record<string, string>> = {
  'code.ts': CODE,
  // Sees what another run would leave where only the check of the guard itself keeps it apart: a module, a hook, the temp folder.
  'price.test.ts': `${HEAD}import { readdirSync, writeFileSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\n`
    + 'let hooks = 0;\nbeforeEach(() => { hooks++; });\n'
    + "test('nothing is left from before', () => {\n  assert.deepEqual([state.left, hooks, readdirSync(tmpdir())], [undefined, 1, []]);\n"
    + "  state.left = 1; writeFileSync(join(tmpdir(), 'left'), '');\n});\ntest('the price is two', () => { assert.equal(price(), 2); });\n",
  'other.test.ts': `${HEAD}test('the other price', () => { assert.equal(price(), 2); });\n`,
  'throws.test.ts': `${HEAD}test('ends', () => { if (price() !== 2) throw new Error('not an assertion'); });\n`,
  'disk.test.ts': HEAD
    + "import { readFileSync } from 'node:fs';\ntest('reads the file', () => { assert.match(readFileSync('code.ts', 'utf8'), /return 2/); });\n",
  'skips.test.ts': `${HEAD}test('one', () => { assert.equal(price(), 2); });\ntest('two', { [['sk', 'ip'].join('')]: true }, () => {});\n`,
};
const repo = mkdtempSync(join(tmpdir(), 'siso-in-one-test-'));
test.after(() => { rmSync(repo, { recursive: true, force: true }); });
for (const [name, body] of Object.entries(FILES)) writeFileSync(join(repo, name), body);

const wrong = (id: string, guard: string, also = ''): Ask => ({ id, guard,
  plant: { file: 'code.ts', search: '  // here\n  return 2;', replace: `  ${also}\n  return 1;` },
});

test('each bug is named by the test that noticed it, whatever ran before it, in any order; the repo is not written', () => {
  const asks = [wrong('A', 'price.test.ts'), wrong('B', 'other.test.ts'), wrong('C', 'price.test.ts')];
  const red = { A: 'the price is two', B: 'the other price', C: 'the price is two' };
  for (const list of [asks, asks.toReversed()]) assert.deepEqual(askInOne(repo, list), { red, why: null });
  assert.equal(readFileSync(join(repo, 'code.ts'), 'utf8'), CODE);
});

test('only a failed assertion names a bug: one that throws, or that only a copy on disk would show, is left to be judged another way', () => {
  assert.deepEqual(askInOne(repo, [wrong('THROWS', 'throws.test.ts'), wrong('DISK', 'disk.test.ts'), wrong('B', 'other.test.ts')]),
    { red: { B: 'the other price' }, why: null });
});

const LEFT: Readonly<Record<string, readonly [bug: string, why: RegExp]>> = {
  'a global': ["Reflect.set(globalThis, 'left', 1);", /left \d+ left changed after its tests/],
  'a built-in object': ["Reflect.set(Array.prototype, 'left', 1);", /left \d+ left changed after its tests/],
  'a built-in function': ['Date.now = () => 1;', /left \d+ now changed after its tests/],
  'the environment': ["process.env['LEFT'] = '1';", /left the environment changed/],
  'the folder': ["process.chdir('..');", /left the folder it stands in changed/],
  'a listener': ["process.on('SIGUSR2', () => {});", /left \d+ _eventsCount changed/],
  'a timer': ['setInterval(() => {}, 1000);', /left what still runs changed/],
  'a file in the copy': ["process.getBuiltinModule('fs').writeFileSync('left.txt', '');", /changed the copy of the repo/],
  'no process': ['process.exit(0);', /ended the process/],
};
for (const [what, [bug, why]] of Object.entries(LEFT)) {
  test(`a bug that leaves ${what} takes every answer with it, those before it too`, () => {
    const said = askInOne(repo, [wrong('BEFORE', 'other.test.ts'), wrong('LEAVES', 'other.test.ts', bug), wrong('AFTER', 'price.test.ts')]);
    assert.deepEqual(said.red, {});
    assert.match(said.why ?? '', why);
  });
}

test('a bug that never returns is stopped, and a guard that skips a test without any bug answers for nothing', () => {
  const never = askInOne(repo, [wrong('B', 'other.test.ts'), wrong('NEVER', 'other.test.ts', 'for (;;);')], 3000);
  assert.deepEqual(never, { red: {}, why: 'the runs did not end in 3000 ms' });
  const skips = askInOne(repo, [wrong('B', 'other.test.ts'), wrong('SKIPS', 'skips.test.ts')]);
  assert.deepEqual(skips.red, {});
  assert.match(skips.why ?? '', /skips\.test\.ts was not green without a bug/);
});

test('a preview rejects invalid requests before loading guards', () => {
  const good = wrong('A', 'price.test.ts');
  assert.match(askInOne(repo, [good, good]).why ?? '', /twice/);
  assert.match(askInOne(repo, [wrong('B', '../outside.test.ts')]).why ?? '', /machineGuard/);
  assert.match(askInOne(repo, [{ ...good, plant: { ...good.plant, search: 'no such line' } }]).why ?? '', /not once/);
});

test('a run cannot write through the copy into the original file', () => {
  const write = "process.getBuiltinModule('fs').writeFileSync('code.ts', '');";
  const answer = askInOne(repo, [wrong('WRITE', 'other.test.ts', write)]);
  assert.deepEqual(answer.red, {});
  assert.ok(answer.why);
  assert.equal(readFileSync(join(repo, 'code.ts'), 'utf8'), CODE);
});
