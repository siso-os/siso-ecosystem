// What needs the whole package loaded: the old bugs' guards beside this file load only the one file each of them guards.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isRecord, parseJson } from '../../contract/contract.api.ts';
import { multistreamVaccines } from './multistream-gate.ts';

const sample = multistreamVaccines[0]?.fixedFixture;
if (!sample) throw new Error('Missing multistream controls');

test('the public package exposes all six controls and the fast scar registry binds their tests', async () => {
  const door = await import('@siso/ecosystem/deploy');
  const report = door.runMultistreamGate(sample);
  assert.deepEqual([report.ok, report.rows.length], [true, 6]);
  assert.deepEqual(report.rows.map(r => r.id), multistreamVaccines.map(v => v.id));
  const ledger = parseJson(readFileSync(new URL('../../../SCARS.json', import.meta.url), 'utf8'));
  assert.ok(isRecord(ledger) && Array.isArray(ledger['scars']));
  const scars = ledger['scars'].filter(isRecord);
  for (const v of multistreamVaccines) {
    const rows = scars.filter(s => s['id'] === v.scarOrigin);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.['title'], v.invariant);
    assert.equal(rows[0]?.['fast'], true);
    assert.equal(rows[0]?.['machineGuard'], 'packages/scar-promote/vaccines/multistream-gate.test.ts');
    const broken = door.runMultistreamGate(v.brokenFixture);
    assert.deepEqual(broken.rows.filter(r => !r.targetPassed).map(r => r.id), [v.id]);
  }
});
