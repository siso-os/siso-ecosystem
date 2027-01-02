// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  OUTCOME_RECEIPT_SCHEMA,
  formatOutcomeReceiptLine,
  isRecord,
  parseJson,
  validateOutcomeReceipt,
} from '../packages/contract/contract.api.ts';
import { runBedrockSelfSuite } from '../packages/bench/arena/index.ts';
import { ORGANISM_STATUS_SCHEMA, checkOrganismLoops } from './siso-organism-check.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NOW_ISO = '2026-12-29T16:00:00Z';
const FRESH_ISO = '2026-12-29T15:30:00Z';
const STALE_ISO = '2026-12-01T00:00:00Z';

function writeFreshFourLoops(dir: string, arenaReceiptJson: string, ts = FRESH_ISO): void {
  // 1. knowledge_to_product (parts-graph / BOM)
  writeFileSync(join(dir, 'parts-graph.json'), JSON.stringify({
    schema: 'siso.parts-graph/1',
    ts,
    status: 'verified',
    parts_count: 12,
    bom_sha256: 'a'.repeat(64),
  }, null, 2) + '\n');

  // 2. proof_to_trust (real siso.arena-receipt/1)
  writeFileSync(join(dir, 'arena-bedrock-self.json'), arenaReceiptJson);

  // 3. factory_to_autonomy (real validated siso.outcome-receipt/1 JSONL)
  const outcome = validateOutcomeReceipt({
    schema: OUTCOME_RECEIPT_SCHEMA,
    ts,
    repo: 'siso-os/siso-ecosystem',
    head_sha: '0123456789abcdef',
    role: 'gate',
    verdict: 'pass',
    gate: 'verify-pr',
    duration_ms: 420,
    checks_passed: 10,
    checks_failed: 0,
  });
  if (!outcome.ok) throw new Error(outcome.error);
  writeFileSync(join(dir, 'outcomes.jsonl'), `${formatOutcomeReceiptLine(outcome.value)}\n`);

  // 4. production_to_memory (telemetry / fault-to-regression receipt)
  writeFileSync(join(dir, 'telemetry-scar.json'), JSON.stringify({
    schema: 'siso.fault-regression/1',
    ts,
    ok: true,
    scars_recorded: 1,
  }, null, 2) + '\n');
}

test('organism-check reports 0/4 MISSING on an empty receipts dir and fails --strict', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'organism-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const report = checkOrganismLoops({ receiptsDirs: [dir], nowIso: NOW_ISO });
  assert.equal(report.schema, ORGANISM_STATUS_SCHEMA);
  assert.equal(report.closedLoops, 0);
  assert.equal(report.totalLoops, 4);
  assert.equal(report.ok, false);
  assert.equal(report.loops.knowledge_to_product.status, 'MISSING');
  assert.equal(report.loops.proof_to_trust.status, 'MISSING');
  assert.equal(report.loops.factory_to_autonomy.status, 'MISSING');
  assert.equal(report.loops.production_to_memory.status, 'MISSING');

  const nonStrict = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso.ts'), 'organism-check', '--receipts-dir', dir, '--now', NOW_ISO],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(nonStrict.status, 0, nonStrict.stderr);
  const parsed = parseJson(nonStrict.stdout);
  assert.ok(isRecord(parsed));
  assert.equal(parsed['closedLoops'], 0);

  const strict = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso.ts'), 'organism-check', '--receipts-dir', dir, '--now', NOW_ISO, '--strict'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(strict.status, 1);
});

