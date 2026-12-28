// Planted-fault acceptance tests for event-queue-coverage and neatness-gate-audit (synthetic fixtures only).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkEventQueueCoverage } from './event-queue-coverage.ts';
import { auditNeatnessDiff, auditNeatnessFiles } from './neatness-gate-audit.ts';

const tree = (files: Readonly<Record<string, string>>): ReadonlyMap<string, string> => new Map(Object.entries(files));
const codes = (findings: readonly { readonly code: string }[]): string[] => findings.map((f) => f.code).toSorted();

describe('event-queue-coverage', () => {
  it('catches orphan event literals, dropped legacy producer, and worker never started', () => {
    const current = tree({
      'src/orders.ts': `emit('order.created'); emit('ledger.unhandled');`,
      'src/invoices.ts': `subscribe('order.created'); subscribe('invoice.ghost');`,
      'src/worker_a.ts': `export function startAlphaWorker() { return 'worker_a'; }`,
    });
    const legacy = tree({ 'legacy/orders.ts': `emit('order.created'); emit('invoice.legacy_dispatched');` });
    const report = checkEventQueueCoverage(current, { legacyTree: legacy });
    assert.equal(report.status, 'BLOCKED');
    assert.deepEqual(codes(report.findings), ['legacy-producer-dropped', 'orphan-consumer', 'orphan-producer', 'worker-never-started']);
    assert.equal(report.findings.find((f) => f.code === 'legacy-producer-dropped')?.blocking, true);
    assert.equal(report.findings.find((f) => f.code === 'worker-never-started')?.blocking, true);

    const green = checkEventQueueCoverage(tree({
      'src/main.ts': `import { startAlphaWorker } from './worker_a.ts'; startAlphaWorker();`,
      'src/orders.ts': `emit('order.created');`,
      'src/invoices.ts': `subscribe('order.created');`,
      'src/worker_a.ts': `export function startAlphaWorker() { return 'worker_a'; }`,
    }));
    assert.equal(green.ok, true);
    assert.equal(green.status, 'PASS');
  });

  it('returns INCONCLUSIVE (not measured) when zero events and zero workers are found', () => {
    const empty = checkEventQueueCoverage(tree({ 'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n' }));
    assert.equal(empty.ok, false);
    assert.equal(empty.status, 'INCONCLUSIVE');
    assert.equal(empty.stats['producers'], 0);
    assert.equal(empty.stats['consumers'], 0);
    assert.equal(empty.stats['definedWorkers'], 0);
  });
});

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
