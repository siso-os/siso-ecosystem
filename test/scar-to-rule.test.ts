import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditScars, EXIT_OK, EXIT_USAGE, formatScarAudit, main as scarMain, ScarUsageError } from '../packages/scar-promote/compound/scar-to-rule.api.ts';

const REPO_ROOT = join(import.meta.dirname, '..');
const BIN = join(REPO_ROOT, 'bin/siso-scar-to-rule.ts');

test('auditScars classifies ast-grep, mistakes.ts, combined, missing-declared, and repo-local scars deterministically', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'siso-scar-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesDir = join(root, 'rules');
  const mistakesFile = join(root, 'mistakes.ts');
  const scarsPath = join(root, 'SCARS.json');
  mkdirSync(rulesDir, { recursive: true });
  writeFileSync(join(rulesDir, 'rule-a.yml'), 'id: rule-a\nlanguage: typescript\n# Guards SCAR-001, SCAR+9, and SCAR-0080 (prefix check)\n');
  writeFileSync(join(rulesDir, 'rule-b.yml'), 'id: rule-b\nlanguage: typescript\n# Also guards SCAR-004\n');
  writeFileSync(join(rulesDir, 'no-id-rule.yml'), 'language: typescript\n# Guards SCAR-008\n');
  writeFileSync(join(rulesDir, 'README.md'), 'id: not-a-rule\n# Must be ignored\n');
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
      { id: 'SCAR-003', title: 'Matched by declared ast-grep rule', astGrepRule: ['rule-b', '   ', 42], machineGuard: 'test/c.test.ts' },
      { id: 'SCAR-004', title: 'Matched by both', machineGuard: 'test/d.test.ts' },
      { id: 'SCAR-005', title: 'Dangling declared rule stays uncovered', rule: 'does-not-exist', machineGuard: 'packages/scar-promote/vaccines/x.test.ts' },
      { id: 'SCAR-006', title: 'Gates v2 local guard', machineGuard: 'test/gates-local.test.ts',
        plant: { file: 'packages/gates/v2/ci-physics.ts' } },
      { id: 'SCAR-007', title: 'Direct mistakes guard', machineGuard: 'packages/gates/mistakes.test.ts' },
      { id: 'SCAR-008', title: 'Matched by filename-fallback rule id', machineGuard: 'test/no-id.test.ts' },
      { id: 'SCAR+9', title: 'Regex metacharacter id', machineGuard: 'test/meta.test.ts' },
      { id: 'SCAR-010', title: 'Matched by ast-grep machineGuard path', machineGuard: 'packages/lint/ast-grep/rules/rule-a.yml' },
      { id: 'SCAR-011', title: 'Unknown ast-grep machineGuard path stays uncovered', machineGuard: 'packages/lint/ast-grep/rules/missing.yml' },
      { id: 'SCAR-012', title: 'Wrong prefix sharing basename stays uncovered', machineGuard: 'test/rule-a.yml' },
    ],
  }));

  const report = auditScars({ scarsPath, rulesDir, mistakesFile });
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, EXIT_OK);
  assert.equal(report.audit, true);
  assert.equal(report.astGrepRuleCount, 3);
  assert.equal(report.mistakeRuleCount, 2);
  assert.equal(report.total, 13);
  assert.equal(report.covered, 8);
  assert.equal(report.astGrep, 6);
  assert.equal(report.mistakes, 3);
  assert.equal(report.uncovered, 5);
  assert.deepEqual(report.uncoveredIds, ['SCAR-0010', 'SCAR-005', 'SCAR-006', 'SCAR-011', 'SCAR-012']);

  const byId = new Map(report.scars.map((s) => [s.id, s]));
  assert.equal(byId.get('SCAR-001')?.title, 'Matched by ast-grep mention');
  assert.equal(byId.get('SCAR-001')?.plantFile, null);
  assert.equal(byId.get('SCAR-001')?.coverage, 'ast-grep');
  assert.deepEqual(byId.get('SCAR-001')?.astGrepRules, ['rule-a']);
  assert.equal(byId.get('SCAR-0010')?.covered, false);
  assert.equal(byId.get('SCAR-002')?.coverage, 'mistakes');
  assert.equal(byId.get('SCAR-003')?.coverage, 'ast-grep');
  assert.deepEqual(byId.get('SCAR-003')?.astGrepRules, ['rule-b']);
  assert.equal(byId.get('SCAR-004')?.coverage, 'ast-grep+mistakes');
  assert.equal(byId.get('SCAR-005')?.localKind, 'vaccine');
  assert.deepEqual(byId.get('SCAR-005')?.missingDeclaredRules, ['does-not-exist']);
  assert.equal(byId.get('SCAR-006')?.plantFile, 'packages/gates/v2/ci-physics.ts');
  assert.equal(byId.get('SCAR-006')?.localKind, 'gates-v2');
  assert.equal(byId.get('SCAR-007')?.coverage, 'mistakes');
  assert.deepEqual(byId.get('SCAR-008')?.astGrepRules, ['no-id-rule']);
  assert.deepEqual(byId.get('SCAR+9')?.astGrepRules, ['rule-a']);
  assert.equal(byId.get('SCAR-010')?.coverage, 'ast-grep');
  assert.deepEqual(byId.get('SCAR-010')?.astGrepRules, ['rule-a']);
  assert.equal(byId.get('SCAR-011')?.covered, false);
  assert.deepEqual(byId.get('SCAR-011')?.astGrepRules, []);
  assert.equal(byId.get('SCAR-012')?.covered, false);
  assert.deepEqual(byId.get('SCAR-012')?.astGrepRules, []);

  const text = formatScarAudit(report);
  assert.ok(text.startsWith(`scar-to-rule audit (${scarsPath})\n`));
  assert.match(text, /^rules: 3 ast-grep, 2 mistakes\.ts$/m);
  assert.match(text, /scars: 13 total \| 8 cross-repo \(6 ast-grep, 3 mistakes\.ts\) \| 5 repo-local/);
  assert.match(text, /uncovered \(5\): SCAR-0010, SCAR-005, SCAR-006, SCAR-011, SCAR-012/);
  assert.match(text, /\[missing: does-not-exist\]/);
  const scar001Line = text.split('\n').find((line) => line.startsWith('- SCAR-001 ')) ?? '';
  assert.doesNotMatch(scar001Line, /\[missing:/);
});

