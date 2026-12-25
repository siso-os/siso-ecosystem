// Tests for Part A: clean-baseline deduplication (in-batch + same-tree cache, fail-closed on edits & planted
// red baselines) and fail-closed schemata widening ({ allowFs: true } read-only-fs safety with 0 false greens).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BaselineDeduper,
  baselineKey,
  buildEnvDigest,
  normalizeBaselineCommand,
  readCachedBaseline,
  serializeCachedBaseline,
} from '../lib/baseline-dedup.ts';
import { canUseSchemata, schemataSafety } from '../lib/schemata-hook.ts';
import { call } from './ach-call.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-ach-mutate.ts');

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

type Ledger = {
  readonly K: readonly string[];
  readonly error: readonly string[];
  readonly survived: readonly string[];
  readonly mutants: readonly { readonly id: string; readonly status: string; readonly reason: string }[];
  readonly clean?: { readonly runs: readonly { readonly test: string; readonly harnessOk: boolean }[] };
};

async function runAch(
  repo: string,
  env: Record<string, string>,
  ...extra: string[]
): Promise<{ readonly status: number | null; readonly ledger: Ledger; readonly stderr: string }> {
  const r = await call(CLI, env, [
    '--repo', repo,
    '--invariants', join(repo, 'INVARIANTS.json'),
    '--mutants', join(repo, 'mutants.json'),
    '--out', '-',
    '--json',
    ...extra,
  ]);
  return { status: r.status, ledger: JSON.parse(r.stdout) as Ledger, stderr: r.stderr };
}

