import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runVaccineSuite } from './index.ts';
import { loadRepoVaccines, runRepoVaccines, runScarGuardTests } from './repo-vaccines.ts';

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

function withRepo(check: (repo: string) => void): void {
  const repo = mkdtempSync(join(tmpdir(), 'siso-vac-'));
  try { check(repo); } finally { rmSync(repo, { recursive: true, force: true }); }
}

test('runRepoVaccines fails closed on empty repo or missing machineGuard', () => {
  withRepo((repo) => {
    const empty = runRepoVaccines(repo);
    assert.equal(empty.total, 0);
    assert.equal(empty.ok, false);

    const scars = [{ id: 'SCAR-999', title: 'Missing guard', machineGuard: 'packages/missing/guard.ts' }];
    writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars }));
    writeFileSync(join(repo, 'BEDROCK-STATUS.json'), JSON.stringify({ howToUpdate: 'node bin/siso.ts route <task>' }));
    const res = runRepoVaccines(repo);
    assert.equal(res.ok, false);
    assert.equal(res.selfTestsPassed, res.total);
    assert.ok(res.rows.some((r) => r.id === 'VAC-SCAR-999' && !r.targetPassed));
  });
});

test('malformed guard paths cannot silently fall out of the executable guard set', () => {
  withRepo((repo) => {
    for (const machineGuard of ['a.test.ts ', 'a.test.ts\n', ' a.test.ts', 'a\tb.test.ts', 'a\rb.ts', 'a\nb.ts', 'a\0b.ts']) {
      const scars = [{ id: 'BAD', title: 'invalid path', machineGuard }];
      writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars }));
      const loaded = loadRepoVaccines(repo);
      assert.deepEqual([loaded.malformedScars, loaded.guardPaths], [1, []], JSON.stringify(machineGuard));
      const report = runScarGuardTests(repo);
      assert.deepEqual([report.ok, report.guards, report.executed], [false, 1, 0]);
      assert.equal(report.rows[0]?.detail, 'malformed: scars[0] (BAD) has invalid machineGuard whitespace or control characters');
    }
    const scars = [{ id: 'OK', title: 'internal space', machineGuard: 'some dir/a.ts' }];
    writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars }));
    assert.deepEqual(loadRepoVaccines(repo).guardPaths, ['some dir/a.ts']);
    assert.equal(runScarGuardTests(repo).ok, true);
  });
});
