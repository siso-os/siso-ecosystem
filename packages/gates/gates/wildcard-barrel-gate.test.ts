// wildcard-barrel-gate.test.ts: unit, cache, ratchet, and CLI tests for the zero `export * from` gate.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  judgeWildcardBarrels,
  parseWildcardBaseline,
  scanWildcardBarrels,
  scanWildcardCheckout,
  WILDCARD_BARREL_SCHEMA,
  wildcardBarrelMain,
  wildcardIncreases,
} from './wildcard-barrel-gate.ts';

const counts = (text: string, file = 'src/index.ts') => scanWildcardBarrels([file], () => text);
const STAR = "export * from './a';";

test('AST distinguishes anonymous wildcard re-exports from strings, comments, namespaces, and named exports', () => {
  assert.deepEqual(
    counts(`// ${STAR}\n/* ${STAR} */\nconst text = "${STAR}";\nexport * as ns from './a';\nexport { a, b } from './a';`),
    {},
  );
  assert.equal(wildcardIncreases(counts("export\n*\nfrom './a'"), {}).length, 1);
  assert.equal(wildcardIncreases(counts("export type * from './a'"), counts(STAR)).length, 1);
  assert.deepEqual(counts("export/**/type // line\n * from './a'"), counts("export type * from './a'"));
});

test('ratchet forbids moving, replacing, or duplicating a grandfathered wildcard edge', () => {
  const allowed = counts(STAR);
  assert.deepEqual(wildcardIncreases(counts(STAR), allowed), []);
  assert.deepEqual(wildcardIncreases({}, allowed), []);
  assert.equal(wildcardIncreases(counts(STAR, 'src/other.js'), allowed).length, 1);
  assert.equal(wildcardIncreases(counts("export * from './b'"), allowed).length, 1);
  assert.match(wildcardIncreases(counts(STAR + STAR), allowed).join('\n'), /from 1 to 2/);

  const strict = judgeWildcardBarrels({}, allowed, true);
  assert.equal(strict.ok, false);
  assert.equal(strict.stale.length, 1);
});

test('candidate filter excludes node_modules, build dirs, and bad lint fixtures while covering JS/TS variants', () => {
  const files = [
    '.out/a.ts',
    'a/node_modules/a.js',
    '.bedrock/a.ts',
    'fixtures/illegal/a.ts',
    'fixtures/lint/bad/a.ts',
    'fixtures/ordinary.tsx',
    'src/index.mjs',
    'src/index.cts',
    'src/index.jsx',
  ];
  assert.equal(Object.keys(scanWildcardBarrels(files, () => STAR)).length, 4);
});

test('changed-files fast path checks only modified JS/TS files and fails closed on control file edits', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'siso-barrels-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };

  git('init', '-q');
  mkdirSync(join(root, 'ops'), { recursive: true });
  write('untouched.ts', STAR);
  write('edit.ts', 'export const x = 1;');
  write('old.ts', STAR);
  const base = commit();

  const changed = ['--changed', base];
  const check = () => scanWildcardCheckout(root, changed, 'refs/pull/1/merge');

  write('edit.ts', 'export const x = 2;');
  commit();
  assert.deepEqual(check(), {});

  write('edit.ts', STAR);
  commit();
  assert.equal(wildcardIncreases(check(), {}).length, 1);

  write('edit.ts', STAR + STAR);
  write('new file.tsx', STAR);
  renameSync(join(root, 'old.ts'), join(root, 'renamed.ts'));
  commit();
  assert.deepEqual(check(), {
    ...counts(STAR + STAR, 'edit.ts'),
    ...counts(STAR, 'new file.tsx'),
    ...counts(STAR, 'renamed.ts'),
  });

  const full = scanWildcardCheckout(root, []);
  assert.deepEqual(full, { ...check(), ...counts(STAR, 'untouched.ts') });
  assert.deepEqual(scanWildcardCheckout(root, ['--changed', 'missing-ref'], ''), full);
  assert.deepEqual(scanWildcardCheckout(root, changed, 'refs/heads/main'), full);
  for (const flag of ['--full', '--write', '--rebaseline']) {
    assert.deepEqual(scanWildcardCheckout(root, [...changed, flag], ''), full);
  }
  for (const file of ['ops/wildcard-barrel-gate.ts', 'ops/wildcard-barrel-baseline.json', 'tsconfig.json']) {
    const previous = git('rev-parse', 'HEAD');
    write(file, '{}');
    commit();
    assert.deepEqual(scanWildcardCheckout(root, ['--changed', previous], ''), full);
  }
});

