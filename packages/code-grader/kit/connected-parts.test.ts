// Proves connected-parts classifies declared parts accurately on code-grader's single module graph:
// - planted part imported only by its test -> tests-only (caught, exit 1)
// - planted part imported only as a type (import type, inline type, export type, typeof import(), import().Type) -> caught (exit 1)
// - planted part reached only via dynamic import() or new URL(..., import.meta.url) -> connected (not caught, exit 0)
// - waivers require a written reason and valid unexpired reviewBy date, and stale waivers fail closed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkConnectedParts, checkConnectedPartsAt, formatConnectedPartsText, isRecord, isValidIsoDate, makeFile, parseConnectedConfig,
} from './index.ts';
import type { ConnectedPartsConfig, SourceFile } from './index.ts';

const CLI = fileURLToPath(new URL('../bin/siso-connected-check.ts', import.meta.url));
const AS_OF = '2026-12-27';

function toFiles(map: Readonly<Record<string, string>>): SourceFile[] {
  return Object.entries(map).map(([rel, text]) => makeFile(rel, text));
}

function writeTree(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'connected-check-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return dir;
}

const BASE_REPO: Readonly<Record<string, string>> = {
  'package.json': JSON.stringify({
    name: '@demo/app',
    exports: { './sub': './packages/sub-export/index.ts', './wild/*': './packages/wild-export/*.ts' },
  }),
  'bin/server.ts': [
    "import { runCore } from '../packages/core/index.ts';",
    "import { sub } from '@demo/app/sub';",
    "import { wild } from '@demo/app/wild/entry';",
    "export async function start(): Promise<void> {",
    "  runCore();",
    "  sub();",
    "  wild();",
    "  const mod = await import('../packages/dynamic-part/index.ts');",
    "  mod.runDynamic();",
    "}",
  ].join('\n'),
  'packages/core/index.ts': 'export const runCore = (): number => 1;\n',
  'packages/sub-export/index.ts': 'export const sub = (): number => 2;\n',
  'packages/wild-export/entry.ts': 'export const wild = (): number => 3;\n',
  'packages/dynamic-part/index.ts': 'export const runDynamic = (): number => 4;\n',
};

