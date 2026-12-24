// Many guards in one process: a run may not see what the one before it left, and what cannot be trusted is not an answer.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { askInOne, settled } from './in-one.ts';
import type { Answer, Ask } from './in-one.ts';
import type { GuardCounts } from './repo-vaccines.ts';

const HEAD = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n";
const counts = (o: Partial<GuardCounts> = {}): GuardCounts => ({ tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0, cancelled: 0, fileFailed: false, ...o });
const answer = (id: string, red: string | null = null, c: GuardCounts | null = null): Answer => ({ id, counts: c, red });

test('a bug is caught by a named red beside a green guard; a guard that is red, skips or gave no answer settles nothing', () => {
  const guards = ['good', 'red', 'skips', 'silent'], plant = { file: 'a.ts', search: 'a', replace: 'b' };
  const asks: Ask[] = [...guards.map((guard) => ({ id: `as ${guard}`, guard })), ...guards.map((guard) => ({ id: `bug ${guard}`, guard, plant })),
    { id: 'unnoticed', guard: 'good', plant }, { id: 'unanswered', guard: 'good', plant }];
  const { clean, caught } = settled(asks, [answer('as good', null, counts()), answer('as red', null, counts({ pass: 0, fail: 1 })),
    answer('as skips', null, counts({ tests: 2, skipped: 1 })), answer('unnoticed'), ...guards.map((g) => answer(`bug ${g}`, 'the case'))]);
  assert.deepEqual([[...clean.keys()], [...caught]], [['good'], [['bug good', 'the case']]]);
});

// What one run can leave where the next would find it: a global, the environment, a built-in, a loaded module, the temp folder.
const TRACES = {
  global: ["Reflect.set(globalThis, 'left', 1)", "Reflect.has(globalThis, 'left')"],
  env: ["process.env.LEFT = '1'", 'process.env.LEFT !== undefined'],
  builtin: ["Reflect.set(Array.prototype, 'left', 1)", "'left' in []"],
  module: ['kept.left = 1', "'left' in kept"],
  tmp: ["writeFileSync(join(tmpdir(), 'left'), '1')", "existsSync(join(tmpdir(), 'left'))"],
} as const;
const FILES: Readonly<Record<string, string>> = {
  'kept.ts': 'export const kept: Record<string, number> = {};\n',
  'code.ts': "import { existsSync, writeFileSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\n"
    + "import { kept } from './kept.ts';\nexport const uses = [existsSync, writeFileSync, tmpdir, join, kept];\n"
    + 'export function price(): number {\n  // before\n  return 100;\n}\n',
  'price.test.ts': `${HEAD}import { price } from './code.ts';\ntest('the price', () => { assert.equal(price(), 100); });\n`,
  'reads.test.ts': `${HEAD}import { readFileSync } from 'node:fs';\n`
    + "test('reads its code', () => { assert.match(readFileSync('code.ts', 'utf8'), /return 100/); });\n",
  'throws.test.ts': `${HEAD}import { price } from './code.ts';\n\n`
    + "test('crashes', () => { if (price() !== 100) throw new Error('not an assertion'); assert.ok(true); });\n",
  'leaves.test.ts': `${HEAD}import { price } from './code.ts';\ntest('leaves', () => { if (price() !== 100) process.exit(0); assert.ok(true); });\n`,
  'hangs.test.ts': `${HEAD}import { price } from './code.ts';\ntest('hangs', () => { while (price() !== 100); assert.ok(true); });\n`,
  'thread.test.ts': `${HEAD}import { isMainThread, parentPort } from 'node:worker_threads';\n`
    + "test('no thread', () => { assert.deepEqual([isMainThread, parentPort], [true, null]); });\n",
  'writes.test.ts': `${HEAD}import { writeFileSync } from 'node:fs';\nimport { price } from './code.ts';\n`
    + "test('writes', () => { if (price() !== 100) writeFileSync('new.txt', ''); assert.equal(price(), 100); });\n",
};
const edit = (replace: string): NonNullable<Ask['plant']> => ({ file: 'code.ts', search: 'return 100;', replace });
const repo = mkdtempSync(join(tmpdir(), 'siso-in-one-test-'));
test.after(() => { rmSync(repo, { recursive: true, force: true }); });
for (const [name, body] of Object.entries(FILES)) { mkdirSync(dirname(join(repo, name)), { recursive: true }); writeFileSync(join(repo, name), body); }

test('what one bug leaves behind hides or shows nothing in the next, whichever comes first', () => {
  // The first bug is seen and leaves its trace; the second does harm only where it finds one, so alone its guard stays green.
  const asks = Object.entries(TRACES).flatMap(([name, [leave, find]]): Ask[] => {
    const leaves = { guard: 'price.test.ts', plant: edit(`${leave}; return 1;`) }, finds = { guard: 'price.test.ts', plant: edit(`return ${find} ? 1 : 100;`) };
    const hides = { guard: 'price.test.ts', plant: edit(`return ${find} ? 100 : 1;`) };
    return [{ id: `${name} 1 leaves`, ...leaves }, { id: `${name} 2 finds`, ...finds }, { id: `${name} 3 leaves`, ...leaves },
      { id: `${name} 4 hides`, ...hides }, { id: `${name} 5 leaves`, ...leaves }];
  });
  const said = askInOne(repo, [{ id: 'as it is', guard: 'price.test.ts' }, ...asks], 20_000, 1);
  assert.deepEqual(said.map((a) => [a.id, a.red]), [['as it is', null], ...asks.map(({ id }) => [id, id.endsWith('finds') ? null : 'the price'])]);
  assert.deepEqual(said[0]?.counts, counts());
});

test('only a failed assertion is a red; a run that ends itself, hangs or reads its own file shows nothing', () => {
  const wrong = edit('return 1;'), guards = ['reads', 'throws', 'leaves', 'hangs', 'thread'].map((n) => `${n}.test.ts`);
  const asks: Ask[] = [...guards.map((guard) => ({ id: `as ${guard}`, guard })), ...guards.map((guard) => ({ id: guard, guard, plant: wrong }))];
  const said = new Map(askInOne(repo, asks, 3000).map((a) => [a.id, a]));
  for (const guard of guards) assert.deepEqual(said.get(`as ${guard}`)?.counts, counts(), guard);
  assert.deepEqual(guards.map((g) => said.get(g)?.red), [null, null, undefined, undefined, null], 'an assertion, or no answer');
  assert.equal(readFileSync(join(repo, 'code.ts'), 'utf8'), FILES['code.ts'], 'the bug was never on the disk');
});

test('a run that changed the copy the others share takes every answer with it', () => {
  const asks: Ask[] = [{ id: 'as it is', guard: 'writes.test.ts' }, { id: 'bug', guard: 'writes.test.ts', plant: edit('return 1;') }];
  assert.deepEqual(askInOne(repo, asks, 20_000), []);
  assert.equal(askInOne(repo, asks.slice(0, 1), 20_000).length, 1);
});