test('siso-scar-to-rule --audit CLI reports real repo SCARS.json in text and JSON and rejects missing files', (t) => {
  const jsonRun = spawnSync(process.execPath, [BIN, '--audit', '--json', '--repo', REPO_ROOT], { encoding: 'utf8' });
  assert.equal(jsonRun.status, EXIT_OK, jsonRun.stderr);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.audit, true);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.total, 48);
  assert.equal(parsed.covered + parsed.uncovered, parsed.total);
  assert.equal(parsed.uncoveredIds.length, parsed.uncovered);
  assert.ok(parsed.astGrepRuleCount >= 36);
  assert.ok(parsed.mistakeRuleCount >= 14);
  assert.equal(parsed.tokens, 0);
  assert.equal(parsed.costUsd, 0);

  const textRun = spawnSync(process.execPath, [BIN, '--audit', '--repo', REPO_ROOT], { encoding: 'utf8' });
  assert.equal(textRun.status, EXIT_OK, textRun.stderr);
  assert.match(textRun.stdout, /scars: 48 total \|/);
  assert.match(textRun.stdout, /uncovered \(\d+\):/);

  const root = mkdtempSync(join(tmpdir(), 'siso-scar-missing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const badRun = spawnSync(process.execPath, [BIN, '--audit', '--repo', root], { encoding: 'utf8' });
  assert.equal(badRun.status, EXIT_USAGE);
  assert.match(badRun.stderr, /SCARS\.json not found/);
});

