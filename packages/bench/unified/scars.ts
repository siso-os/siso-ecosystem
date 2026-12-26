// SPDX-License-Identifier: MIT
// Scars dimension: validates SCARS.json guards, planted repros, and vaccine/planted test presence (never fakes 100 when absent).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Facts } from '../../code-grader/index.ts';
import { isRecord } from '../../contract/contract.api.ts';
import { clamp100, mkDim, mkFinding, mkHit, mkPartner, round2, safeParseJson, safeReadUtf8 } from './types.ts';
import type { BenchHit, DimensionFinding, DimensionScore } from './types.ts';

interface ScarAudit {
  readonly totalScars: number;
  readonly guardsExisting: number;
  readonly plantedRepros: number;
  readonly missingGuards: BenchHit[];
  readonly missingPlants: BenchHit[];
}

function inspectScarRows(root: string, scars: readonly unknown[]): ScarAudit {
  let guardsExisting = 0;
  let plantedRepros = 0;
  const missingGuards: BenchHit[] = [];
  const missingPlants: BenchHit[] = [];
  for (const item of scars) {
    if (!isRecord(item)) continue;
    const id = typeof item['id'] === 'string' ? item['id'] : 'SCAR';
    const guard = typeof item['machineGuard'] === 'string' ? item['machineGuard'] : '';
    if (guard !== '' && existsSync(join(root, guard))) guardsExisting += 1;
    else missingGuards.push(mkHit('SCARS.json', 1, `${id}: missing machineGuard ${guard || '(empty)'}`));
    const plant = item['plant'];
    const pFile = isRecord(plant) && typeof plant['file'] === 'string' ? plant['file'] : '';
    const pSearch = isRecord(plant) && typeof plant['search'] === 'string' ? plant['search'] : '';
    if (pFile !== '' && pSearch !== '' && existsSync(join(root, pFile))) plantedRepros += 1;
    else missingPlants.push(mkHit('SCARS.json', 1, `${id}: missing valid plant target`));
  }
  return { totalScars: scars.length, guardsExisting, plantedRepros, missingGuards, missingPlants };
}

function buildScarFindings(audit: ScarAudit): DimensionFinding[] {
  const findings: DimensionFinding[] = [];
  if (audit.totalScars === 0) {
    findings.push(mkFinding('scars:empty-ledger', 'medium', 'SCARS.json has 0 scars recorded.',
      'Record real production/audit incidents with machineGuard tests and plant definitions.', 1, 100, [mkHit('SCARS.json', 1, '0 scars')]));
  }
  if (audit.missingGuards.length > 0) {
    const p = round2((audit.missingGuards.length / Math.max(1, audit.totalScars)) * 45);
    findings.push(mkFinding('scars:missing-guard', 'high', `${audit.missingGuards.length}/${audit.totalScars} scar(s) lack an existing machineGuard test file.`,
      'Add or fix the machineGuard test path for each scar in SCARS.json.', audit.missingGuards.length, p, audit.missingGuards.slice(0, 5)));
  }
  if (audit.missingPlants.length > 0) {
    const p = round2((audit.missingPlants.length / Math.max(1, audit.totalScars)) * 35);
    findings.push(mkFinding('scars:missing-plant', 'medium',
      `${audit.missingPlants.length}/${audit.totalScars} scar(s) lack a verifiable plant mutation target.`,
      'Add plant { file, search, replace } so vaccine runners prove each guard actually fails on the bug.',
      audit.missingPlants.length, p, audit.missingPlants.slice(0, 5)));
  }
  return findings;
}

export function scoreScars(root: string, facts: Facts): DimensionScore {
  const scarsPath = join(root, 'SCARS.json');
  const vaccineTests = facts.tests.filter((t) => /vaccine|old-bugs|scar/i.test(t.rel));
  const plantedTests = facts.tests.filter((t) => /\bplanted\b/i.test(t.rel) || /\bplanted\b/i.test(t.noComments));
  const raw = safeReadUtf8(scarsPath);
  if (raw === null) {
    const p = mkPartner('scar-truthfulness', `UNMEASURED (0 SCARS.json, ${plantedTests.length} planted test file(s))`, false,
      'Add SCARS.json with machineGuard + plant entries to measure real regression catch rate.');
    const m = { hasScarsJson: false, totalScars: 0, guardsExisting: 0, plantedRepros: 0,
      vaccineTestFiles: vaccineTests.length, plantedTestFiles: plantedTests.length };
    return mkDim('scars', 'Scars, Vaccines & Planted-Bug Guards', 'UNMEASURED', null,
      `No SCARS.json found — UNMEASURED (never faked as 100); ${plantedTests.length} planted test file(s)`, p, [], m);
  }
  const parsed = safeParseJson(raw);
  if (!parsed.ok || !isRecord(parsed.value) || !Array.isArray(parsed.value['scars'])) {
    const detail = parsed.ok ? 'missing scars array' : parsed.error;
    const p = mkPartner('planted-bug-ratio', 'invalid SCARS.json', false, 'SCARS.json failed schema parsing.');
    const f = [mkFinding('scars:invalid-scars-json', 'high', 'SCARS.json exists but is not valid JSON with a scars array.',
      'Fix SCARS.json to match schema siso.scars/1 with a scars array.', 1, 100, [mkHit('SCARS.json', 1, detail)])];
    return mkDim('scars', 'Scars, Vaccines & Planted-Bug Guards', 'MEASURED', 0, 'SCARS.json is invalid (score 0)', p, f,
      { hasScarsJson: true, totalScars: 0, guardsExisting: 0, plantedRepros: 0 });
  }
  const audit = inspectScarRows(root, parsed.value['scars']);
  const findings = buildScarFindings(audit);
  const hasTests = vaccineTests.length > 0 || plantedTests.length > 0 ? 1 : 0;
  const score = audit.totalScars === 0 ? 0
    : clamp100((0.45 * (audit.guardsExisting / audit.totalScars) + 0.35 * (audit.plantedRepros / audit.totalScars) + 0.2 * hasTests) * 100);
  const partnerOk = audit.totalScars > 0 && audit.guardsExisting === audit.totalScars && audit.plantedRepros > 0;
  const p = mkPartner('planted-bug-ratio', `${audit.guardsExisting}/${audit.totalScars} guards, ${audit.plantedRepros}/${audit.totalScars} planted`,
    partnerOk, partnerOk ? 'All recorded scars have live guards and planted repros.' : 'Some scars are unguarded or missing planted repros.');
  const summary = `${audit.guardsExisting}/${audit.totalScars} guards exist, ${audit.plantedRepros}/${audit.totalScars} planted repros, `
    + `${plantedTests.length} planted test file(s)`;
  const m = { hasScarsJson: true, totalScars: audit.totalScars, guardsExisting: audit.guardsExisting, plantedRepros: audit.plantedRepros,
    vaccineTestFiles: vaccineTests.length, plantedTestFiles: plantedTests.length };
  return mkDim('scars', 'Scars, Vaccines & Planted-Bug Guards', 'MEASURED', score, summary, p, findings, m);
}
