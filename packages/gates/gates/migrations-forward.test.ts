import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { parseConfig } from '../config.ts';
import { runGates } from '../engine.ts';
import { buildFrozenLedger, lintMigration, statements } from './migrations-forward.ts';
import type { LintOptions } from './migrations-forward.ts';

const TODAY = '2026-12-27';
const O: LintOptions = { priorFunctions: new Set(), allowMarker: 'sql-lint:', contractMarker: 'contract:', reasonMin: 12, runnerSetsTimeouts: true };
const temps: string[] = [];
after(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });

function makeDir(prefix: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

function withEnv<T>(patch: Readonly<Record<string, string | undefined>>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k];
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
  });
}

test('statements: fast splitter handles $1 params, $$ bodies, notes, block comments and CRLF', () => {
  const sql = [
    '-- note line 1',
    '-- note line 2',
    'SELECT $1, $2, $10;',
    '/* leading block */',
    '/* inline */ CREATE FUNCTION public.f(x int) RETURNS int AS $fn$',
    '  BEGIN',
    '    RETURN $1 + 1;',
    '  END;',
    '$fn$ LANGUAGE plpgsql;',
    'SELECT 42;',
  ].join('\r\n');
  const stmts = statements(sql);
  assert.equal(stmts.length, 3);
  assert.equal(stmts[0]?.line, 3);
  assert.deepEqual(stmts[0]?.notes, ['-- note line 1', '-- note line 2']);
  assert.equal(stmts[1]?.line, 5);
  assert.equal(stmts[2]?.line, 10);
});

test('cache: warm hit returns byte-identical findings and metrics without rewriting the cache file', async () => {
  const cacheDir = makeDir('siso-mig-cache-');
  const repo = makeDir('siso-mig-repo-', {
    'db/migrations/0001_init.sql': 'CREATE TABLE items (id int PRIMARY KEY);\n',
    'db/migrations/0002_lock.sql': 'ALTER TABLE items ALTER COLUMN id SET NOT NULL;\n',
    'db/migrations/0003_fn.sql': 'CREATE FUNCTION public.bump(x int) RETURNS int AS $$ SELECT $1 + 1 $$ LANGUAGE sql;\n',
  });
  const cfg = parseConfig({ migrations: { dirs: [{ dir: 'db/migrations', runnerSetsTimeouts: false }] } });
  const cacheFile = join(cacheDir, 'migrations-forward-v1.json');

  await withEnv({ SISO_GATES_CACHE_DIR: cacheDir, SISO_GATES_NO_CACHE: undefined, SISO_DOCTOR_NO_CACHE: undefined }, async () => {
    const uncached = await withEnv({ SISO_GATES_NO_CACHE: '1' }, () => runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY }));
    assert.equal(existsSync(cacheFile), false, 'no-cache must not create a cache file');

    const cold = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(cold.findings, uncached.findings);
    assert.deepEqual(cold.metrics['migrations-forward'], uncached.metrics['migrations-forward']);
    assert.equal(existsSync(cacheFile), true);
    const mode = statSync(cacheFile).mode & 0o777;
    assert.equal(mode, 0o600, `expected cache mode 0600, got ${mode.toString(8)}`);
    const mtime1 = statSync(cacheFile).mtimeMs;
    const ino1 = statSync(cacheFile).ino;

    const warm = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(warm.findings, uncached.findings);
    assert.deepEqual(warm.metrics['migrations-forward'], uncached.metrics['migrations-forward']);
    assert.equal(statSync(cacheFile).mtimeMs, mtime1, 'pure cache hit must not rewrite cache file');
    assert.equal(statSync(cacheFile).ino, ino1, 'pure cache hit must not replace cache file');
  });
});

