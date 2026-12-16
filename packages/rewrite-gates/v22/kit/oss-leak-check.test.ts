// Proves the v2.2 lint pack is publishable as MIT open source. The pack's own leak checker carried its denylist as
// reversible text, so it was dropped on absorption; the repo scanner (SHA-256 denylist, plain text never ships) now
// guards every file the pack added: the gates slice here and the lint files under packages/lint.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { scanDirectory, scanText } from '../../oss-leak-scan.ts';
import { AST_GREP_OPT_IN_RULES, AST_GREP_RULES, OXLINT_CONFIGS } from './index.ts';

const packRoot = fileURLToPath(new URL('..', import.meta.url));
const lintRoot = fileURLToPath(new URL('../../../lint/', import.meta.url));

describe('v2.2 pack oss leak check', () => {
  test('the gates slice has zero leaks across every file', () => {
    const r = scanDirectory(packRoot);
    assert.ok((r.stats['files'] ?? 0) >= 15, `scanned ${String(r.stats['files'])} files`);
    assert.deepEqual(r.findings, []);
  });

  test('the v3 ast-grep rules, tests, snapshots and the v22 oxlint configs have zero leaks', () => {
    const dirs = ['ast-grep', 'ast-grep/rules', 'ast-grep/rule-tests', 'ast-grep/rule-tests/__snapshots__', 'ast-grep/opt-in',
      'ast-grep/opt-in/rules', 'ast-grep/opt-in/rule-tests', 'ast-grep/opt-in/rule-tests/__snapshots__'];
    const files = dirs
      .flatMap((d) => readdirSync(join(lintRoot, d)).filter((f) => /^(v3-|ast-grep-|sgconfig)/.test(f)).map((f) => `${d}/${f}`))
      .concat(['sgconfig.yml']);
    assert.equal(files.filter((f) => f.includes('/v3-')).length, (AST_GREP_RULES.length + AST_GREP_OPT_IN_RULES.length) * 3);
    assert.deepEqual(files.flatMap((f) => scanText(f, readFileSync(join(lintRoot, f), 'utf8'))), []);
    const ox = scanDirectory(join(lintRoot, 'oxlint-v22'));
    assert.ok((ox.stats['files'] ?? 0) >= OXLINT_CONFIGS.length + 4, `scanned ${String(ox.stats['files'])} files`);
    assert.deepEqual(ox.findings, []);
  });
});