test('organism-check reports 4/4 VERIFIED with real fresh receipts and passes --strict', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'organism-full-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const arenaReceipt = await runBedrockSelfSuite({
    warmupRounds: 1,
    measuredRounds: 5,
    corpusMultiplier: 1,
    runOptions: { nowIso: FRESH_ISO },
  });
  writeFreshFourLoops(dir, `${JSON.stringify(arenaReceipt, null, 2)}\n`, FRESH_ISO);

  const report = checkOrganismLoops({ receiptsDirs: [dir], nowIso: NOW_ISO, maxAgeHours: 24 });
  assert.equal(report.schema, ORGANISM_STATUS_SCHEMA);
  assert.equal(report.closedLoops, 4);
  assert.equal(report.ok, true);
  assert.equal(report.loops.knowledge_to_product.status, 'VERIFIED');
  assert.equal(report.loops.proof_to_trust.status, 'VERIFIED');
  assert.equal(report.loops.factory_to_autonomy.status, 'VERIFIED');
  assert.equal(report.loops.production_to_memory.status, 'VERIFIED');

  const strict = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso.ts'), 'organism-check', '--receipts-dir', dir, '--now', NOW_ISO, '--max-age-hours', '24', '--strict'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(strict.status, 0, strict.stderr);
});

test('organism-check refuses stale and tampered receipts under --strict', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'organism-stale-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'nested'), { recursive: true });

  const arenaReceipt = await runBedrockSelfSuite({
    warmupRounds: 1,
    measuredRounds: 4,
    corpusMultiplier: 1,
    runOptions: { nowIso: STALE_ISO },
  });
  // Write all 4 loops with stale timestamps
  writeFreshFourLoops(dir, `${JSON.stringify(arenaReceipt, null, 2)}\n`, STALE_ISO);

  const staleReport = checkOrganismLoops({ receiptsDirs: [dir], nowIso: NOW_ISO, maxAgeHours: 48 });
  assert.equal(staleReport.closedLoops, 0);
  assert.equal(staleReport.ok, false);
  assert.equal(staleReport.loops.knowledge_to_product.status, 'STALE');
  assert.equal(staleReport.loops.proof_to_trust.status, 'STALE');
  assert.equal(staleReport.loops.factory_to_autonomy.status, 'STALE');
  assert.equal(staleReport.loops.production_to_memory.status, 'STALE');

  const strictStale = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'bin/siso.ts'), 'organism-check', '--receipts-dir', dir, '--now', NOW_ISO, '--max-age-hours', '48', '--strict'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(strictStale.status, 1);

  // Tampered arena receipt (fresh ts, invalid sha256) + failed outcome receipt must be rejected
  const tamperedDir = mkdtempSync(join(tmpdir(), 'organism-tampered-'));
  t.after(() => rmSync(tamperedDir, { recursive: true, force: true }));
  const badArena = { ...arenaReceipt, ts: FRESH_ISO }; // sha256 no longer matches ts!
  writeFileSync(join(tamperedDir, 'tampered-arena.json'), `${JSON.stringify(badArena, null, 2)}\n`);
  const failedOutcome = validateOutcomeReceipt({
    schema: OUTCOME_RECEIPT_SCHEMA,
    ts: FRESH_ISO,
    repo: 'siso-os/siso-ecosystem',
    head_sha: '0123456789abcdef',
    role: 'gate',
    verdict: 'fail',
    gate: 'verify-pr',
    duration_ms: 100,
    checks_passed: 0,
    checks_failed: 1,
  });
  assert.equal(failedOutcome.ok, true);
  if (failedOutcome.ok) {
    writeFileSync(join(tamperedDir, 'failed.jsonl'), `${formatOutcomeReceiptLine(failedOutcome.value)}\n`);
  }
  const tamperedReport = checkOrganismLoops({ receiptsDirs: [tamperedDir], nowIso: NOW_ISO });
  assert.equal(tamperedReport.closedLoops, 0);
  assert.equal(tamperedReport.loops.proof_to_trust.status, 'MISSING');
  assert.equal(tamperedReport.loops.proof_to_trust.rejected_count, 1);
  assert.equal(tamperedReport.loops.factory_to_autonomy.status, 'MISSING');
  assert.equal(tamperedReport.loops.factory_to_autonomy.rejected_count, 1);
});
