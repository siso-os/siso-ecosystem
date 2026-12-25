import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put, runTs } from '../../../test-support/support.ts';
import { ARID_RULES, changedLines, learnArid, planMutants, toMutantRows } from '../lib/mutants-on-diff.ts';

const DIFF = [
  'diff --git a/src/pay.ts b/src/pay.ts',
  '--- a/src/pay.ts',
  '+++ b/src/pay.ts',
  '@@ -3,0 +4,9 @@ export function pay',
  "+import { x } from './x.ts';",
  '+// a comment',
  "+  logger.info({ id }, 'paying');",
  '+export const MAX_RETRIES = 3;',
  '+export type Amount = number;',
  '+  if (amount <= 0) return null;',
  '+  return;',
  '+  }',
  '+  const fee = amount + base;',
  '@@ -20 +29 @@',
  '-  return a',
  '+  return ok && ready;',
  'diff --git a/old.ts b/old.ts',
  '--- a/old.ts',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
].join('\n');

const SRC = 'line1\nline2\nline3\n  if (amount <= 0) return null;\n  const fee = amount + base;\n  return ok && ready;\n';

test('changedLines reads file and line numbers from -U0 hunks and skips deletions (pure)', () => {
  const lines = changedLines(DIFF);
  assert.equal(lines.length, 10);
  assert.deepEqual(lines[0], { file: 'src/pay.ts', line: 4, text: "import { x } from './x.ts';" });
  assert.deepEqual(lines.at(-1), { file: 'src/pay.ts', line: 29, text: '  return ok && ready;' });
});

test('arid lines are suppressed and tallied; one mutant per remaining line; the suppression table is the receipt (pure)', () => {
  const plan = planMutants(changedLines(DIFF), () => SRC);
  assert.deepEqual(plan.suppressed, { 'import-export': 1, 'blank-or-comment': 1, logging: 1, 'constant-definition': 1, 'type-declaration': 1, 'bare-return': 1, 'punctuation-only': 1 });
  assert.deepEqual(plan.mutants.map((m) => [m.line, m.operator, m.replace]), [
    [9, 'le-to-lt', '  if (amount < 0) return null;'],
    [12, 'plus-to-minus', '  const fee = amount - base;'],
    [29, 'and-to-or', '  return ok || ready;'],
  ]);
  assert.equal(new Set(plan.mutants.map((m) => m.line)).size, plan.mutants.length, 'one mutant per line');
  assert.ok(ARID_RULES.length >= 7);
});

test('caps per file and per diff hold; an ambiguous line is skipped, never guessed (pure)', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ file: `f${i % 3}.ts`, line: i + 1, text: `  x${i} = a${i} === b;` }));
  const src = (f: string): string => many.filter((l) => l.file === f).map((l) => l.text).join('\n');
  const plan = planMutants(many, src, { perFile: 3, perDiff: 7 });
  assert.equal(plan.mutants.length, 7);
  assert.equal(plan.capped, 5);
  for (const f of ['f0.ts', 'f1.ts', 'f2.ts']) assert.ok(plan.mutants.filter((m) => m.file === f).length <= 3);
  const twice = planMutants([{ file: 'a.ts', line: 1, text: 'x = a + b;' }], () => 'x = a + b;\nx = a + b;\n');
  assert.equal(twice.ambiguous, 1); assert.equal(twice.mutants.length, 0);
});

test('a "not useful" finding becomes an arid rule: the same line never wakes a reviewer again (pure)', () => {
  const line = { file: 'a.ts', line: 1, text: '  const ms = elapsed + 0;' };
  assert.equal(planMutants([line], () => line.text).mutants.length, 1);
  assert.equal(planMutants([line], () => line.text, { notUseful: ['const ms = elapsed + 0;'] }).suppressed['not-useful'], 1);
  const rules = learnArid(ARID_RULES, line.text, 'timing arithmetic, reviewed in the bench gate');
  const again = planMutants([{ ...line, text: '    const ms =  elapsed + 0;' }], () => '    const ms =  elapsed + 0;', { rules });
  assert.equal(again.mutants.length, 0);
  assert.equal(Object.keys(again.suppressed)[0]?.startsWith('learned-'), true);
  assert.deepEqual(toMutantRows(planMutants([line], () => line.text), 'inv.x', 'node --test t.ts')[0]?.['invariant'], 'inv.x');
});

test('end to end: a real git diff -> planned mutants -> siso-ach-mutate kills the one on the changed logic line', (t) => {
  const repo = makeTmp(t, 'mod-e2e');
  const git = (...a: string[]): void => { const r = spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  put(repo, {
    'fee.ts': 'export function fee(amount: number): number {\n  return 0;\n}\n',
    'fee.test.ts': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { fee } from './fee.ts';\ntest('fee', () => { assert.equal(fee(100), 2); assert.equal(fee(0), 0); });\n",
    'INVARIANTS.json': { invariants: [{ id: 'fee.positive-only', statement: 'a fee is charged only on a positive amount', harm: 2 }] },
  });
  git('init', '-q'); git('-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', 'add', '.'); git('-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', 'commit', '-qm', 'base');
  writeFileSync(join(repo, 'fee.ts'), "export function fee(amount: number): number {\n  console.log('fee', amount);\n  if (amount <= 0) return 0;\n  return 2;\n}\n");
  const planned = runTs('packages/truth/bin/siso-mutants-on-diff.ts', ['--repo', repo, '--base', 'HEAD', '--invariant', 'fee.positive-only', '--test', 'node --test fee.test.ts', '--out', join(repo, 'mutants.json')]);
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stderr, /1 planned; suppressed \{"logging":1\}/);
  const rows = (JSON.parse(readFileSync(join(repo, 'mutants.json'), 'utf8')) as { mutants: { search: string }[] }).mutants;
  assert.deepEqual(rows.map((r) => r.search), ['  if (amount <= 0) return 0;']);
  const ran = runTs('packages/truth/bin/siso-ach-mutate.ts', ['--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'mutants.json'), '--out', '-', '--json']);
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  assert.match(ran.stdout, /KILLED/);
});

test('siso-mutants-on-diff fails closed (exit 1) when mutants are capped unless --allow-cap is passed', (t) => {
  const repo = makeTmp(t, 'mod-cap');
  const git = (...a: string[]): void => {
    const r = spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  put(repo, { 'calc.ts': 'export const base = 0;\n' });
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', 'add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', 'commit', '-qm', 'base');
  const lines = Array.from({ length: 6 }, (_, i) => `export const v${i} = (n: number): number => n + ${i + 1};`).join('\n');
  writeFileSync(join(repo, 'calc.ts'), `export const base = 0;\n${lines}\n`);
  const baseArgs = [
    '--repo', repo, '--base', 'HEAD', '--invariant', 'calc.ok',
    '--test', 'node --test calc.test.ts', '--per-file', '2', '--per-diff', '10',
  ];
  const strict = runTs('packages/truth/bin/siso-mutants-on-diff.ts', baseArgs);
  assert.equal(strict.status, 1, `capped mutants must fail closed, got exit ${strict.status}: ${strict.stderr}`);
  assert.match(strict.stderr, /capped 4/);
  assert.match(strict.stderr, /--allow-cap/);
  const allowed = runTs('packages/truth/bin/siso-mutants-on-diff.ts', [...baseArgs, '--allow-cap']);
  assert.equal(allowed.status, 0, allowed.stderr);
});
