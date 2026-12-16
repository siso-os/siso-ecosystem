// Speed: a generated repo of 2,400 TypeScript files (with imports, tests and SQL) grades in under 5 seconds.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { after, test } from 'node:test';
import { removeRepo, writeRepo } from '../fixtures/repo.ts';
import { gradeRepo } from './index.ts';
import { timeBudget } from '../../../test-support/time-budget.ts';

const FILES = 2400;

function module(i: number): string {
  const body = Array.from({ length: 12 }, (_, k) =>
    `export function f${i}x${k}(a: number): number {\n  if (a > ${k}) return a - ${k};\n  return a + ${k};\n}`).join('\n\n');
  return `import { f${Math.max(0, i - 1)}x0 } from './m${Math.max(0, i - 1)}.ts';\n\nexport const base${i} = (): number => f${Math.max(0,
    i - 1)}x0(${i});\n\n${body}\n`;
}

const files: Record<string, string> = { 'tsconfig.json': '{ "compilerOptions": { "strict": true } }\n' };
for (let i = 0; i < FILES; i += 1) {
  const pkg = `packages/p${i % 24}`;
  files[`${pkg}/src/m${i}.ts`] = module(i);
  if (i % 8 === 0) files[`${pkg}/test/m${i}.test.ts`] = `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n`
    + `test('m${i}', () => {\n  assert.equal(1 + ${i}, ${i + 1});\n});\n`;
}
for (let i = 1; i <= 40; i += 1) files[`db/migrations/${String(i).padStart(4,
  '0')}_t${i}.sql`] = `CREATE TABLE t${i} (id bigint PRIMARY KEY, amount_minor bigint NOT NULL);\n`;
const root = writeRepo(files);
after(() => {
  removeRepo(root);
});

test(`grades ${FILES}+ TypeScript files in under 5 seconds`, (t) => {
  const t0 = performance.now();
  const r = gradeRepo(root);
  const ms = performance.now() - t0;
  assert.ok((r.counts['tsFiles'] ?? 0) >= FILES, `only ${r.counts['tsFiles'] ?? 0} TS files`);
  assert.equal(r.signals.length, 100);
  t.diagnostic(`graded ${r.counts['tsFiles'] ?? 0} TS files in ${Math.round(ms)} ms`);
  assert.ok(ms < timeBudget(5000), `took ${Math.round(ms)} ms`);
});