test('cache: editing 1 byte of a cached migration invalidates immediately and keeps frozen/structural checks live', async () => {
  const cacheDir = makeDir('siso-mig-inv-cache-');
  const shipped = 'ALTER TABLE items ALTER COLUMN name SET NOT NULL;\n';
  const ledger = buildFrozenLedger([{ path: 'db/migrations/0001_shipped.sql', text: shipped }], { ...O, runnerSetsTimeouts: true });
  const repo = makeDir('siso-mig-inv-repo-', {
    'ledger.json': JSON.stringify(ledger),
    'db/migrations/0001_shipped.sql': shipped,
    'db/migrations/0002_safe.sql': 'CREATE TABLE notes (id int);\n',
    'db/migrations/0003_ok.sql': 'SELECT 1;\n',
  });
  const cfg = parseConfig({
    migrations: { frozenLedger: 'ledger.json', dirs: [{ dir: 'db/migrations', pinnedDuplicates: ['9999'], runnerSetsTimeouts: true }] },
  });

  await withEnv({ SISO_GATES_CACHE_DIR: cacheDir, SISO_GATES_NO_CACHE: undefined, SISO_DOCTOR_NO_CACHE: undefined }, async () => {
    const r1 = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(r1.findings.map((f) => `${f.rule} ${f.file}`).toSorted(), ['migrations/stale-pin db/migrations']);
    assert.equal(r1.metrics['migrations-forward']?.['frozenFiles'], 1);

    // Edit 1 byte on the safe migration to drop a table and edit 1 byte on the shipped migration (trailing space).
    writeFileSync(join(repo, 'db/migrations/0002_safe.sql'), 'DROP   TABLE notes;\n');
    writeFileSync(join(repo, 'db/migrations/0001_shipped.sql'), `${shipped} `);
    writeFileSync(join(repo, 'db/migrations/0005_gap.sql'), 'SELECT 2;\n');
    writeFileSync(join(repo, 'db/migrations/0005_dup.sql'), 'SELECT 3;\n');
    writeFileSync(join(repo, 'db/migrations/bad name.sql'), 'SELECT 4;\n');

    const r2 = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    const rules = r2.findings.map((f) => `${f.rule} ${f.file}`).toSorted();
    assert.deepEqual(rules, [
      'migrations/bad-name db/migrations/bad name.sql',
      'migrations/drop-table db/migrations/0002_safe.sql',
      'migrations/duplicate-number db/migrations/0005_gap.sql',
      'migrations/frozen-edited db/migrations/0001_shipped.sql',
      'migrations/gap db/migrations/0005_dup.sql',
      'migrations/set-not-null db/migrations/0001_shipped.sql',
      'migrations/stale-pin db/migrations',
    ]);
    assert.equal(r2.metrics['migrations-forward']?.['frozenFiles'], 0);
  });
});

