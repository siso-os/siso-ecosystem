// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnoseItem, diagnoseText, formatAudit, parseTimingLog, SPEED_AUDIT_SCHEMA, type AuditedItem } from './timing-rules.ts';

test('every timing diagnosis retains a remediation, evidence and a cost floor capped by elapsed time', () => {
  const source = [
    'siso-check.ts', 'spawnSync(1); execSync(2)', 'docker', 'cpSync(a,b,{recursive:true})',
    'git log; git rev-list', 'npm run lint', '--verify-live', 'sleep(1)', 'barrel-taint',
    'Cluster.start()', 'verifyTree()', '429 delay', 'crucible', '#!/usr/bin/env node',
  ].join('\n');
  const diagnoses = diagnoseText(source, 20);
  assert.equal(diagnoses.length, 14);
  for (const cause of diagnoses) {
    assert.match(cause.id, /^[A-Z_]+$/);
    assert.ok(cause.fix.length > 20, cause.id);
    assert.equal(cause.estFloorMs, 20);
    assert.match(cause.evidence, /^[12]x \(.+\)$/);
  }
  assert.equal(diagnoses[1]?.evidence, '2x (spawnSync(, execSync()');
  assert.equal(diagnoses[11]?.evidence, '1x (429 delay)');
  assert.equal(diagnoseText('docker postgres psql caddy chromium', 510)[0]?.evidence, '5x (docker, postgres, psql, caddy)');
  const sample = { id: 'absent', kind: 'check', exit: 0, ms: 80 } as const;
  assert.deepEqual(diagnoseItem('.', sample, 81), []);
  const fallback = diagnoseItem('.', sample, 80)[0];
  assert.equal(fallback?.evidence, '80ms with no obvious subprocess/infra marker');
  assert.equal(fallback?.estFloorMs, 80);
  assert.equal(diagnoseItem(import.meta.dirname, { ...sample, id: 'timing-rules.test.ts' }, 80)[0]?.id, 'NESTED_META_RUNNER');
  assert.equal(diagnoseItem('.', { ...sample, cmdText: 'docker' }, 80)[0]?.id, 'EXTERNAL_INFRA_BOOT');
});

test('formatter preserves bucket labels, limits, causes, totals, comparisons and budget messages', () => {
  const item: AuditedItem = { id: 'check', kind: 'cmd', ms: 1500, exit: 0, bucket: 'hot', pct: 90, cumPct: 90,
    causes: diagnoseText('docker', 1500), targetFloorMs: 500, potentialX: 3 };
  const row = { id: 'a', prevMs: 15, currMs: 30, deltaMs: 15, ratio: 2 };
  const report = {
    schema: SPEED_AUDIT_SCHEMA, repo: '.', version: '3', sha: 'abc', warnMs: 100, hotMs: 1000, totalMs: 1650,
    counts: { total: 4, hot: 1, slow: 1, fast: 2 },
    items: [item, { ...item, bucket: 'slow' }, { ...item, bucket: 'fast', causes: [] }, { ...item, exit: 1 }],
    diff: { prevVersion: '2', totalDeltaMs: 15, totalSpeedupX: 0.5, regressions: Array.from({ length: 6 }, () => row), speedups: [row] },
    budgetBreaches: [{ target: 'check', actualMs: 1500, limitMs: 1000 }],
    ratchetViolations: [{ field: 'cap', prev: 2, curr: null }],
  } as const;
  const text = formatAudit(report);
  assert.match(text, /^SPEED AUDIT 3@abc \| total=1650ms \| items=4 \(fast<100ms: 2, slow: 1, hot>=1000ms: 1\)/);
  assert.match(text, /\[HOT \].*90%.*cum.*90%.*check.*EXTERNAL_INFRA_BOOT\[1x \(docker\)\]/);
  assert.match(text, /cut ~3x \(floor ~500ms\): Move infra boot/);
  assert.match(text, /\[SLOW\][\s\S]*\[FAST\].*within budget[\s\S]*\[FAIL\]/);
  assert.doesNotMatch(formatAudit(report, 1), /\[SLOW\]/);
  assert.match(text, /DIFF vs 2: delta=15ms \(0.5x\) \| regressions=6 speedups=1/);
  assert.equal(text.match(/REGRESS a: 15ms -> 30ms \(2x\)/g)?.length, 5);
  assert.match(text, /SPEEDUP a: 15ms -> 30ms \(2x faster, 15ms\)/);
  assert.match(text, /BUDGET: FAIL \(1 breach\(es\)\)\n  BUDGET BREACH check: 1500ms > 1000ms/);
  assert.match(text, /RATCHET: FAIL \(1 loosened\)\n  RATCHET FAIL cap: 2 -> removed\n$/);
  assert.deepEqual(parseTimingLog('FAIL tests 10 ms\n9 ms file\nn/a'), [
    { id: 'tests', kind: 'check', exit: 1, ms: 10 }, { id: 'file', kind: 'test', exit: 0, ms: 9 },
  ]);
});