describe('connected-parts: planted wiring faults and dynamic imports', () => {
  test('planted: dynamic-import-only part is connected (NOT caught); static and package exports subpaths connect', () => {
    const cfg: ConnectedPartsConfig = {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/core', 'packages/sub-export', 'packages/wild-export', 'packages/dynamic-part'],
    };
    const r = checkConnectedParts(toFiles(BASE_REPO), cfg, { asOf: AS_OF });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.deepEqual(r.counts, { total: 4, connected: 4, testsOnly: 0, unconnected: 0, notMeasured: 0, waived: 0 });
    const dyn = r.parts.find((p) => p.name === 'packages/dynamic-part');
    assert.equal(dyn?.status, 'connected');
    assert.deepEqual(dyn?.chain, ['bin/server.ts', 'packages/dynamic-part/index.ts']);
  });

  test('planted: part imported only by its test is classified tests-only and caught', () => {
    const files = {
      ...BASE_REPO,
      'packages/test-only-part/index.ts': 'export const helper = (): number => 9;\n',
      'packages/test-only-part/index.test.ts': "import { helper } from './index.ts';\nexport const x = helper();\n",
    };
    const r = checkConnectedParts(toFiles(files), {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/core', 'packages/dynamic-part', 'packages/test-only-part'],
    }, { asOf: AS_OF });
    assert.equal(r.ok, false);
    assert.deepEqual(r.counts, { total: 3, connected: 2, testsOnly: 1, unconnected: 0, notMeasured: 0, waived: 0 });
    const p = r.parts.find((x) => x.name === 'packages/test-only-part');
    assert.equal(p?.status, 'tests-only');
    assert.ok(r.failures.some((f) => f.includes('TESTS_ONLY packages/test-only-part')));
  });

  test('planted: part imported only as a type (all TS type-only forms) is caught', () => {
    const files = {
      ...BASE_REPO,
      'bin/server.ts': [
        BASE_REPO['bin/server.ts'] ?? '',
        "import type { Alpha } from '../packages/type-import/index.ts';",
        "import { type Beta } from '../packages/inline-type/index.ts';",
        "export type { Gamma } from '../packages/reexport-type/index.ts';",
        "export type Delta = typeof import('../packages/typeof-import/index.ts');",
        "export type Epsilon = import('../packages/member-import/index.ts').Eps;",
        'export type Used = Alpha | Beta | Gamma | Delta | Epsilon;',
      ].join('\n'),
      'packages/type-import/index.ts': 'export interface Alpha { readonly a: number }\nexport const deadA = 1;\n',
      'packages/inline-type/index.ts': 'export interface Beta { readonly b: number }\nexport const deadB = 2;\n',
      'packages/reexport-type/index.ts': 'export interface Gamma { readonly c: number }\nexport const deadC = 3;\n',
      'packages/typeof-import/index.ts': 'export const deadD = 4;\n',
      'packages/member-import/index.ts': 'export interface Eps { readonly e: number }\nexport const deadE = 5;\n',
    };
    const typeParts = [
      'packages/type-import', 'packages/inline-type', 'packages/reexport-type', 'packages/typeof-import', 'packages/member-import',
    ];
    const r = checkConnectedParts(toFiles(files), {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/core', 'packages/dynamic-part', ...typeParts],
    }, { asOf: AS_OF });
    assert.equal(r.ok, false);
    assert.equal(r.counts.connected, 2);
    assert.equal(r.counts.unconnected, 5);
    for (const name of typeParts) {
      const part = r.parts.find((x) => x.name === name);
      assert.equal(part?.status, 'unconnected', name);
      assert.ok((part?.typeOnlyChain?.length ?? 0) >= 2, `${name} should report typeOnlyChain`);
      assert.ok(r.failures.some((f) => f.includes(`UNCONNECTED ${name}`) && f.includes('type-only')), name);
    }
  });

  test('edge cases: default import named `type`, dynamic import inside array/ternary, and new URL worker are runtime', () => {
    const files = {
      'bin/main.ts': [
        "import type from '../packages/default-named-type/index.ts';",
        "export const loaders = [() => import('../packages/array-dyn/index.ts')];",
        "export const worker = new URL('../packages/url-worker/worker.ts', import.meta.url);",
        'export const run = (): unknown => [type, loaders, worker];',
      ].join('\n'),
      'packages/default-named-type/index.ts': 'export default 1;\n',
      'packages/array-dyn/index.ts': 'export const a = 2;\n',
      'packages/url-worker/worker.ts': 'export const w = 3;\n',
    };
    const r = checkConnectedParts(toFiles(files), {
      entrypoints: ['bin/main.ts'],
      parts: ['packages/default-named-type', 'packages/array-dyn', 'packages/url-worker'],
    }, { asOf: AS_OF });
    assert.equal(r.ok, true, r.failures.join('\n'));
    assert.equal(r.counts.connected, 3);
  });
});

