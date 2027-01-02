import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { readPlants } from '../../vaccines/index.ts';
import { compileBugToScar } from './index.ts';

const PAY = 'export function pay(paid: boolean): string {\n  if (paid) return "nothing";\n  return "charged";\n}\n';
const BUG = {
  id: 'SCAR-900', title: 'A paid order is charged again: "twice"', targetFile: 'src/pay.ts', search: '  if (paid) return "nothing";\n', replace: '',
  guardTest: 'test/pay.test.ts', safeToDeleteWhen: 'The bank refuses a second charge.',
};

/** The guard as `node --test` runs it, beside a target with this text. */
function runs(t: TestContext, guard: string, target: string): { readonly ok: boolean; readonly said: string } {
  const root = mkdtempSync(join(tmpdir(), 'siso-bug-to-scar-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  for (const [file, text] of [[BUG.guardTest, guard], [BUG.targetFile, target]] as const) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', BUG.guardTest], { cwd: root, encoding: 'utf8', env: { PATH: process.env['PATH'] } });
  return { ok: r.status === 0, said: r.stdout };
}

describe('bug-to-scar: a bug becomes a row and a guard', () => {
  test('the row is what SCARS.json holds, and its texts keep their spaces', () => {
    const { row } = compileBugToScar({ ...BUG, id: ' SCAR-900 ', guardTest: ' test/pay.test.ts' }, PAY, ['SCAR-899']);
    assert.deepEqual(row, {
      id: 'SCAR-900', title: BUG.title, machineGuard: 'test/pay.test.ts', safeToDeleteWhen: BUG.safeToDeleteWhen,
      plant: { file: 'src/pay.ts', search: BUG.search, replace: '' },
    });
    assert.deepEqual(readPlants(JSON.stringify({ schema: 'siso.scars/1', scars: [row] })), [
      { key: 'SCAR-900', title: BUG.title, guard: 'test/pay.test.ts', plant: row.plant, problem: null },
    ]);
  });

  test('the fix may be the first thing in the file', () => {
    assert.equal(compileBugToScar({ ...BUG, search: 'export function', replace: 'function' }, PAY).row.plant.search, 'export function');
  });

  test('the guard runs: green on the fix, red with the bug back', (t) => {
    const { guard } = compileBugToScar(BUG, PAY);
    const fixed = runs(t, guard, PAY), broken = runs(t, guard, PAY.replace(BUG.search, ''));
    assert.deepEqual([fixed.ok, broken.ok], [true, false], fixed.said + broken.said);
    assert.match(fixed.said, /^ok 1 - SCAR-900: A paid order is charged again: "twice"$/m);
    assert.match(broken.said, /the bug is back/);
  });

  test('a bug that only added text around the fix is told by the added text', (t) => {
    const { guard } = compileBugToScar({ ...BUG, search: 'return "charged";', replace: 'return "charged"; // twice' }, PAY);
    assert.match(guard, /source\.includes\("return \\"charged\\"; \/\/ twice"\), false,/);
    assert.deepEqual([runs(t, guard, PAY).ok, runs(t, guard, PAY.replace('"charged";', '"charged"; // twice')).ok], [true, false]);
  });
});

test('bug-to-scar refuses a bug that could not be put back exactly', () => {
  const refusals: readonly (readonly [Readonly<Record<string, unknown>>, RegExp, string?])[] = [
    [{ search: 'if (payed)' }, /search is not in src\/pay\.ts$/],
    [{ search: 'return "' }, /search is in src\/pay\.ts more than once/],
    [{ search: 'aa', replace: 'b' }, /more than once/, 'x aaa'],
    [{ replace: BUG.search }, /search and replace are the same/],
    [{ search: 'b', replace: 'a b' }, /holds both texts with the bug and without it/, 'a b'],
    [{ search: 'ab', replace: 'b' }, /holds both texts/, 'aab'],
    [{ search: '' }, /plant needs file, search and replace/],
    [{ targetFile: '../pay.ts' }, /must be a plain path inside the repo/],
    [{ targetFile: 'src/pay.test.ts' }, /plant edits a test/],
    [{ guardTest: 'src/guard.ts' }, /machineGuard src\/guard\.ts is not a test/],
    [{ id: 'scar-1' }, /the id scar-1 must look like SCAR-043/],
    [{ id: 'SCAR-1000x' }, /must look like/],
    [{ id: 'SCAR-007' }, /SCAR-007 is taken/],
    [{ title: ' ' }, /title is empty/],
    [{ safeToDeleteWhen: undefined }, /safeToDeleteWhen is missing/],
    [{ replace: null }, /replace is missing/],
  ];
  for (const [change, why, source = PAY] of refusals) {
    assert.throws(() => compileBugToScar({ ...BUG, ...change }, source, ['SCAR-007']), (e: unknown) => e instanceof Error
      && e.message.startsWith('bug-to-scar: ') && why.test(e.message), JSON.stringify(change));
  }
  assert.throws(() => compileBugToScar(null, PAY), /bug-to-scar: id is missing/);
});

test('five rows of SCARS.json come out as they went in, and each guard tells the file as it is from the file with the bug', () => {
  const read = (file: string): string => readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
  const ledger = parseJson(read('SCARS.json')), scars = isRecord(ledger) && Array.isArray(ledger['scars']) ? ledger['scars'].filter(isRecord) : [];
  for (const id of ['SCAR-001', 'SCAR-003', 'SCAR-004', 'SCAR-005', 'SCAR-006']) {
    const old = scars.find((r) => r['id'] === id), plant = old?.['plant'];
    assert.ok(isRecord(plant) && typeof plant['file'] === 'string', id);
    const { file, search, replace } = plant, source = read(plant['file']), taken = scars.map((r) => String(r['id'])).filter((other) => other !== id);
    const bug = { ...old, targetFile: file, search, replace, guardTest: old?.['machineGuard'] };
    const { row, guard } = compileBugToScar(bug, source, taken);
    assert.deepEqual(row, old);
    assert.ok(guard.includes(`source.includes(${JSON.stringify(search)}), true,`), id);
    assert.equal(source.replace(String(search), () => String(replace)).includes(String(search)), false, id);
  }
});
