// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditTestValue } from './index.ts';

test('syntax errors earn no credit while typed and ESM mutations run without warnings', t => {
  const repo = mkdtempSync(join(tmpdir(), 'fault-syntax-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  // Replacing the method name "return" with an early return produces invalid syntax.
  writeFileSync(join(repo, 'a.ts'), 'export const obj = { return () {} }; export const n: number = 1;');
  writeFileSync(join(repo, 'b.mjs'), 'export const enabled = true;');
  writeFileSync(join(repo, 'mixed.test.mjs'), `
    import { n } from './a.ts';
    import { enabled } from './b.mjs';
    import assert from 'node:assert/strict';
    assert.equal(n, 1);
    assert.ok(enabled);
  `);
  const warning = t.mock.method(process, 'emitWarning');
  const result = auditTestValue({ repo });
  assert.equal(Reflect.get(process, 'emitWarning'), warning);
  assert.equal(warning.mock.callCount(), 0);
  assert.deepEqual([result.injected, result.killed, result.tests[0]?.faultsCaught], [2, 2, 2]);
});

test('faults distinguish an arithmetic assertion from a tautology without touching the checkout', t => {
  const repo = mkdtempSync(join(tmpdir(), 'fault-case-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const source = 'export const inc = (n: number) => n + 1';
  writeFileSync(join(repo, 'math.ts'), source);
  writeFileSync(join(repo, 'real.test.ts'), "import { inc } from './math.ts'; import assert from 'node:assert/strict'; assert.equal(inc(1), 2)");
  writeFileSync(join(repo, 'useless.test.ts'), "import assert from 'node:assert/strict'; assert.equal(1, 1)");
  const result = auditTestValue({ repo });
  const real = result.tests.find(row => row.file === 'real.test.ts');
  assert.ok(real && real.faultsCaught > 0 && real.totalWallMs > 0 && real.faultsPerSec > 0);
  assert.deepEqual(result.zeroValueCandidates, ['useless.test.ts']);
  assert.equal(result.killRatePct, 100);
  assert.equal(readFileSync(join(repo, 'math.ts'), 'utf8'), source);
  writeFileSync(join(repo, 'real.test.ts'), 'throw new Error()');
  assert.throws(() => auditTestValue({ repo }), /Baseline test failed/);
});
