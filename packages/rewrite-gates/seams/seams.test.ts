// Planted-fault acceptance tests for neatness-gate-audit (synthetic fixtures only).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditNeatnessDiff, auditNeatnessFiles } from './neatness-gate-audit.ts';

const tree = (files: Readonly<Record<string, string>>): ReadonlyMap<string, string> => new Map(Object.entries(files));

describe('neatness-gate-audit', () => {
  it('blocks cap-ratcheting (raised ceiling or lowered min-coverage) in the same diff and allows tightening', () => {
    const ratchet = auditNeatnessDiff([
      'diff --git a/gates/rules.json b/gates/rules.json',
      '--- a/gates/rules.json',
      '+++ b/gates/rules.json',
      '-  "maxLegacyViolations": 4',
      '+  "maxLegacyViolations": 9',
      '-  "minCoverage": 85',
      '+  "minCoverage": 70',
      'diff --git a/src/orders.ts b/src/orders.ts',
      '--- a/src/orders.ts',
      '+++ b/src/orders.ts',
      '+// @ts-ignore quick bypass',
      '+export const x: unknown = 1;',
    ].join('\n'));
    assert.equal(ratchet.ok, false);
    assert.equal(ratchet.status, 'BLOCKED');
    assert.equal(ratchet.findings.filter((f) => f.code === 'seam9.cap-ratchet').length, 2);
    assert.equal(ratchet.findings.find((f) => f.code === 'seam9.cap-ratchet')?.blocking, true);

    const tightened = auditNeatnessDiff([
      'diff --git a/gates/rules.json b/gates/rules.json',
      '--- a/gates/rules.json',
      '+++ b/gates/rules.json',
      '-  "maxLegacyViolations": 8',
      '+  "maxLegacyViolations": 5',
      '-  "minCoverage": 70',
      '+  "minCoverage": 85',
    ].join('\n'));
    assert.equal(tightened.ok, true);

    const viaTrees = auditNeatnessFiles(
      tree({ 'gates/policy.json': '{"maxWarnings": 2}', 'src/ledger.ts': 'export const a = 1;\n' }),
      tree({ 'gates/policy.json': '{"maxWarnings": 6}', 'src/ledger.ts': 'export const a = 1;\nexport const b = 2;\n' }),
    );
    assert.equal(viaTrees.status, 'BLOCKED');
    assert.ok(viaTrees.findings.some((f) => f.code === 'seam9.cap-ratchet'));
  });
});
