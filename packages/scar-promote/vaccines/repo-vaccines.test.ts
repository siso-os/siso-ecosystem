import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRepoVaccines, runRepoVaccines, runScarGuardTests, scanRepoVaccineState } from './repo-vaccines.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

test('runRepoVaccines executes real SCARS.json + built-in vaccines on live repo', () => {
  const res = runRepoVaccines(REPO_ROOT);
  assert.equal(res.schema, 'bedrock.vaccines/1');
  assert.ok(res.total >= 7, `expected >= 7 repo vaccines, got ${res.total}`);
  assert.equal(res.selfTestsPassed, res.total);
  assert.equal(res.targetPassed, res.total);
  assert.equal(res.ok, true, JSON.stringify(res.rows));
});

async function withRepo(check: (repo: string) => void | Promise<void>): Promise<void> {
  const repo = mkdtempSync(join(tmpdir(), 'siso-vac-'));
  try { await check(repo); } finally { rmSync(repo, { recursive: true, force: true }); }
}

test('runRepoVaccines fails closed on empty repo or missing machineGuard', async () => {
  await withRepo((repo) => {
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

test('malformed guard paths cannot silently fall out of the executable guard set', async () => {
  await withRepo(async (repo) => {
    for (const machineGuard of ['a.test.ts ', 'a.test.ts\n', ' a.test.ts', 'a\tb.test.ts', 'a\rb.ts', 'a\nb.ts', 'a\0b.ts']) {
      const scars = [{ id: 'BAD', title: 'invalid path', machineGuard }];
      writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars }));
      const loaded = loadRepoVaccines(repo);
      assert.deepEqual([loaded.malformedScars, loaded.guardPaths], [1, []], JSON.stringify(machineGuard));
      const report = await runScarGuardTests(repo);
      assert.deepEqual([report.ok, report.guards, report.executed], [false, 1, 0]);
      assert.equal(report.rows[0]?.detail, 'malformed: scars[0] (BAD) has invalid machineGuard whitespace or control characters');
    }
    const scars = [{ id: 'OK', title: 'internal space', machineGuard: 'some dir/a.ts' }];
    writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars }));
    assert.deepEqual(loadRepoVaccines(repo).guardPaths, ['some dir/a.ts']);
    assert.equal((await runScarGuardTests(repo)).ok, true);
  });
});

function writeMinimalScarRepo(repo: string): void {
  mkdirSync(join(repo, 'guards'), { recursive: true });
  writeFileSync(join(repo, 'guards', 'g.ts'), 'export const ok = true;\n');
  const scars = [{ id: 'SCAR-1', title: 'sample guard', machineGuard: 'guards/g.ts' }];
  writeFileSync(join(repo, 'SCARS.json'), JSON.stringify({ schema: 'siso.scars/1', scars }));
}