describe('baseline-dedup: strict composite keying and fail-closed cache codec', () => {
  it('keys strictly on (kind, canonicalCommand, treeDigest, envDigest, utcDay)', () => {
    assert.equal(normalizeBaselineCommand('  node  --test   a.test.ts  '), 'node --test a.test.ts');
    const env1 = buildEnvDigest({
      nodeVersion: 'v22.24.0', arch: 'x64', platform: 'darwin',
      runnerSha: 'r1', envKey: ['TZ,UTC'], mode: 'auto', killPattern: null,
    });
    const env2 = buildEnvDigest({
      nodeVersion: 'v22.24.0', arch: 'x64', platform: 'darwin',
      runnerSha: 'r1', envKey: ['SISO_FLAG,1', 'TZ,UTC'], mode: 'auto', killPattern: null,
    });
    const k1 = baselineKey('baseline', 'node --test a.test.ts', 'treeA', env1, '2026-12-25');
    const kSame = baselineKey('baseline', '  node   --test  a.test.ts ', 'treeA', env1, '2026-12-25');
    const kDiffTree = baselineKey('baseline', 'node --test a.test.ts', 'treeB', env1, '2026-12-25');
    const kDiffEnv = baselineKey('baseline', 'node --test a.test.ts', 'treeA', env2, '2026-12-25');
    const kDiffKind = baselineKey('pattern-green', 'node --test a.test.ts', 'treeA', env1, '2026-12-25');
    const kDiffDay = baselineKey('baseline', 'node --test a.test.ts', 'treeA', env1, '2026-12-26');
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

describe('siso-ach-mutate: clean-baseline dedup, edit invalidation, and planted baseline failure', () => {
  it('deduplicates clean baselines within a batch and across same-tree runs, and breaks immediately on planted failure', async (t) => {
    const repo = tmp(t, 'repo');
    const iso = tmp(t, 'iso');
    const cache = tmp(t, 'cache');
    const log = join(tmp(t, 'log'), 'runs.log');
    writeFileSync(log, '');
    const src = 'export const add = (a: number, b: number): number => a + b;\nexport const sub = (a: number, b: number): number => a - b;\n';
    const testBody = [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { appendFileSync } from 'node:fs';",
      "import { add, sub } from './m.ts';",
      "appendFileSync(process.env['RUN_LOG'] ?? '/dev/null', `${process.env['SISO_ACH_MUTANT_ID'] ?? 'base'}\\n`);",
      "test('math', () => { assert.equal(add(2, 3), 5); assert.equal(sub(5, 2), 3); });",
      '',
    ].join('\n');
    put(repo, {
      'src/m.ts': src,
      'src/m.test.ts': testBody,
      'INVARIANTS.json': JSON.stringify({ invariants: [{ id: 'm.math', module: 'm', statement: 'add and sub', harm: 2 }] }),
      'mutants.json': JSON.stringify({
        mutants: [
          { id: 'D1', invariant: 'm.math', file: 'src/m.ts', search: 'a + b', replace: 'a - b', test: 'node --test src/m.test.ts', tier: 'unit' },
          // Extra whitespace in command: must deduplicate to the exact same clean baseline in-batch.
          { id: 'D2', invariant: 'm.math', file: 'src/m.ts', search: 'a - b', replace: 'a + b', test: 'node  --test   src/m.test.ts', tier: 'unit' },
        ],
      }),
    });
    const env = { RUN_LOG: log, TMPDIR: iso };

    // 1. In-batch dedup: D1 and D2 share whitespace-equivalent commands -> clean baseline runs ONCE (even with --no-cache).
    const inBatch = await runAch(repo, env, '--no-cache', '--jobs', '1');
    assert.equal(inBatch.status, 0, inBatch.stderr);
    assert.deepEqual(inBatch.ledger.K, ['D1', 'D2']);
    const batchLines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.equal(batchLines.filter((l) => l === 'base').length, 1, `expected 1 clean baseline, got ${batchLines.join(',')}`);

    // 2. Same-tree persistent baseline cache: run D1 first (1 baseline), then D2 (0 baselines — replayed!).
    writeFileSync(log, '');
    const run1 = await runAch(repo, env, '--cache-dir', cache, '--only', 'D1', '--jobs', '1');
    assert.equal(run1.status, 0, run1.stderr);
    assert.equal(readFileSync(log, 'utf8').split('\n').filter((l) => l === 'base').length, 1);

    writeFileSync(log, '');
    const run2 = await runAch(repo, env, '--cache-dir', cache, '--only', 'D2', '--jobs', '1');
    assert.equal(run2.status, 0, run2.stderr);
    assert.deepEqual(run2.ledger.K, ['D2']);
    assert.equal(readFileSync(log, 'utf8').split('\n').filter((l) => l === 'base').length, 0, 'same-tree baseline replayed without re-running');
    assert.deepEqual(run2.ledger.clean?.runs ?? [], [], 'replayed baseline never claims a fresh clean run');

    // 3. Env change invalidates baseline cache strictly.
    writeFileSync(log, '');
    const runEnv = await runAch(repo, { ...env, SISO_ENV_PROBE: 'changed' }, '--cache-dir', cache, '--only', 'D2', '--jobs', '1');
    assert.equal(runEnv.status, 0, runEnv.stderr);
    assert.equal(readFileSync(log, 'utf8').split('\n').filter((l) => l === 'base').length, 1, 'env change forces fresh baseline');

    // 4. Planted clean-baseline failure: editing the repo invalidates treeDigest and breaks IMMEDIATELY (fail closed).
    writeFileSync(log, '');
    const brokenSrc = 'export const add = (a: number, b: number): number => a + b + 99;\n'
      + 'export const sub = (a: number, b: number): number => a - b;\n';
    put(repo, { 'src/m.ts': brokenSrc });
    const red = await runAch(repo, env, '--cache-dir', cache, '--jobs', '1');
    assert.equal(red.status, 1);
    assert.deepEqual(red.ledger.error, ['D1', 'D2'], 'planted clean-baseline failure marks all dependents ERROR');
    assert.deepEqual(red.ledger.K, []);
    const redLines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(redLines, ['base'], 'fail-fast skips mutant runs after red baseline');
  });
});

describe('schemataSafety & fail-closed allowFs widening (0 false greens)', () => {
  it('classifies pure, read-only-fs, write-fs, dot-out, and target-source-reading closures accurately', (t) => {
    const repo = tmp(t, 'safety');
    put(repo, {
      'src/m.ts': 'export const VAL = 42;\nexport const dbl = (n: number): number => n * 2;\n',
      'src/fixture.json': '{"expected": 84}\n',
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
        "const fx = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')) as { expected: number };",
        "test('ro', () => assert.equal(dbl(42), fx.expected));",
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

    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/pure.test.ts'), 'pure');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/ro-fs.test.ts'), 'read-only-fs');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/write-fs.test.ts'), 'fs-unsafe');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/dot-out.test.ts'), 'fs-unsafe');
    assert.equal(schemataSafety(repo, 'src/m.ts', 'node --test src/self-consistency.test.ts'), 'fs-unsafe');
    assert.equal(canUseSchemata(repo, 'src/m.ts', 'node --test src/ro-fs.test.ts', { allowFs: true, failClosed: true }), true);
    assert.equal(canUseSchemata(repo, 'src/m.ts', 'node --test src/self-consistency.test.ts', { allowFs: true, failClosed: true }), false);
  });

  it('0 false greens: self-consistency source-reading test stays on disk and sees SURVIVED, while read-only-fs runs in RAM', async (t) => {
    const repo = tmp(t, 'false-green');
    const iso = tmp(t, 'iso');
    put(repo, {
      'src/m.ts': 'export const VAL = 42;\nexport const dbl = (n: number): number => n * 2;\n',
      'src/fixture.json': '{"expected": 84}\n',
      'src/ro-fs.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import { dbl } from './m.ts';",
        "const fx = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')) as { expected: number };",
        "test('ro', () => assert.equal(dbl(42), fx.expected));",
        '',
      ].join('\n'),
      // Adversarial trap: compares imported VAL against the literal parsed from disk src/m.ts.
      // Mutating `VAL = 42` -> `VAL = 43` SURVIVES on disk (both import & disk are 43),
      // so a naive { allowFs: true } RAM patch would FALSELY KILL it (false green!).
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
      'INVARIANTS.json': JSON.stringify({ invariants: [{ id: 'm.inv', module: 'm', statement: 'dbl and val', harm: 2 }] }),
      'mutants.json': JSON.stringify({
        mutants: [
          { id: 'RO-KILL', invariant: 'm.inv', file: 'src/m.ts', search: 'n * 2', replace: 'n * 3', test: 'node --test src/ro-fs.test.ts', tier: 'unit' },
          { id: 'RO-SURV', invariant: 'm.inv', file: 'src/m.ts', search: 'VAL = 42', replace: 'VAL = 43', test: 'node --test src/ro-fs.test.ts', tier: 'unit' },
          {
            id: 'TRAP-NO-FALSE-KILL', invariant: 'm.inv', file: 'src/m.ts',
            search: 'VAL = 42', replace: 'VAL = 43', test: 'node --test src/self-consistency.test.ts', tier: 'unit',
          },
        ],
      }),
    });

    const r = await runAch(repo, { TMPDIR: iso }, '--no-cache', '--jobs', '1');
    assert.equal(r.status, 1);
    const byId = Object.fromEntries(r.ledger.mutants.map((m) => [m.id, m.status]));
    assert.deepEqual(byId, {
      'RO-KILL': 'KILLED',
      'RO-SURV': 'SURVIVED',
      'TRAP-NO-FALSE-KILL': 'SURVIVED',
    }, 'read-only-fs kills & survives accurately, and self-consistency trap produces 0 false greens');
  });
});
