import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runVaccineSuite } from './index.ts';
import { runRepoVaccines } from './repo-vaccines.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('runVaccineSuite refuses empty theater: 0 vaccines returns ok=false', () => {
  const empty = runVaccineSuite([], {});
  assert.equal(empty.total, 0);
  assert.equal(empty.ok, false);
});

test('runRepoVaccines executes real SCARS.json + built-in vaccines on live repo', () => {
  const res = runRepoVaccines(REPO_ROOT);
  assert.equal(res.schema, 'siso.vaccines/1');
  assert.ok(res.total >= 7, `expected >= 7 repo vaccines, got ${res.total}`);
  assert.equal(res.selfTestsPassed, res.total);
  assert.equal(res.targetPassed, res.total);
  assert.equal(res.ok, true, JSON.stringify(res.rows));
});

test('runRepoVaccines fails closed on empty repo or missing machineGuard', (t) => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'siso-vac-empty-'));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  const emptyRes = runRepoVaccines(emptyDir);
  assert.equal(emptyRes.total, 0);
  assert.equal(emptyRes.ok, false);

  const missingGuard = mkdtempSync(join(tmpdir(), 'siso-vac-missing-'));
  t.after(() => rmSync(missingGuard, { recursive: true, force: true }));
  writeFileSync(
    join(missingGuard, 'SCARS.json'),
    JSON.stringify({
      schema: 'siso.scars/1',
      scars: [{ id: 'SCAR-999', title: 'Missing guard', machineGuard: 'packages/missing/guard.ts' }],
    }),
  );
  mkdirSync(join(missingGuard, 'packages'), { recursive: true });
  writeFileSync(join(missingGuard, 'BEDROCK-STATUS.json'), JSON.stringify({ howToUpdate: 'node bin/siso.ts route <task>' }));
  const res = runRepoVaccines(missingGuard);
  assert.equal(res.ok, false);
  assert.equal(res.selfTestsPassed, res.total);
  assert.ok(res.rows.some((r) => r.id === 'VAC-SCAR-999' && !r.targetPassed));
});