test('VAC-STATUS-ROUTE-VALID enforces BEDROCK-STATUS.json on Bedrock repos and skips missing file on consumer repos', async () => {
  const validStatus = JSON.stringify({ howToUpdate: 'node bin/siso.ts route <task>' });

  // Bedrock repo (bin/siso.ts, no bedrock.pin): missing BEDROCK-STATUS.json must fail.
  await withRepo((repo) => {
    writeMinimalScarRepo(repo);
    mkdirSync(join(repo, 'bin'), { recursive: true });
    writeFileSync(join(repo, 'bin', 'siso.ts'), '// entrypoint\n');
    const state = scanRepoVaccineState(repo, ['guards/g.ts'], 1);
    assert.equal(state.isBedrockRepo, true);

    const missing = runRepoVaccines(repo);
    assert.equal(missing.ok, false);
    const missingRow = missing.rows.find((r) => r.id === 'VAC-STATUS-ROUTE-VALID');
    assert.deepEqual([missingRow?.selfTestPassed, missingRow?.targetPassed, missingRow?.detail], [true, false, 'BEDROCK-STATUS.json missing']);

    // Direct check with omitted isBedrockRepo must also fail closed.
    const vac = loadRepoVaccines(repo).vaccines.find((v) => v.id === 'VAC-STATUS-ROUTE-VALID');
    assert.ok(vac);
    assert.deepEqual(vac.check({ scarCount: 1, malformedScars: 0, guardBytes: {}, statusBytes: null, statusHowToUpdate: null }), {
      ok: false,
      detail: 'BEDROCK-STATUS.json missing',
    });

    // Valid BEDROCK-STATUS.json passes.
    writeFileSync(join(repo, 'BEDROCK-STATUS.json'), validStatus);
    assert.equal(runRepoVaccines(repo).ok, true);

    // Oversized BEDROCK-STATUS.json (>400B) fails.
    writeFileSync(join(repo, 'BEDROCK-STATUS.json'), JSON.stringify({ howToUpdate: 'node bin/siso.ts route <task>', pad: 'x'.repeat(400) }));
    const tooBig = runRepoVaccines(repo).rows.find((r) => r.id === 'VAC-STATUS-ROUTE-VALID');
    assert.equal(tooBig?.targetPassed, false);
    assert.match(tooBig?.detail ?? '', /> 400B$/);

    // Stale howToUpdate fails.
    writeFileSync(join(repo, 'BEDROCK-STATUS.json'), JSON.stringify({ howToUpdate: 'node bin/siso.ts ctx <task>' }));
    const stale = runRepoVaccines(repo).rows.find((r) => r.id === 'VAC-STATUS-ROUTE-VALID');
    assert.equal(stale?.targetPassed, false);
    assert.match(stale?.detail ?? '', /is stale$/);
  });

  // Consumer repo (SCARS.json + bedrock.pin, no bin/siso.ts, no BEDROCK-STATUS.json): passes.
  await withRepo((repo) => {
    writeMinimalScarRepo(repo);
    writeFileSync(join(repo, 'bedrock.pin'), '0'.repeat(40) + '\n');
    const state = scanRepoVaccineState(repo, ['guards/g.ts'], 1);
    assert.equal(state.isBedrockRepo, false);

    const vac = loadRepoVaccines(repo).vaccines.find((v) => v.id === 'VAC-STATUS-ROUTE-VALID');
    assert.ok(vac);
    assert.deepEqual(vac.check(state), { ok: true, detail: 'not bedrock repo' });

    const res = runRepoVaccines(repo);
    assert.equal(res.ok, true, JSON.stringify(res.rows));
    const statusRow = res.rows.find((r) => r.id === 'VAC-STATUS-ROUTE-VALID');
    assert.deepEqual([statusRow?.selfTestPassed, statusRow?.targetPassed], [true, true]);

    // Consumer repo that DOES ship BEDROCK-STATUS.json is still validated.
    writeFileSync(join(repo, 'BEDROCK-STATUS.json'), JSON.stringify({ howToUpdate: 'node bin/siso.ts ctx <task>' }));
    const invalid = runRepoVaccines(repo).rows.find((r) => r.id === 'VAC-STATUS-ROUTE-VALID');
    assert.equal(invalid?.targetPassed, false);
    assert.match(invalid?.detail ?? '', /is stale$/);
  });

  // Repo with both bin/siso.ts and bedrock.pin is treated as a consumer repo.
  await withRepo((repo) => {
    writeMinimalScarRepo(repo);
    mkdirSync(join(repo, 'bin'), { recursive: true });
    writeFileSync(join(repo, 'bin', 'siso.ts'), '// wrapper\n');
    writeFileSync(join(repo, 'bedrock.pin'), '0'.repeat(40) + '\n');
    assert.equal(scanRepoVaccineState(repo, ['guards/g.ts'], 1).isBedrockRepo, false);
    assert.equal(runRepoVaccines(repo).ok, true);
  });
});