describe('connected-parts: waivers, dates, and fail-closed validation', () => {
  const withDead = {
    ...BASE_REPO,
    'packages/orphan/index.ts': 'export const nobody = 1;\n',
    'packages/tested/index.ts': 'export const onlyTest = 2;\n',
    'packages/tested/index.test.ts': "import { onlyTest } from './index.ts';\nexport const v = onlyTest;\n",
  };

  test('valid waiver with written reason and unexpired reviewBy passes; expired, short-reason, bad-date, or stale fails', () => {
    const ok = checkConnectedParts(toFiles(withDead), {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/core', 'packages/orphan', 'packages/tested'],
      waivers: [
        { part: 'packages/orphan', reason: 'Planned for Q1 client rollout, tracked in roadmap', reviewBy: '2027-03-01' },
        { part: 'packages/tested', reason: 'Awaiting activation behind feature toggle', reviewBy: AS_OF },
      ],
    }, { asOf: AS_OF });
    assert.equal(ok.ok, true, ok.failures.join('\n'));
    assert.equal(ok.counts.waived, 2);

    const expired = checkConnectedParts(toFiles(withDead), {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/orphan'],
      waivers: [{ part: 'packages/orphan', reason: 'Old waiver that must fail once past date', reviewBy: '2026-12-26' }],
    }, { asOf: AS_OF });
    assert.equal(expired.ok, false);
    assert.ok(expired.failures.some((f) => f.includes('WAIVER_EXPIRED packages/orphan')));

    const badDate = checkConnectedParts(toFiles(withDead), {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/orphan'],
      waivers: [{ part: 'packages/orphan', reason: 'Invalid calendar date should fail closed', reviewBy: '2026-02-30' }],
    }, { asOf: AS_OF });
    assert.equal(badDate.ok, false);
    assert.ok(badDate.failures.some((f) => f.includes('WAIVER_BAD_DATE')));
    assert.equal(isValidIsoDate('2026-02-30'), false);
    assert.equal(isValidIsoDate('2026-12-27'), true);

    const thinReason = checkConnectedParts(toFiles(withDead), {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/orphan'],
      waivers: [{ part: 'packages/orphan', reason: 'later', reviewBy: '2027-03-01' }],
    }, { asOf: AS_OF });
    assert.equal(thinReason.ok, false);
    assert.ok(thinReason.failures.some((f) => f.includes('WAIVER_NO_REASON')));

    const stale = checkConnectedParts(toFiles(withDead), {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/core'],
      waivers: [{ part: 'packages/core', reason: 'Part was wired in, waiver should now fail stale', reviewBy: '2027-03-01' }],
    }, { asOf: AS_OF });
    assert.equal(stale.ok, false);
    assert.ok(stale.failures.some((f) => f.includes('WAIVER_STALE packages/core')));
  });

  test('fails closed on missing entrypoint, test entrypoint, empty lists, and missing part', () => {
    const r = checkConnectedParts(toFiles(withDead), {
      entrypoints: ['bin/missing.ts', 'packages/tested/index.test.ts'],
      parts: ['packages/does-not-exist'],
    }, { asOf: AS_OF });
    assert.equal(r.ok, false);
    assert.ok(r.failures.some((f) => f.includes('MISSING_ENTRYPOINT')));
    assert.ok(r.failures.some((f) => f.includes('TEST_ENTRYPOINT')));
    assert.ok(r.failures.some((f) => f.includes('MISSING_PART')));
    assert.equal(typeof parseConnectedConfig({ entrypoints: 'bad', parts: [] }), 'string');
  });

  test('CLI prints statuses, returns 1 on planted faults, 0 when waived, and 2 on invalid config', () => {
    const dir = writeTree({
      ...withDead,
      'bin/server.ts': [
        BASE_REPO['bin/server.ts'] ?? '',
        "import type { OnlyType } from '../packages/type-only/index.ts';",
        'export type T = OnlyType;',
      ].join('\n'),
      'packages/type-only/index.ts': 'export interface OnlyType { readonly id: string }\nexport const neverRuns = 1;\n',
      'connected-parts.json': JSON.stringify({
        entrypoints: ['bin/server.ts'],
        parts: ['packages/core', 'packages/dynamic-part', 'packages/tested', 'packages/type-only', 'packages/orphan'],
      }),
    });
    try {
      const red = spawnSync(process.execPath, [CLI, '--repo', dir, '--as-of', AS_OF], { encoding: 'utf8' });
      assert.equal(red.status, 1, red.stderr);
      assert.match(red.stdout, /connected\s+packages\/core/);
      assert.match(red.stdout, /connected\s+packages\/dynamic-part/);
      assert.match(red.stdout, /tests-only\s+packages\/tested/);
      assert.match(red.stdout, /unconnected\s+packages\/type-only\s+\[type-only:/);
      assert.match(red.stdout, /unconnected\s+packages\/orphan/);

      const report = checkConnectedPartsAt(dir, {
        entrypoints: ['bin/server.ts'],
        parts: ['packages/core', 'packages/dynamic-part', 'packages/tested', 'packages/type-only', 'packages/orphan'],
      }, { asOf: AS_OF });
      assert.match(formatConnectedPartsText(report), /2 connected, 1 tests-only, 2 unconnected, 0 NOT MEASURED/);

      writeFileSync(join(dir, 'connected-parts.json'), JSON.stringify({
        entrypoints: ['bin/server.ts'],
        parts: ['packages/core', 'packages/dynamic-part', 'packages/tested', 'packages/type-only'],
        waivers: [
          { part: 'packages/tested', reason: 'Kept for upcoming client migration', reviewBy: '2027-03-01' },
          { part: 'packages/type-only', reason: 'Shared wire DTO types only', reviewBy: '2027-03-01' },
        ],
      }));
      const green = spawnSync(process.execPath, [CLI, '--repo', dir, '--as-of', AS_OF, '--json'], { encoding: 'utf8' });
      assert.equal(green.status, 0, green.stderr);
      const parsed: unknown = JSON.parse(green.stdout);
      assert.ok(isRecord(parsed) && parsed['ok'] === true);

      const bad = spawnSync(process.execPath, [CLI, '--repo', dir, '--config', 'missing.json'], { encoding: 'utf8' });
      assert.equal(bad.status, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('connected-parts: non-TS parts (NOT MEASURED) and verified calledBy declarations', () => {
  const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

  test('non-TS parts (0 TS files or non-TS manifest) report NOT MEASURED, not unconnected, and fail until declared or waived', () => {
    const files = {
      ...BASE_REPO,
      'crates/native-tool/Cargo.toml': '[package]\nname = "native-tool"\n',
      'crates/native-tool/src/main.rs': 'fn main() {}\n',
      'crates/native-with-gen/Cargo.toml': '[package]\nname = "native-with-gen"\n',
      'crates/native-with-gen/generate.ts': 'export const refresh = (): number => 1;\n',
      'packages/shell-only/run.sh': '#!/bin/sh\necho ok\n',
    };
    const r = checkConnectedParts(toFiles(files), {
      entrypoints: ['bin/server.ts'],
      parts: ['packages/core', 'crates/native-tool', 'crates/native-with-gen', 'packages/shell-only'],
    }, { asOf: AS_OF });
    assert.equal(r.ok, false);
    assert.deepEqual(r.counts, { total: 4, connected: 1, testsOnly: 0, unconnected: 0, notMeasured: 3, waived: 0 });
    for (const p of ['crates/native-tool', 'crates/native-with-gen', 'packages/shell-only']) {
      assert.equal(r.parts.find((x) => x.name === p)?.status, 'not-measured', p);
      assert.ok(r.failures.some((f) => f.startsWith(`NOT_MEASURED ${p}:`)), p);
    }
    const text = formatConnectedPartsText(r);
    assert.match(text, /NOT MEASURED crates\/native-tool/);
    assert.match(text, /NOT MEASURED packages\/shell-only/);
    assert.match(text, /1 connected, 0 tests-only, 0 unconnected, 3 NOT MEASURED/);
  });

  test('declared calledBy verifies the named workflow/command exists and really mentions the part; bogus callers fail closed', () => {
    const files = {
      ...BASE_REPO,
      'crates/native-tool/Cargo.toml': '[package]\nname = "native-tool"\n',
      'packages/shell-only/run.sh': '#!/bin/sh\necho ok\n',
      '.github/workflows/ci.yml': 'jobs:\n  build:\n    steps:\n      - run: cargo build --manifest-path crates/native-tool/Cargo.toml\n',
      '.github/workflows/comment-only.yml': '# cargo build --manifest-path crates/native-tool/Cargo.toml\njobs:\n  noop:\n    steps:\n      - run: echo hi\n',
      'scripts/invoke.sh': '#!/bin/sh\nexec packages/shell-only/run.sh\n',
      'scripts/unrelated.sh': '#!/bin/sh\necho nothing\n',
      'tests/shell-only.test.ts': 'export const s = "packages/shell-only";\n',
    };
    const ok = checkConnectedParts(toFiles(files), {
      entrypoints: ['bin/server.ts'],
      parts: [
        'packages/core',
        { path: 'crates/native-tool', calledBy: ['.github/workflows/ci.yml'] },
        { path: 'packages/shell-only', calledBy: [{ file: 'scripts/invoke.sh', mention: 'packages/shell-only/run.sh' }] },
      ],
    }, { asOf: AS_OF });
    assert.equal(ok.ok, true, ok.failures.join('\n'));
    assert.deepEqual(ok.counts, { total: 3, connected: 3, testsOnly: 0, unconnected: 0, notMeasured: 0, waived: 0 });
    assert.match(formatConnectedPartsText(ok), /connected\s+crates\/native-tool\s+\[\(calledBy: \.github\/workflows\/ci\.yml\)\]/);

    const bad = checkConnectedParts(toFiles(files), {
      entrypoints: ['bin/server.ts'],
      parts: [
        { name: 'missing-caller', path: 'crates/native-tool', calledBy: ['.github/workflows/does-not-exist.yml'] },
        { name: 'comment-only', path: 'crates/native-tool', calledBy: ['.github/workflows/comment-only.yml'] },
        { name: 'no-mention', path: 'packages/shell-only', calledBy: ['scripts/unrelated.sh'] },
        { name: 'self-caller', path: 'packages/shell-only', calledBy: ['packages/shell-only/run.sh'] },
        { name: 'test-caller', path: 'packages/shell-only', calledBy: ['tests/shell-only.test.ts'] },
      ],
    }, { asOf: AS_OF });
    assert.equal(bad.ok, false);
    assert.ok(bad.failures.some((f) => f.includes('CALLER_MISSING missing-caller')), bad.failures.join('\n'));
    assert.ok(bad.failures.some((f) => f.includes('CALLER_NO_MENTION comment-only')), bad.failures.join('\n'));
    assert.ok(bad.failures.some((f) => f.includes('CALLER_NO_MENTION no-mention')), bad.failures.join('\n'));
    assert.ok(bad.failures.some((f) => f.includes('CALLER_SELF self-caller')), bad.failures.join('\n'));
    assert.ok(bad.failures.some((f) => f.includes('CALLER_TEST test-caller')), bad.failures.join('\n'));
    assert.equal(bad.counts.connected, 0);
    assert.equal(bad.counts.notMeasured, 5);
    assert.equal(typeof parseConnectedConfig({ entrypoints: ['a.ts'], parts: [{ path: 'crates/x', calledBy: 'bad' }] }), 'string');
    const parsedCfg = parseConnectedConfig({
      entrypoints: ['a.ts'],
      parts: [{ path: 'crates/x', calledBy: ['.github/workflows/ci.yml', { file: 'bin/run.ts', mention: 'x' }] }],
    });
    assert.ok(typeof parsedCfg !== 'string');
  });

  test('Bedrock non-TS parts (six Rust crates + packages/blood-next) report NOT MEASURED, and real calledBy declarations verify', () => {
    const nonTsParts = [
      'crates/siso-git-guard',
      'crates/siso-leak-scan',
      'crates/siso-pg-proxy',
      'crates/siso-sandbox',
      'crates/siso-seam-xray',
      'crates/siso-sqlcheck',
      'packages/blood-next',
    ];
    const unmeasured = checkConnectedPartsAt(REPO_ROOT, {
      entrypoints: ['bin/siso.ts'],
      parts: nonTsParts,
    }, { asOf: AS_OF });
    assert.equal(unmeasured.ok, false);
    assert.equal(unmeasured.counts.unconnected, 0, formatConnectedPartsText(unmeasured));
    assert.equal(unmeasured.counts.notMeasured, 7, formatConnectedPartsText(unmeasured));

    const declared = checkConnectedPartsAt(REPO_ROOT, {
      entrypoints: ['bin/siso.ts'],
      parts: [
        { path: 'packages/blood-next', calledBy: ['.github/workflows/blood-next-bench.yml'] },
        { path: 'crates/siso-leak-scan', calledBy: ['bin/siso-oss-check.ts'] },
        { path: 'crates/siso-pg-proxy', calledBy: ['packages/db/pg-pool-daemon.ts'] },
        'crates/siso-git-guard',
      ],
    }, { asOf: AS_OF });
    assert.equal(declared.ok, false);
    assert.equal(declared.counts.connected, 3, formatConnectedPartsText(declared));
    assert.equal(declared.counts.notMeasured, 1, formatConnectedPartsText(declared));
    assert.equal(declared.parts.find((p) => p.name === 'crates/siso-git-guard')?.status, 'not-measured');
  });
});
