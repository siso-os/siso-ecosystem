import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditScars, EXIT_OK, EXIT_USAGE, formatScarAudit } from '../packages/compound/scar-to-rule.api.ts';

const REPO_ROOT = join(import.meta.dirname, '..');
const BIN = join(REPO_ROOT, 'bin/siso-scar-to-rule.ts');

test('auditScars classifies ast-grep, mistakes.ts, combined, missing-declared, and repo-local scars deterministically', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'siso-scar-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesDir = join(root, 'rules');
  const mistakesFile = join(root, 'mistakes.ts');
  const scarsPath = join(root, 'SCARS.json');
  mkdirSync(rulesDir, { recursive: true });
  writeFileSync(join(rulesDir, 'rule-a.yml'), 'id: rule-a\nlanguage: typescript\n# Guards SCAR-001 and SCAR-0080 (prefix check)\n');
  writeFileSync(join(rulesDir, 'rule-b.yml'), 'id: rule-b\nlanguage: typescript\n# Also guards SCAR-004\n');
  writeFileSync(
    mistakesFile,
    "export interface Mistake { readonly rule: 'no-time-limit' | 'never-starts'; }\n// Covers SCAR-002 and SCAR-004\n",
  );
  writeFileSync(scarsPath, JSON.stringify({
    schema: 'siso.scars/1',
    scars: [
      { id: 'SCAR-001', title: 'Matched by ast-grep mention', machineGuard: 'test/a.test.ts' },
      { id: 'SCAR-0010', title: 'Must not substring-match SCAR-001', machineGuard: 'test/a10.test.ts' },
      { id: 'SCAR-002', title: 'Matched by mistakes.ts mention', machineGuard: 'test/b.test.ts' },
      { id: 'SCAR-003', title: 'Matched by declared ast-grep rule', astGrepRule: 'rule-b', machineGuard: 'test/c.test.ts' },
      { id: 'SCAR-004', title: 'Matched by both', machineGuard: 'test/d.test.ts' },
      { id: 'SCAR-005', title: 'Dangling declared rule stays uncovered', rule: 'does-not-exist', machineGuard: 'packages/vaccines/x.test.ts' },
      { id: 'SCAR-006', title: 'Gates v2 local guard', machineGuard: 'packages/gates/v2/ci-physics.test.ts',
        plant: { file: 'packages/gates/v2/ci-physics.ts' } },
      { id: 'SCAR-007', title: 'Direct mistakes guard', machineGuard: 'packages/gates/mistakes.test.ts' },
    ],
  }));

  const report = auditScars({ scarsPath, rulesDir, mistakesFile });
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, EXIT_OK);
  assert.equal(report.audit, true);
  assert.equal(report.astGrepRuleCount, 2);
  assert.equal(report.mistakeRuleCount, 2);
  assert.equal(report.total, 8);
  assert.equal(report.covered, 5);
  assert.equal(report.astGrep, 3);
  assert.equal(report.mistakes, 3);
  assert.equal(report.uncovered, 3);
  assert.deepEqual(report.uncoveredIds, ['SCAR-0010', 'SCAR-005', 'SCAR-006']);

  const byId = new Map(report.scars.map((s) => [s.id, s]));
  assert.equal(byId.get('SCAR-001')?.coverage, 'ast-grep');
  assert.deepEqual(byId.get('SCAR-001')?.astGrepRules, ['rule-a']);
  assert.equal(byId.get('SCAR-0010')?.covered, false);
  assert.equal(byId.get('SCAR-002')?.coverage, 'mistakes');
  assert.equal(byId.get('SCAR-003')?.coverage, 'ast-grep');
  assert.deepEqual(byId.get('SCAR-003')?.astGrepRules, ['rule-b']);
  assert.equal(byId.get('SCAR-004')?.coverage, 'ast-grep+mistakes');
  assert.equal(byId.get('SCAR-005')?.localKind, 'vaccine');
  assert.deepEqual(byId.get('SCAR-005')?.missingDeclaredRules, ['does-not-exist']);
  assert.equal(byId.get('SCAR-006')?.localKind, 'gates-v2');
  assert.equal(byId.get('SCAR-007')?.coverage, 'mistakes');

  const text = formatScarAudit(report);
  assert.match(text, /scars: 8 total \| 5 cross-repo \(3 ast-grep, 3 mistakes\.ts\) \| 3 repo-local/);
  assert.match(text, /uncovered \(3\): SCAR-0010, SCAR-005, SCAR-006/);
  assert.match(text, /\[missing: does-not-exist\]/);
});

test('siso-scar-to-rule --audit CLI reports real repo SCARS.json in text and JSON and rejects missing files', (t) => {
  const jsonRun = spawnSync(process.execPath, [BIN, '--audit', '--json', '--repo', REPO_ROOT], { encoding: 'utf8' });
  assert.equal(jsonRun.status, EXIT_OK, jsonRun.stderr);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.audit, true);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.total, 37);
  assert.equal(parsed.covered + parsed.uncovered, parsed.total);
  assert.equal(parsed.uncoveredIds.length, parsed.uncovered);
  assert.ok(parsed.astGrepRuleCount >= 36);
  assert.ok(parsed.mistakeRuleCount >= 14);
  assert.equal(parsed.tokens, 0);
  assert.equal(parsed.costUsd, 0);

  const textRun = spawnSync(process.execPath, [BIN, '--audit', '--repo', REPO_ROOT], { encoding: 'utf8' });
  assert.equal(textRun.status, EXIT_OK, textRun.stderr);
  assert.match(textRun.stdout, /scars: 37 total \|/);
  assert.match(textRun.stdout, /uncovered \(\d+\):/);

  const root = mkdtempSync(join(tmpdir(), 'siso-scar-missing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const badRun = spawnSync(process.execPath, [BIN, '--audit', '--repo', root], { encoding: 'utf8' });
  assert.equal(badRun.status, EXIT_USAGE);
  assert.match(badRun.stderr, /SCARS\.json not found/);
});
