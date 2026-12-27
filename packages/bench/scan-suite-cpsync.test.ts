// SPDX-License-Identifier: MIT
// Planted-bug tests for S1-08: static recursive cpSync fixture-mount detector in scanSuite().
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { formatSuiteScan, scanSuite } from './scan-suite.ts';

const TMP = mkdtempSync(join(tmpdir(), 'siso-scan-cpsync-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

function makeSuiteRepo(name: string, tests: Readonly<Record<string, string>>): string {
  const repo = join(TMP, name);
  mkdirSync(join(repo, 'test'), { recursive: true });
  writeFileSync(
    join(repo, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', scripts: { test: 'node --test "test/*.test.ts"' } }),
  );
  for (const [rel, body] of Object.entries(tests)) {
    writeFileSync(join(repo, rel), body);
  }
  return repo;
}

test('scanSuite flags recursive cpSync and fs.cpSync fixture directory mounts with symlink/fastCloneLocal guidance', () => {
  const repo = makeSuiteRepo('bad-cpsync', {
    'test/direct-copy.test.ts': [
      "import { cpSync } from 'node:fs';",
      'export function mount(src: string, dst: string): void {',
      '  cpSync(src, dst, { recursive: true });',
      '}',
    ].join('\n') + '\n',
    'test/ns-copy.test.ts': [
      "import * as fs from 'node:fs';",
      "import { join } from 'node:path';",
      'export function mountNested(root: string, tmp: string): void {',
      "  fs.cpSync(join(root, 'fixtures'), join(tmp, 'fixtures'), { force: true, recursive: true });",
      '}',
    ].join('\n') + '\n',
    'test/clean-symlink.test.ts': [
      "import { symlinkSync } from 'node:fs';",
      "export function mountFast(src: string, dst: string): void { symlinkSync(src, dst, 'dir'); }",
    ].join('\n') + '\n',
  });

  const report = scanSuite(repo);
  const hit = report.findings.find((f) => f.id === 'RECURSIVE_TREE_COPY');
  assert.ok(hit, `expected RECURSIVE_TREE_COPY finding, got: ${report.findings.map((f) => f.id).join(', ')}`);
  assert.equal(hit.count, 2);
  assert.deepEqual([...hit.samples].toSorted(), ['test/direct-copy.test.ts', 'test/ns-copy.test.ts']);
  assert.match(hit.fix, /symlinkSync/);
  assert.match(hit.fix, /preserveSymlinks/);
  assert.match(hit.fix, /fastCloneLocal/);
  assert.match(formatSuiteScan(report), /RECURSIVE_TREE_COPY \(2\)/);
});

test('scanSuite does not flag clean symlinkSync mounts, single-file cpSync, comments, or string literals', () => {
  const repo = makeSuiteRepo('clean-symlink', {
    'test/symlink.test.ts': [
      "import { cpSync, symlinkSync } from 'node:fs';",
      '// Replaced slow cpSync(src, dst, { recursive: true }) with symlinkSync + preserveSymlinks: true.',
      "export const doc = 'cpSync(src, dst, { recursive: true })';",
      'export function mount(src: string, dst: string, singleA: string, singleB: string): void {',
      "  symlinkSync(src, dst, 'dir');",
      '  cpSync(singleA, singleB);',
      '  cpSync(singleA, singleB, { recursive: false });',
      '  const unrelated = { recursive: true };',
      '  void unrelated;',
      '}',
    ].join('\n') + '\n',
  });

  const report = scanSuite(repo);
  const hit = report.findings.find((f) => f.id === 'RECURSIVE_TREE_COPY');
  assert.equal(hit, undefined, `unexpected RECURSIVE_TREE_COPY finding on clean symlink fixture: ${JSON.stringify(hit)}`);
});