const GATE_URL = pathToFileURL(join(import.meta.dirname, 'wildcard-barrel-gate.ts')).href;
const CACHE_ENV_KEYS = [
  'SISO_TEST_OBS_DIR',
  'SISO_WILDCARD_BARREL_CACHE',
  'SISO_WILDCARD_BARREL_CACHE_DIR',
  'SISO_WILDCARD_BARREL_CACHE_READ_ONLY',
  'SISO_TEST_CAS_DIR',
  'SISO_TEST_CAS_READ_ONLY',
] as const;

function withCacheEnv<T>(overrides: Readonly<Partial<Record<(typeof CACHE_ENV_KEYS)[number], string>>>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const key of CACHE_ENV_KEYS) {
    saved.set(key, process.env[key]);
    const val = overrides[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    return fn();
  } finally {
    for (const [key, val] of saved) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

function makeRepoFixture(t: { after: (fn: () => void) => void }, files: Readonly<Record<string, string>>) {
  const top = mkdtempSync(join(tmpdir(), 'siso-barrels-cache-'));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const root = join(top, 'repo');
  const cacheDir = join(top, 'cache');
  mkdirSync(root, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  return { top, root, cacheDir, git };
}

test('warm blob pack cache hits without re-reading clean source files and stays sound across .ts/.tsx', (t) => {
  const shared = "const a = <T>1;\nexport * from './x';\n";
  const f = makeRepoFixture(t, {
    'src/star.ts': STAR,
    'src/plain.ts': 'export const value = 42;\n',
    'src/same.ts': shared,
    'src/same.tsx': shared,
  });
  const uncached = withCacheEnv({ SISO_WILDCARD_BARREL_CACHE: '0' }, () => scanWildcardCheckout(f.root, ['--full']));
  const cold = withCacheEnv({ SISO_WILDCARD_BARREL_CACHE_DIR: f.cacheDir }, () => scanWildcardCheckout(f.root, ['--full']));
  assert.deepEqual(cold, uncached);
  assert.deepEqual(cold, { ...counts(STAR, 'src/star.ts'), ...counts("export * from './x';", 'src/same.ts') });

  const packs = readdirSync(f.cacheDir).filter((name) => name.endsWith('.pack'));
  assert.equal(packs.length, 1);
  const packName = packs[0];
  assert.ok(packName !== undefined);
  assert.equal(statSync(join(f.cacheDir, packName)).mode & 0o777, 0o600);

  const child = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
const realRead = fs.readFileSync;
const readSrc = [];
fs.readFileSync = function (p, ...rest) {
  const s = String(p);
  if (s.includes(${JSON.stringify(join(f.root, 'src'))})) readSrc.push(s);
  return realRead.call(this, p, ...rest);
};
syncBuiltinESMExports();
const { scanWildcardCheckout } = await import(${JSON.stringify(GATE_URL)});
const got = scanWildcardCheckout(${JSON.stringify(f.root)}, ['--full']);
assert.deepEqual(readSrc, []);
process.stdout.write(JSON.stringify(got));
`,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SISO_TEST_OBS_DIR: '',
      SISO_WILDCARD_BARREL_CACHE: '',
      SISO_WILDCARD_BARREL_CACHE_DIR: f.cacheDir,
      SISO_WILDCARD_BARREL_CACHE_READ_ONLY: '',
      SISO_TEST_CAS_DIR: '',
      SISO_TEST_CAS_READ_ONLY: '',
    },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, JSON.stringify(cold));
});

test('corrupt or tampered pack files fail closed and self-heal on writable runs', (t) => {
  const f = makeRepoFixture(t, { 'a.ts': STAR, 'b.ts': 'export const ok = 1;\n' });
  const want = counts(STAR, 'a.ts');
  assert.deepEqual(withCacheEnv({ SISO_WILDCARD_BARREL_CACHE_DIR: f.cacheDir }, () => scanWildcardCheckout(f.root, ['--full'])), want);
  const packName = readdirSync(f.cacheDir).find((name) => name.endsWith('.pack'));
  assert.ok(packName !== undefined);
  const packPath = join(f.cacheDir, packName);
  const original = readFileSync(packPath, 'utf8');
  const [rawHeader = '', rawBody = ''] = original.split('\n');
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const withBody = (header: Record<string, unknown>, body: string) => `${JSON.stringify({ ...header, checksum: sha(body) })}\n${body}\n`;

  const badCases = [
    '',
    'not-json',
    `${rawHeader}\n{}\n`,
    withBody({ schema: 'siso.wildcard-barrels/0', rulesDigest: '0'.repeat(64) }, rawBody),
  ];
  for (const bad of badCases) {
    writeFileSync(packPath, bad);
    assert.deepEqual(
      withCacheEnv({ SISO_WILDCARD_BARREL_CACHE_DIR: f.cacheDir, SISO_WILDCARD_BARREL_CACHE_READ_ONLY: '1' }, () => scanWildcardCheckout(f.root, ['--full'])),
      want,
    );
    assert.equal(readFileSync(packPath, 'utf8'), bad);
    assert.deepEqual(
      withCacheEnv({ SISO_WILDCARD_BARREL_CACHE_DIR: f.cacheDir }, () => scanWildcardCheckout(f.root, ['--full'])),
      want,
    );
    assert.equal(readFileSync(packPath, 'utf8'), original);
  }
});

test('CLI catches new wildcard re-exports, allows named exports, and ratchets baseline down', (t) => {
  const f = makeRepoFixture(t, {
    'src/legacy.ts': STAR,
    'src/clean.ts': "export { alpha } from './alpha.ts';\n",
  });
  const baselinePath = join(f.root, 'wildcard-baseline.json');
  writeFileSync(baselinePath, `${JSON.stringify({ schema: WILDCARD_BARREL_SCHEMA, counts: counts(STAR, 'src/legacy.ts') }, null, 2)}\n`);

  const runCli = (args: readonly string[]) => {
    let stdout = '';
    let stderr = '';
    const code = withCacheEnv({ SISO_WILDCARD_BARREL_CACHE: '0' }, () =>
      wildcardBarrelMain(['--repo', f.root, '--baseline', 'wildcard-baseline.json', ...args], (s) => { stdout += s; }, (s) => { stderr += s; }));
    return { code, stdout, stderr };
  };

  // Grandfathered edge + clean named re-export passes.
  const ok = runCli([]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /PASS\s+wildcard-barrels: ok/);

  // Adding a new wildcard export fails and refuses --rebaseline.
  writeFileSync(join(f.root, 'src/clean.ts'), "export * from './alpha.ts';\n");
  const red = runCli([]);
  assert.equal(red.code, 1);
  assert.match(red.stderr, /increased from 0 to 1/);
  assert.equal(runCli(['--rebaseline']).code, 1);

  // Removing both wildcards allows --rebaseline to shrink to 0 entries.
  writeFileSync(join(f.root, 'src/clean.ts'), "export { alpha } from './alpha.ts';\n");
  writeFileSync(join(f.root, 'src/legacy.ts'), "export { beta } from './a';\n");
  assert.equal(runCli(['--strict-stale']).code, 1);
  const shrunk = runCli(['--rebaseline']);
  assert.equal(shrunk.code, 0, shrunk.stderr);
  assert.deepEqual(parseWildcardBaseline(readFileSync(baselinePath, 'utf8')), {});
  assert.equal(existsSync(baselinePath), true);
  assert.equal(runCli(['--strict-stale']).code, 0);
});
