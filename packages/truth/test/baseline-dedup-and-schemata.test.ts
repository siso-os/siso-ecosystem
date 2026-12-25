// Pure unit tests for Part A: clean-baseline composite keying, fail-closed cache codec,
// singleflight deduplication, and schemataSafety classification (zero CLI spawning / repo-tree reads).
// End-to-end siso-ach-mutate clean-baseline dedup & 0-false-green tests live in ach-mutate-perf.test.ts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import {
  BASELINE_CACHE_SCHEMA,
  BaselineDeduper,
  baselineKey,
  buildEnvDigest,
  normalizeBaselineCommand,
  readCachedBaseline,
  serializeCachedBaseline,
} from '../lib/baseline-dedup.ts';
import { canUseSchemata, schemataSafety } from '../lib/schemata-hook.ts';

function tmp(t: TestContext, label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `siso-bdedup-${label}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
}

describe('baseline-dedup: strict composite keying and fail-closed cache codec', () => {
  it('keys strictly on (schema, kind, canonicalCommand, treeDigest, envDigest, utcDay) and all env axes', () => {
    assert.equal(normalizeBaselineCommand('  node  --test   a.test.ts  '), 'node --test a.test.ts');
    const base = {
      nodeVersion: 'v22.24.0', arch: 'x64', platform: 'darwin',
      runnerSha: 'r1', envKey: ['TZ,UTC'], mode: 'auto', killPattern: null as string | null,
    };
    const envBase = buildEnvDigest(base);
    const envVariants = [
      envBase,
      buildEnvDigest({ ...base, nodeVersion: 'v22.25.0' }),
      buildEnvDigest({ ...base, arch: 'arm64' }),
      buildEnvDigest({ ...base, platform: 'linux' }),
      buildEnvDigest({ ...base, runnerSha: 'r2' }),
      buildEnvDigest({ ...base, envKey: ['SISO_FLAG,1', 'TZ,UTC'] }),
      buildEnvDigest({ ...base, mode: 'clone' }),
      buildEnvDigest({ ...base, killPattern: 'CUSTOM_FAIL' }),
    ];
    assert.equal(new Set(envVariants).size, 8, 'every EnvDigestInputs field changes buildEnvDigest');

    const k1 = baselineKey('baseline', 'node --test a.test.ts', 'treeA', envBase, '2026-12-25');
    const expectedHash = createHash('sha256')
      .update(JSON.stringify([BASELINE_CACHE_SCHEMA, 'baseline', 'node --test a.test.ts', 'treeA', envBase, '2026-12-25']))
      .digest('hex');
    assert.equal(k1, expectedHash, 'baselineKey includes BASELINE_CACHE_SCHEMA and exact canonical tuple');
    const kSame = baselineKey('baseline', '  node   --test  a.test.ts ', 'treeA', envBase, '2026-12-25');
    const kDiffTree = baselineKey('baseline', 'node --test a.test.ts', 'treeB', envBase, '2026-12-25');
    const kDiffEnv = baselineKey('baseline', 'node --test a.test.ts', 'treeA', envVariants[5] ?? '', '2026-12-25');
    const kDiffKind = baselineKey('pattern-green', 'node --test a.test.ts', 'treeA', envBase, '2026-12-25');
    const kDiffDay = baselineKey('baseline', 'node --test a.test.ts', 'treeA', envBase, '2026-12-26');
    assert.equal(k1, kSame, 'whitespace-equivalent commands share a key');
    assert.equal(new Set([k1, kDiffTree, kDiffEnv, kDiffKind, kDiffDay]).size, 5, 'every key axis is strict');
  });

  it('rejects missing, corrupt, non-green, or zero-test cache entries (fail closed)', (t) => {
    const dir = tmp(t, 'codec');
    const valid = join(dir, 'ok.json');
    writeFileSync(valid, serializeCachedBaseline({ tests: 3, durationMs: 42.6 }));
    assert.deepEqual(readCachedBaseline(valid), {
      schema: 'siso.ach-baseline/1', green: true, tests: 3, durationMs: 43,
    });
    const nullTests = join(dir, 'null-tests.json');
    writeFileSync(nullTests, serializeCachedBaseline({ tests: null, durationMs: -5 }));
    assert.deepEqual(readCachedBaseline(nullTests), {
      schema: 'siso.ach-baseline/1', green: true, tests: null, durationMs: 0,
    });
    const cases: readonly [string, string][] = [
      ['bad-json.json', '{not json'],
      ['red.json', JSON.stringify({ schema: 'siso.ach-baseline/1', green: false, tests: 3, durationMs: 10 })],
      ['zero-tests.json', JSON.stringify({ schema: 'siso.ach-baseline/1', green: true, tests: 0, durationMs: 10 })],
      ['wrong-schema.json', JSON.stringify({ schema: 'other/1', green: true, tests: 3, durationMs: 10 })],
      ['neg-ms.json', JSON.stringify({ schema: 'siso.ach-baseline/1', green: true, tests: 3, durationMs: -1 })],
    ];
    for (const [name, body] of cases) {
      const f = join(dir, name);
      writeFileSync(f, body);
      assert.equal(readCachedBaseline(f), null, name);
    }
    assert.equal(readCachedBaseline(join(dir, 'missing.json')), null);
  });

  it('coalesces duplicate concurrent clean-baseline calls via singleflight dedup', async () => {
    const deduper = new BaselineDeduper<string>();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let runs = 0;
    const go = (key: string): Promise<string> => deduper.run(key, async () => {
      runs++;
      await gate;
      return `ran:${key}`;
    });
    const p1 = go('k1');
    const p2 = go('k1');
    const p3 = go('k2');
    release();
    const out = [await p1, await p2, await p3];
    assert.deepEqual(out, ['ran:k1', 'ran:k1', 'ran:k2']);
    assert.equal(runs, 2);
    assert.deepEqual(deduper.stats(), { executed: 2, deduped: 1 });
  });
});

describe('schemataSafety: fail-closed read-only-fs classification', () => {
  it('classifies pure, read-only-fs (including comments & indirect fs helpers), write-fs, dot-out, and target-source-reading closures', (t) => {
    const repo = tmp(t, 'safety');
    put(repo, {
      'src/m.ts': 'export const VAL = 42;\nexport const dbl = (n: number): number => n * 2;\n',
      'src/fixture.json': '{"expected": 84}\n',
      'src/ro-helper.ts': [
        "import { readFileSync } from 'node:fs';",
        "export const expectedVal = (): number => {",
        "  const raw = readFileSync(new URL('./fixture.json', import.meta.url), 'utf8');",
        '  return (JSON.parse(raw) as { expected: number }).expected;',
        '};',
        '',
      ].join('\n'),
      'src/pure.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { dbl } from './m.ts';",
        "test('p', () => assert.equal(dbl(2), 4));",
        '',
      ].join('\n'),
      'src/ro-fs.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { dbl } from './m.ts';",
        '// comment mentioning writeFileSync and m.ts must be stripped',
        '/* block comment mentioning rmSync and src/m.ts must be stripped */',
        "const fx = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')) as { expected: number };",
        "test('ro', () => assert.equal(dbl(42), fx.expected));",
        '',
      ].join('\n'),
      'src/ro-indirect.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { dbl } from './m.ts';",
        "import { expectedVal } from './ro-helper.ts';",
        "test('checks m.ts via read-only helper without direct fs import', () => assert.equal(dbl(42), expectedVal()));",
        '',
      ].join('\n'),
      'src/write-fs.test.ts': [
        "import { test } from 'node:test';",
        "import { writeFileSync } from 'node:fs';",
        "import { dbl } from './m.ts';",
        "test('w', () => { writeFileSync('/dev/null', String(dbl(2))); });",
        '',
      ].join('\n'),
      'src/dot-out.test.ts': [
        "import { test } from 'node:test';",
        "import { existsSync } from 'node:fs';",
        "import { dbl } from './m.ts';",
        "test('o', () => { existsSync('.out/x'); dbl(2); });",
        '',
      ].join('\n'),
      'src/self-consistency.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { VAL } from './m.ts';",
        "test('runtime matches disk literal', () => {",
        "  const disk = Number(/VAL = (\\d+)/.exec(readFileSync(new URL('./m.ts', import.meta.url), 'utf8'))?.[1]);",
        "  assert.equal(VAL, disk);",
        '});',
        '',
      ].join('\n'),
    });

    assert.equal(schemataSafety(repo, 'src/readme.md', 'node --test src/pure.test.ts'), 'not-js-ts');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/pure.test.ts'), 'pure');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/ro-fs.test.ts'), 'read-only-fs');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/ro-indirect.test.ts'), 'read-only-fs');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/write-fs.test.ts'), 'fs-unsafe');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/dot-out.test.ts'), 'fs-unsafe');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/self-consistency.test.ts'), 'fs-unsafe');
    assert.equal(canUseSchemata(repo, 'src/m.ts', 'node --test src/ro-fs.test.ts', { allowFs: true, failClosed: true }), true);
    assert.equal(canUseSchemata(repo, 'src/m.ts', 'node --test src/ro-indirect.test.ts', { allowFs: true, failClosed: true }), true);
    assert.equal(canUseSchemata(repo, 'src/m.ts', 'node --test src/self-consistency.test.ts', { allowFs: true, failClosed: true }), false);
  });
});
