import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseJson, isRecord, field, NATIVE_TSC } from '../../contract/contract.api.ts';
import { KIT_ROOT, makeTmp } from '../../../test-support/support.ts';

test('type-aware lint against the typechecker on the same ten dropped awaits and ten controls', t => {
  const cwd = makeTmp(t, 'await-trial');
  const calls = [
    'save(1)', 'store.save(2)', 'save.call(null, 3)', 'alias(4)', 'Promise.resolve(5)',
    'Promise.all([save(6)])', 'save(7).then(() => 7)', '(async () => 8)()', 'runner(9)', 'Promise.resolve(save(10))',
  ];
  const lines = [
    'declare function save(n: number): Promise<void>',
    'declare const store: { save: typeof save }',
    'export async function run(runner: typeof save) {',
    '  const alias = save',
  ];
  const planted = new Set<number>();
  for (const call of calls) {
    lines.push('  await ' + call + ';', '  ' + call + ';');
    planted.add(lines.length);
  }
  writeFileSync(join(cwd, 'cases.ts'), lines.join('\n') + '\n}\n');
  const compilerOptions = { noEmit: true, strict: true, types: [], target: 'ES2023', skipLibCheck: true };
  writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions, files: ['cases.ts'] }));
  const env = { ...process.env, OXLINT_TSGOLINT_PATH: join(KIT_ROOT, 'node_modules/.bin/tsgolint') };
  const run = (tool: string, ...args: string[]) =>
    spawnSync(join(KIT_ROOT, tool), args, { cwd, env, encoding: 'utf8', timeout: 20_000 });
  const baseline = run(NATIVE_TSC, '--project', 'tsconfig.json', '--listFiles');
  assert.equal(baseline.status, 0, baseline.stdout.slice(0, 400) + baseline.stderr);
  assert.match(baseline.stdout, /cases\.ts/m);
  const lint = run('node_modules/.bin/oxlint', '-c', join(KIT_ROOT, 'packages/lint/oxlint.typeaware.json'), '--type-aware', '-f', 'json', 'cases.ts');
  assert.ok(lint.status === 0 || lint.status === 1, lint.stderr);
  assert.match(lint.stdout, /^\s*\{/, lint.stdout.slice(0, 250));
  const report = parseJson(lint.stdout);
  const diagnostics = field(report, 'diagnostics');
  assert.ok(Array.isArray(diagnostics));
  const flagged = new Set<number>();
  for (const finding of diagnostics as unknown[]) {
    assert.ok(isRecord(finding));
    assert.equal(finding['code'], 'typescript(no-floating-promises)', 'unrelated diagnostics invalidate the comparison');
    const labels = finding['labels'];
    assert.ok(Array.isArray(labels));
    const line = field(field(labels[0], 'span'), 'line');
    assert.equal(typeof line, 'number');
    flagged.add(Number(line));
  }
  const misses = [...planted].filter(line => !flagged.has(line)).length;
  const falsePositives = [...flagged].filter(line => !planted.has(line)).length;
  t.diagnostic('radar ' + JSON.stringify({ cases: calls.length, controls: calls.length, baseline: calls.length, misses, falsePositives }));
});
