// SPDX-License-Identifier: MIT
// Scars dimension: validates SCARS.json guards, planted repros, and vaccine/planted test presence (never fakes 100 when absent).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Facts } from '../../code-grader/index.ts';
import { isRecord } from '../../contract/contract.api.ts';
import { clamp100, round2, safeParseJson } from './types.ts';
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
    if (guard !== '' && existsSync(join(root, guard))) {
      guardsExisting += 1;
    } else {
      missingGuards.push({ file: 'SCARS.json', line: 1, detail: `${id}: missing machineGuard ${guard || '(empty)'}` });
    }
    const plant = item['plant'];
    const pFile = isRecord(plant) && typeof plant['file'] === 'string' ? plant['file'] : '';
    const pSearch = isRecord(plant) && typeof plant['search'] === 'string' ? plant['search'] : '';
    if (pFile !== '' && pSearch !== '' && existsSync(join(root, pFile))) {
      plantedRepros += 1;
    } else {
      missingPlants.push({ file: 'SCARS.json', line: 1, detail: `${id}: missing valid plant target` });
    }
  }
  return { totalScars: scars.length, guardsExisting, plantedRepros, missingGuards, missingPlants };
}

function buildScarFindings(audit: ScarAudit): DimensionFinding[] {
  const findings: DimensionFinding[] = [];
  if (audit.totalScars === 0) {
    findings.push({
      id: 'scars:empty-ledger',
      severity: 'medium',
      message: 'SCARS.json has 0 scars recorded.',
      fix: 'Record real production/audit incidents with machineGuard tests and plant definitions.',
      count: 1,
      penalty: 100,
      samples: [{ file: 'SCARS.json', line: 1, detail: '0 scars' }],
    });
  }
  if (audit.missingGuards.length > 0) {
    findings.push({
      id: 'scars:missing-guard',
      severity: 'high',
      message: `${audit.missingGuards.length}/${audit.totalScars} scar(s) lack an existing machineGuard test file.`,
      fix: 'Add or fix the machineGuard test path for each scar in SCARS.json.',
      count: audit.missingGuards.length,
      penalty: round2((audit.missingGuards.length / Math.max(1, audit.totalScars)) * 45),
      samples: audit.missingGuards.slice(0, 5),
    });
  }
  if (audit.missingPlants.length > 0) {
    findings.push({
      id: 'scars:missing-plant',
      severity: 'medium',
      message: `${audit.missingPlants.length}/${audit.totalScars} scar(s) lack a verifiable plant mutation target.`,
      fix: 'Add plant { file, search, replace } so vaccine runners prove each guard actually fails on the bug.',
      count: audit.missingPlants.length,
      penalty: round2((audit.missingPlants.length / Math.max(1, audit.totalScars)) * 35),
      samples: audit.missingPlants.slice(0, 5),
    });
  }
  return findings;
}

function unmeasuredScars(vaccineCount: number, plantedCount: number): DimensionScore {
  return {
    id: 'scars',
    label: 'Scars, Vaccines & Planted-Bug Guards',
    status: 'UNMEASURED',
    score: null,
    summary: `No SCARS.json found — UNMEASURED (never faked as 100); ${plantedCount} planted test file(s)`,
    partner: {
      name: 'scar-truthfulness',
      value: `UNMEASURED (0 SCARS.json, ${plantedCount} planted test file(s))`,
      ok: false,
      detail: 'Add SCARS.json with machineGuard + plant entries to measure real regression catch rate.',
    },
    findings: [],
    metrics: {
      hasScarsJson: false,
      totalScars: 0,
      guardsExisting: 0,
      plantedRepros: 0,
      vaccineTestFiles: vaccineCount,
      plantedTestFiles: plantedCount,
    },
  };
}

function invalidScarsScore(detail: string): DimensionScore {
  return {
    id: 'scars',
    label: 'Scars, Vaccines & Planted-Bug Guards',
    status: 'MEASURED',
    score: 0,
    summary: 'SCARS.json is invalid (score 0)',
    partner: {
      name: 'planted-bug-ratio',
      value: 'invalid SCARS.json',
      ok: false,
      detail: 'SCARS.json failed schema parsing.',
    },
    findings: [{
      id: 'scars:invalid-scars-json',
      severity: 'high',
      message: 'SCARS.json exists but is not valid JSON with a scars array.',
      fix: 'Fix SCARS.json to match schema siso.scars/1 with a scars array.',
      count: 1,
      penalty: 100,
      samples: [{ file: 'SCARS.json', line: 1, detail }],
    }],
    metrics: { hasScarsJson: true, totalScars: 0, guardsExisting: 0, plantedRepros: 0 },
  };
}

export function scoreScars(root: string, facts: Facts): DimensionScore {
  const scarsPath = join(root, 'SCARS.json');
  const vaccineTests = facts.tests.filter((t) => /vaccine|old-bugs|scar/i.test(t.rel));
  const plantedTests = facts.tests.filter((t) => /\bplanted\b/i.test(t.rel) || /\bplanted\b/i.test(t.noComments));
  if (!existsSync(scarsPath)) return unmeasuredScars(vaccineTests.length, plantedTests.length);

  const parsed = safeParseJson(readFileSync(scarsPath, 'utf8'));
  if (!parsed.ok || !isRecord(parsed.value) || !Array.isArray(parsed.value['scars'])) {
    return invalidScarsScore(parsed.ok ? 'missing scars array' : parsed.error);
  }
  const audit = inspectScarRows(root, parsed.value['scars']);
  const findings = buildScarFindings(audit);
  const score = audit.totalScars === 0
    ? 0
    : clamp100(
      (0.45 * (audit.guardsExisting / audit.totalScars)
        + 0.35 * (audit.plantedRepros / audit.totalScars)
        + 0.2 * (vaccineTests.length > 0 || plantedTests.length > 0 ? 1 : 0))
        * 100,
    );
  const partnerOk = audit.totalScars > 0 && audit.guardsExisting === audit.totalScars && audit.plantedRepros > 0;

  return {
    id: 'scars',
    label: 'Scars, Vaccines & Planted-Bug Guards',
    status: 'MEASURED',
    score,
    summary: `${audit.guardsExisting}/${audit.totalScars} guards exist, ${audit.plantedRepros}/${audit.totalScars} planted repros, `
      + `${plantedTests.length} planted test file(s)`,
    partner: {
      name: 'planted-bug-ratio',
      value: `${audit.guardsExisting}/${audit.totalScars} guards, ${audit.plantedRepros}/${audit.totalScars} planted`,
      ok: partnerOk,
      detail: partnerOk ? 'All recorded scars have live guards and planted repros.' : 'Some scars are unguarded or missing planted repros.',
    },
    findings,
    metrics: {
      hasScarsJson: true,
      totalScars: audit.totalScars,
      guardsExisting: audit.guardsExisting,
      plantedRepros: audit.plantedRepros,
      vaccineTestFiles: vaccineTests.length,
      plantedTestFiles: plantedTests.length,
    },
  };
}