test('auditScars resolves kit and repo defaults, handles explicit CLI flags, and rejects malformed SCARS.json', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'siso-scar-defaults-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Default fallback from an empty cwd resolves KIT_ROOT/SCARS.json.
  const emptyCwd = join(root, 'empty-cwd');
  mkdirSync(emptyCwd, { recursive: true });
  const prevCwd = process.cwd();
  try {
    process.chdir(emptyCwd);
    const fromKit = auditScars();
    assert.equal(fromKit.scarsPath, join(REPO_ROOT, 'SCARS.json'));
    assert.equal(fromKit.total, 48);
    assert.ok(fromKit.astGrepRuleCount >= 36);
    assert.ok(fromKit.mistakeRuleCount >= 14);
  } finally {
    process.chdir(prevCwd);
  }

  // 2. --repo prefers repo-local rules directory and mistakes.ts over KIT_ROOT.
  const repoDir = join(root, 'repo');
  const rulesDir = join(repoDir, 'packages/lint/ast-grep/rules');
  const mistakesFile = join(repoDir, 'packages/gates/mistakes.ts');
  const scarsPath = join(repoDir, 'SCARS.json');
  mkdirSync(rulesDir, { recursive: true });
  mkdirSync(join(repoDir, 'packages/gates'), { recursive: true });
  writeFileSync(join(rulesDir, 'local-only.yml'), 'id: local-only\nlanguage: typescript\n');
  writeFileSync(mistakesFile, "export interface Mistake { readonly rule: 'only-one'; }\n");
  writeFileSync(scarsPath, JSON.stringify({
    scars: [{ id: 'SCAR-L1', title: 'Local scar', machineGuard: 'test/l1.test.ts' }],
  }));
  const fromRepo = auditScars({ repo: repoDir });
  assert.equal(fromRepo.rulesDir, rulesDir);
  assert.equal(fromRepo.mistakesFile, mistakesFile);
  assert.equal(fromRepo.astGrepRuleCount, 1);
  assert.equal(fromRepo.mistakeRuleCount, 1);
  assert.equal(fromRepo.total, 1);

  // 3. Direct main(['--audit', '--json', --scars, --rules-dir, --mistakes-file]) forwards all three overrides.
  let captured = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string | Uint8Array): boolean => { captured += String(chunk); return true; };
  try {
    const code = scarMain(['--audit', '--json', '--scars', scarsPath, '--rules-dir', rulesDir, '--mistakes-file', mistakesFile]);
    assert.equal(code, EXIT_OK);
  } finally {
    process.stdout.write = origWrite;
  }
  const parsed = JSON.parse(captured);
  assert.equal(parsed.scarsPath, scarsPath);
  assert.equal(parsed.rulesDir, rulesDir);
  assert.equal(parsed.mistakesFile, mistakesFile);
  assert.equal(parsed.astGrepRuleCount, 1);
  assert.equal(parsed.mistakeRuleCount, 1);

  // 4. Malformed JSON, missing scars array, and invalid scar entry at index 0 fail with ScarUsageError.
  const badJson = join(root, 'bad.json');
  writeFileSync(badJson, '{not-json');
  assert.throws(
    () => auditScars({ scarsPath: badJson, rulesDir, mistakesFile }),
    (err: unknown) => err instanceof ScarUsageError && /Invalid JSON/.test(err.message),
  );
  const noArray = join(root, 'no-array.json');
  writeFileSync(noArray, '{}');
  assert.throws(
    () => auditScars({ scarsPath: noArray, rulesDir, mistakesFile }),
    (err: unknown) => err instanceof ScarUsageError && /must be an object with a "scars" array/.test(err.message),
  );
  const badEntry = join(root, 'bad-entry.json');
  writeFileSync(badEntry, JSON.stringify({ scars: [{ title: 'missing id' }] }));
  assert.throws(
    () => auditScars({ scarsPath: badEntry, rulesDir, mistakesFile }),
    (err: unknown) => err instanceof ScarUsageError && /scars\[0\] must be an object with a non-empty string "id"/.test(err.message),
  );
});
