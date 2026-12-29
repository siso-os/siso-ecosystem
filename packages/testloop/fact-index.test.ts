// Differential parity, cache invalidation, stale-mtime guard, and select() integration tests for fact-index.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import {
  diskReader,
  FACT_INDEX_SOURCES,
  filesNaming,
  filesNamingJs,
  filesNamingNative,
  findFactIndexBin,
  isNativeBinFresh,
} from './fact-index.ts';
import type { RootedReader } from './fact-index.ts';
import { makeGraph } from './graph.ts';
import { select } from './select.ts';
import type { Candidate } from './select.ts';

const REPO = resolve(import.meta.dirname, '../..');
const CRATE_DIR = join(REPO, 'crates/siso-fact-index');
const CRATE_MANIFEST = join(CRATE_DIR, 'Cargo.toml');
const TMP = mkdtempSync(join(tmpdir(), 'siso-fact-index-test-'));
const CARGO_TARGET = join(TMP, 'cargo-target');
const BIN_EXT = process.platform === 'win32' ? '.exe' : '';
const BIN = join(CARGO_TARGET, 'debug', `siso-fact-index${BIN_EXT}`);
after(() => { rmSync(TMP, { recursive: true, force: true }); });

function ensureNativeBin(): string {
  const sources = FACT_INDEX_SOURCES.map((rel) => join(CRATE_DIR, rel));
  if (!isNativeBinFresh(BIN, sources)) {
    const built = spawnSync(
      'cargo',
      ['build', '--locked', '--offline', '--jobs', '2', '--manifest-path', CRATE_MANIFEST],
      {
        cwd: REPO,
        env: { ...process.env, CARGO_TARGET_DIR: CARGO_TARGET, CARGO_BUILD_JOBS: '2', TZ: 'UTC' },
        encoding: 'utf8',
        timeout: 120_000,
      },
    );
    assert.equal(built.status, 0, `cargo build failed: ${built.stderr}`);
  }
  assert.ok(existsSync(BIN), `expected compiled binary at ${BIN}`);
  return BIN;
}

function runGit(cwd: string, args: readonly string[]): string {
  const res = spawnSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout;
}