test('cache: CREATE OR REPLACE FUNCTION preserves exact n-minus-1 parity whether prior function exists or not', async () => {
  const cacheDir = makeDir('siso-mig-fn-cache-');
  const firstDef = 'CREATE FUNCTION public.calc(x int) RETURNS int AS $$ SELECT $1 $$ LANGUAGE sql;\n';
  const replaceDef = 'CREATE OR REPLACE FUNCTION public.calc(x int) RETURNS int AS $$ SELECT $1 + 1 $$ LANGUAGE sql;\n';
  const withPrior = makeDir('siso-mig-fn-with-', {
    'db/migrations/0001_def.sql': firstDef,
    'db/migrations/0002_rep.sql': replaceDef,
  });
  const withoutPrior = makeDir('siso-mig-fn-without-', {
    'db/migrations/0001_other.sql': 'CREATE TABLE t (id int);\n',
    'db/migrations/0002_rep.sql': replaceDef,
  });
  const cfg = parseConfig({ migrations: { dirs: [{ dir: 'db/migrations', runnerSetsTimeouts: true }] } });

  await withEnv({ SISO_GATES_CACHE_DIR: cacheDir, SISO_GATES_NO_CACHE: undefined, SISO_DOCTOR_NO_CACHE: undefined }, async () => {
    const uncachedWith = await withEnv({ SISO_GATES_NO_CACHE: '1' }, () => runGates(withPrior, cfg, { only: ['migrations-forward'], today: TODAY }));
    const uncachedWithout = await withEnv({ SISO_GATES_NO_CACHE: '1' }, () => runGates(withoutPrior, cfg, { only: ['migrations-forward'], today: TODAY }));
    assert.deepEqual(uncachedWith.findings.map((f) => `${f.rule} ${f.file}`), ['migrations/n-minus-1 db/migrations/0002_rep.sql']);
    assert.deepEqual(uncachedWithout.findings, []);

    const coldWith = await runGates(withPrior, cfg, { only: ['migrations-forward'], today: TODAY });
    const warmWith = await runGates(withPrior, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(coldWith.findings, uncachedWith.findings);
    assert.deepEqual(warmWith.findings, uncachedWith.findings);

    // Same 0002_rep.sql content without the earlier function definition must miss the prior variant and produce [].
    const coldWithout = await runGates(withoutPrior, cfg, { only: ['migrations-forward'], today: TODAY });
    const warmWithout = await runGates(withoutPrior, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(coldWithout.findings, []);
    assert.deepEqual(warmWithout.findings, []);

    // Re-running withPrior must still hit the original variant and report n-minus-1.
    const warmWithAgain = await runGates(withPrior, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(warmWithAgain.findings, uncachedWith.findings);
  });
});

test('cache: corrupt cache JSON fails closed cleanly, and NO_CACHE / SISO_CACHE_DIR flags are honored', async () => {
  const cacheDir = makeDir('siso-mig-corrupt-cache-');
  const altCacheDir = makeDir('siso-mig-alt-cache-');
  const repo = makeDir('siso-mig-corrupt-repo-', {
    'db/migrations/0001_bad.sql': 'DROP TABLE legacy;\n',
  });
  const cfg = parseConfig({ migrations: { dirs: [{ dir: 'db/migrations', runnerSetsTimeouts: true }] } });
  const cacheFile = join(cacheDir, 'migrations-forward-v1.json');

  writeFileSync(cacheFile, '{not-valid-json');
  await withEnv({ SISO_GATES_CACHE_DIR: cacheDir, SISO_GATES_NO_CACHE: undefined, SISO_DOCTOR_NO_CACHE: undefined }, async () => {
    const r = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(r.findings.map((f) => f.rule), ['migrations/drop-table']);
    assert.deepEqual(r.findings.map((f) => f.line), [1]);
    // Corrupt file should be healed cleanly by the atomic rewrite.
    const warm = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(warm.findings, r.findings);
  });

  // Wrong schema / tampered entry fails closed.
  writeFileSync(cacheFile, JSON.stringify({ v: 1, ruleVersion: 'stale', entries: 'bad' }));
  await withEnv({ SISO_GATES_CACHE_DIR: cacheDir, SISO_GATES_NO_CACHE: undefined, SISO_DOCTOR_NO_CACHE: undefined }, async () => {
    const r = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(r.findings.map((f) => f.rule), ['migrations/drop-table']);
  });

  // SISO_DOCTOR_NO_CACHE=1 disables caching too.
  await withEnv({ SISO_GATES_CACHE_DIR: undefined, SISO_CACHE_DIR: altCacheDir, SISO_GATES_NO_CACHE: undefined, SISO_DOCTOR_NO_CACHE: '1' }, async () => {
    const r = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(r.findings.map((f) => f.rule), ['migrations/drop-table']);
    assert.equal(existsSync(join(altCacheDir, 'gates', 'migrations-forward-v1.json')), false);
  });

  // SISO_CACHE_DIR fallback writes under <dir>/gates/migrations-forward-v1.json.
  await withEnv({ SISO_GATES_CACHE_DIR: undefined, SISO_CACHE_DIR: altCacheDir, SISO_GATES_NO_CACHE: undefined, SISO_DOCTOR_NO_CACHE: undefined }, async () => {
    const r = await runGates(repo, cfg, { only: ['migrations-forward'], today: TODAY });
    assert.deepEqual(r.findings.map((f) => f.rule), ['migrations/drop-table']);
    assert.equal(existsSync(join(altCacheDir, 'gates', 'migrations-forward-v1.json')), true);
  });

  // Direct lintMigration parity check for sql-lint markers.
  assert.deepEqual(lintMigration('-- sql-lint: allow drop-table removed in previous release\nDROP TABLE legacy;\n', O), []);
});