test('siso-fact-index matches JS reference with 0 diffs on adversarial edge cases and cache invalidation', () => {
  const bin = ensureNativeBin();
  const root = join(TMP, 'synthetic');
  const cachePath = join(TMP, 'synthetic-cache.bin');
  const files: Record<string, string> = {
    'packages/db/index.ts': 'export const db = 1;\n',
    'modules/billing/adapters/ledger/settings.ts': 'export const s = 1;\n',
    'modules/deploy/bin/tool.ts': 'export const y = 1;\n',
    'packages/a/unrelated-adapter.test.ts': "const adapter = 'ledger'; const o = { adapter };\n",
    'packages/a/unrelated-index.test.ts': "readFileSync(join(root, 'other', 'index.ts'));\n",
    'packages/a/unrelated-bin.test.ts': "const tmp = join('/tmp', 'bin');\n",
    'packages/a/real-dir.test.ts': "readdirSync(join(root, 'ledger'));\n",
    'packages/a/real-two-seg.test.ts': "const d = 'adapters/ledger';\n",
    'packages/a/real-index.test.ts': "readFileSync(join(root, 'packages', 'db', 'index.ts'));\n",
    'packages/a/import-only.test.ts':
      "import { s } from '../../modules/billing/adapters/ledger/settings.ts';\nexport const x = s;\n",
    'packages/a/nested-paren.test.ts': "const p = join(dirname(x), 'ledger');\n",
    'packages/a/url-slash.test.ts': 'const u = new URL(`adapters/ledger/`);\n',
    'packages/a/special-[id].ts': 'export const p = 1;\n',
    'packages/a/special-user.test.ts': "const f = 'special-[id].ts';\n",
    'packages/a/space file.ts': 'export const sp = 1;\n',
    'packages/a/space-user.test.ts': "const f = 'space file.ts';\n",
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  const allFiles = Object.keys(files).toSorted();
  const read = (f: string): string => readFileSync(join(root, f), 'utf8');

  const cases: readonly (readonly string[])[] = [
    ['modules/billing/adapters/ledger/settings.ts'],
    ['packages/db/index.ts'],
    ['modules/deploy/bin/tool.ts'],
    ['packages/a/special-[id].ts'],
    ['packages/a/space file.ts'],
    ['packages/db/index.ts', 'modules/billing/adapters/ledger/settings.ts'],
  ];

  for (const changed of cases) {
    const expected = filesNamingJs(allFiles, read, { changed }).toSorted();
    const gotCold = filesNamingNative(root, allFiles, { changed }, { bin, cachePath })?.toSorted();
    const gotWarm = filesNamingNative(root, allFiles, { changed }, { bin, cachePath })?.toSorted();
    assert.deepEqual(gotCold, expected, `cold mismatch for ${changed.join(',')}`);
    assert.deepEqual(gotWarm, expected, `warm mismatch for ${changed.join(',')}`);
  }

  // Adversarial assertions verifying exact lexical behavior.
  const ledgerHits = filesNamingJs(allFiles, read, { changed: ['modules/billing/adapters/ledger/settings.ts'] });
  assert.ok(ledgerHits.includes('packages/a/real-dir.test.ts'));
  assert.ok(ledgerHits.includes('packages/a/real-two-seg.test.ts'));
  assert.ok(ledgerHits.includes('packages/a/url-slash.test.ts'));
  assert.ok(!ledgerHits.includes('packages/a/unrelated-adapter.test.ts'));
  assert.ok(!ledgerHits.includes('packages/a/import-only.test.ts'));
  assert.ok(!ledgerHits.includes('packages/a/nested-paren.test.ts'));

  // Non-compact filename with space must still match via fail-closed raw-scan fallback.
  const spaceHits = filesNamingNative(root, allFiles, { changed: ['packages/a/space file.ts'] }, { bin, cachePath });
  assert.deepEqual(spaceHits?.toSorted(), ['packages/a/space-user.test.ts']);

  // Mutate a file on disk (size + mtime shift) and verify warm cache invalidates immediately.
  writeFileSync(
    join(root, 'packages/a/unrelated-adapter.test.ts'),
    "const p = readFileSync(join(root, 'ledger')); // cache-busted\n",
  );
  const changed = ['modules/billing/adapters/ledger/settings.ts'];
  const freshRead = (f: string): string => readFileSync(join(root, f), 'utf8');
  const expectedAfter = filesNamingJs(allFiles, freshRead, { changed }).toSorted();
  const gotAfter = filesNamingNative(root, allFiles, { changed }, { bin, cachePath })?.toSorted();
  assert.deepEqual(gotAfter, expectedAfter, 'cache must invalidate when file changes on disk');
  assert.ok(gotAfter?.includes('packages/a/unrelated-adapter.test.ts'), 'mutated file must now match');
});

test('stale-mtime guard returns null when any crate source is newer than binary and falls back to pure TS', () => {
  const bin = ensureNativeBin();
  const root = join(TMP, 'stale-guard');
  const fakeCrate = join(TMP, 'fake-crate');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(fakeCrate, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/widget.ts'), 'export const w = 1;\n');
  writeFileSync(join(root, 'src/consumer.test.ts'), "const p = 'widget.ts';\n");

  const binMtimeSec = statSync(bin).mtimeMs / 1000;
  for (const rel of FACT_INDEX_SOURCES) {
    const dest = join(fakeCrate, rel);
    copyFileSync(join(CRATE_DIR, rel), dest);
    utimesSync(dest, binMtimeSec - 10, binMtimeSec - 10);
  }

  const fakeSources = FACT_INDEX_SOURCES.map((rel) => join(fakeCrate, rel));
  assert.equal(isNativeBinFresh(bin, fakeSources), true, 'binary newer than all sources is fresh');
  assert.equal(findFactIndexBin(root, { crateDir: fakeCrate, candidates: [bin] }), bin);

  const files = ['src/widget.ts', 'src/consumer.test.ts'];
  const landed = { changed: ['src/widget.ts'] };
  assert.deepEqual(
    filesNamingNative(root, files, landed, { bin, crateDir: fakeCrate, cachePath: join(TMP, 'fresh.bin') }),
    ['src/consumer.test.ts'],
  );

  // Plant a newer mtime on src/lib.rs -> binary is stale and MUST be refused.
  const libPath = join(fakeCrate, 'src/lib.rs');
  utimesSync(libPath, binMtimeSec + 60, binMtimeSec + 60);
  assert.equal(isNativeBinFresh(bin, fakeSources), false, 'stale binary must be rejected');
  assert.equal(findFactIndexBin(root, { crateDir: fakeCrate, candidates: [bin] }), null);
  assert.equal(
    filesNamingNative(root, files, landed, { bin, crateDir: fakeCrate, cachePath: join(TMP, 'stale.bin') }),
    null,
    'filesNamingNative must return null on stale binary',
  );

  // Transparent fallback through filesNaming() still produces the exact match via pure TS.
  const reader: RootedReader = diskReader(root);
  const fallback = filesNaming(files, reader, landed, { bin, crateDir: fakeCrate });
  assert.deepEqual(fallback, ['src/consumer.test.ts']);

  // Missing binary also returns null and falls back cleanly.
  const missingBin = join(TMP, 'does-not-exist-bin');
  assert.equal(isNativeBinFresh(missingBin, fakeSources), false);
  assert.equal(filesNamingNative(root, files, landed, { bin: missingBin, crateDir: fakeCrate }), null);
  assert.deepEqual(filesNaming(files, reader, landed, { bin: missingBin, crateDir: fakeCrate }), ['src/consumer.test.ts']);
});

test('the binary is found where hydrate-native and cargo put it, and a stale or damaged one there is passed over', () => {
  const kit = join(TMP, 'kit');
  const root = join(TMP, 'discovery-repo');
  const cache = join(TMP, 'hydrated');
  const crateDir = join(kit, 'crates/siso-fact-index');
  const release = join(crateDir, 'target/release');
  for (const dir of [join(crateDir, 'src'), release, cache, root]) mkdirSync(dir, { recursive: true });
  const put = (path: string, at: number, body = 'exit 0'): void => {
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    utimesSync(path, at, at);
  };
  for (const rel of FACT_INDEX_SOURCES) put(join(crateDir, rel), 1000);
  const hydrated = join(cache, `siso-fact-index-${process.platform}-${process.arch}`);
  const built = join(release, 'siso-fact-index');
  const find = (env: NodeJS.ProcessEnv = {}): string | null =>
    findFactIndexBin(root, { crateDir, env: { SISO_NATIVE_BIN_DIR: cache, ...env } });

  assert.equal(find(), null);
  put(built, 2000);
  assert.equal(find(), built, 'cargo build --release is found');
  put(hydrated, 2000);
  assert.equal(find(), hydrated, 'the hydrated cache comes first');
  put(hydrated, 500);
  assert.equal(find(), built, 'a hydrated binary older than the source is passed over');
  assert.equal(find({ SISO_FACT_INDEX_BIN: hydrated }), null, 'a stale binary is refused also when it is named');
  assert.equal(find({ SISO_FACT_INDEX_BIN: built, SISO_NATIVE_OFF: '1' }), built);
  assert.equal(find({ SISO_NATIVE_OFF: '1' }), null);

  put(hydrated, 2000);
  writeFileSync(join(cache, 'checksums.sha256'), `${'0'.repeat(64)}  siso-fact-index-${process.platform}-${process.arch}\n`);
  assert.equal(find(), built, 'a hydrated binary that is not the listed one is passed over');
  utimesSync(join(crateDir, 'src/lib.rs'), 3000, 3000);
  assert.equal(find(), null, 'both are older than the source');
  rmSync(join(crateDir, 'src'), { recursive: true });
  for (const rel of ['Cargo.toml', 'Cargo.lock']) rmSync(join(crateDir, rel));
  assert.equal(find(), null, 'without any source nothing shows that a binary is fresh');
});

test('siso-fact-index matches JS reference with 0 diffs across real packages/testloop files', () => {
  const bin = ensureNativeBin();
  const cachePath = join(TMP, 'real-testloop-cache.bin');
  const tracked = runGit(REPO, ['ls-files', 'packages/testloop'])
    .split('\n')
    .filter((f) => f !== '' && existsSync(join(REPO, f)));
  const reader = diskReader(REPO);

  const probes = [
    { changed: ['packages/testloop/index.ts'], affectedFiles: [] },
    { changed: ['packages/testloop/select.ts'], affectedFiles: ['packages/testloop/changed.ts'] },
    { changed: ['packages/testloop/cache.ts'], affectedFiles: [] },
  ];

  for (const probe of probes) {
    const expected = filesNamingJs(tracked, reader, probe).toSorted();
    const cold = filesNamingNative(REPO, tracked, probe, { bin, cachePath })?.toSorted();
    const warm = filesNamingNative(REPO, tracked, probe, { bin, cachePath })?.toSorted();
    assert.deepEqual(cold, expected, `cold mismatch for ${probe.changed.join(',')}`);
    assert.deepEqual(warm, expected, `warm mismatch for ${probe.changed.join(',')}`);
  }
});

test('select() with factIndex catches non-import literal references while leaving unrelated tests unaffected', () => {
  const bin = ensureNativeBin();
  const dir = join(TMP, 'select-wire');
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'src/config.ts'), 'export const VERSION = 1;\n');
  writeFileSync(join(dir, 'tests/imported.test.ts'), "import { VERSION } from '../src/config.ts';\nexport const v = VERSION;\n");
  writeFileSync(join(dir, 'tests/literal.test.ts'), "export const refName = 'config.ts';\n");
  writeFileSync(join(dir, 'tests/unrelated.test.ts'), 'export const other = 42;\n');
  runGit(dir, ['init', '-q', '-b', 'main']);
  runGit(dir, ['add', '-A']);
  runGit(dir, ['commit', '-q', '-m', 'init']);

  writeFileSync(join(dir, 'src/config.ts'), 'export const VERSION = 2;\n');
  const graph = makeGraph(dir);
  const testFiles = ['tests/imported.test.ts', 'tests/literal.test.ts', 'tests/unrelated.test.ts'];
  const rows: Candidate[] = testFiles.map((file) => ({
    file,
    closure: graph.closure(file),
    found: { hit: false, reason: 'stale', entry: null },
  }));

  const withoutFact = select(rows, { root: dir, mode: 'cached', changed: true, base: 'HEAD' });
  assert.ok(!('error' in withoutFact));
  assert.deepEqual(withoutFact.toRun.map((r) => r.file), ['tests/imported.test.ts']);

  const withFact = select(rows, {
    root: dir,
    mode: 'cached',
    changed: true,
    base: 'HEAD',
    factIndex: { bin, cachePath: join(TMP, 'select-wire-cache.bin') },
  });
  assert.ok(!('error' in withFact));
  assert.deepEqual(withFact.toRun.map((r) => r.file), ['tests/imported.test.ts', 'tests/literal.test.ts']);
  assert.deepEqual([...withFact.unaffected], ['tests/unrelated.test.ts']);
});
