// Tests for hybrid legacy 4-digit + UTC 14-digit timestamp SQL migration guard.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  claimOf,
  describeMigrationCollision,
  detectMigrationCollisions,
  migrationsMain,
} from './migration-guard.ts';

function initMigrationRepo(t: TestContext): { readonly dir: string; readonly git: (...args: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'siso-mig-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    PATH: process.env['PATH'],
    HOME: dir,
    TZ: 'UTC',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  };
  const git = (...args: string[]): string =>
    execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'ci-test');
  git('config', 'user.email', 'ci@localhost.invalid');
  mkdirSync(join(dir, 'db/migrations'), { recursive: true });
  writeFileSync(join(dir, 'db/migrations/0001_init.sql'), 'CREATE TABLE items (id bigint PRIMARY KEY);\n');
  writeFileSync(join(dir, 'db/migrations/0273_legacy_tail.sql'), 'CREATE TABLE tags (id bigint PRIMARY KEY);\n');
  writeFileSync(join(dir, 'db/migrations/20261227101500_orders.sql'), 'CREATE TABLE orders (id bigint PRIMARY KEY);\n');
  git('add', '.');
  git('commit', '-q', '-m', 'seed migrations');
  return { dir, git };
}

test('claimOf parses legacy 4-digit and valid UTC 14-digit timestamps while rejecting invalid calendar dates', () => {
  const seq = claimOf('db/migrations/core/0273_legacy.sql');
  assert.deepEqual(seq, {
    dir: 'db/migrations/core',
    number: 273,
    prefix: '0273',
    format: 'sequential',
    file: 'db/migrations/core/0273_legacy.sql',
  });

  const ts = claimOf('db/migrations/core/20261227101500_add_billing.sql');
  assert.deepEqual(ts, {
    dir: 'db/migrations/core',
    number: 20261227101500,
    prefix: '20261227101500',
    format: 'timestamp',
    file: 'db/migrations/core/20261227101500_add_billing.sql',
  });

  // Leap day 2024-02-29 is valid; 2026-02-29 is not.
  assert.equal(claimOf('db/migrations/20240229235959_leap.sql')?.prefix, '20240229235959');
  assert.equal(claimOf('db/migrations/20260229120000_non_leap.sql'), null);
  assert.equal(claimOf('db/migrations/20261399259999_bad.sql'), null);
  assert.equal(claimOf('db/migrations/20261345120000_bad.sql'), null);
  assert.equal(claimOf('db/migrations/20260015120000_bad_month.sql'), null);
  assert.equal(claimOf('db/migrations/20260431120000_bad_day.sql'), null);
  assert.equal(claimOf('db/migrations/20261227240000_bad_hour.sql'), null);
  assert.equal(claimOf('db/migrations/20261227126000_bad_min.sql'), null);
  assert.equal(claimOf('db/migrations/20261227120060_bad_sec.sql'), null);

  // Mode filtering.
  assert.equal(claimOf('db/migrations/20261227101500_add.sql', 'db/migrations', 'sequential'), null);
  assert.equal(claimOf('db/migrations/0001_init.sql', 'db/migrations', 'timestamp'), null);
});

test('valid hybrid transition passes with parallel UTC timestamp PRs and mixed legacy numbering', () => {
  const trunk = [
    'db/migrations/0001_init.sql',
    'db/migrations/0273_legacy_tail.sql',
    'db/migrations/9000_high_legacy.sql',
  ];
  const collisions = detectMigrationCollisions(
    trunk,
    [
      { pr: 101, files: ['db/migrations/20261227101500_feat_a.sql'] },
      { pr: 102, files: ['db/migrations/20261227101501_feat_b.sql'] },
      { pr: 103, files: ['db/migrations/20261227101502_feat_c.sql'] },
      { pr: 104, files: ['db/migrations/20261227101503_feat_d.sql'] },
    ],
    { rootDir: 'db/migrations', mode: 'hybrid', frozenThrough: 9000 },
  );
  assert.deepEqual(collisions, []);
});

test('duplicate timestamps fail across trunk, sibling PRs, and same PR with exact UTC rollover nextFree', () => {
  const trunk = [
    'db/migrations/0001_init.sql',
    'db/migrations/20261227101559_existing.sql',
  ];
  const collisions = detectMigrationCollisions(
    trunk,
    [
      {
        pr: 20,
        files: [
          'db/migrations/20261227101559_dup_trunk.sql',
          'db/migrations/20261231235959_year_end_a.sql',
          'db/migrations/20261231235959_year_end_b.sql',
        ],
      },
      {
        pr: 21,
        files: ['db/migrations/20261231235959_year_end_c.sql'],
      },
    ],
    { rootDir: 'db/migrations', mode: 'hybrid' },
  );
  assert.deepEqual(collisions.map((c) => c.kind), ['pr-vs-trunk', 'pr-internal', 'pr-vs-pr']);
  const first = collisions[0];
  const second = collisions[1];
  const third = collisions[2];
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  assert.equal(first.nextFree, 20261227101600);
  assert.equal(second.nextFree, 20270101000000);
  assert.equal(third.nextFree, 20270101000000);
  assert.match(describeMigrationCollision(first), /20261227101600/);
  assert.match(describeMigrationCollision(third), /20270101000000/);
});

test('invalid calendar timestamps, frozen-prefix violations, and strict chronological ordering fail closed', () => {
  const trunk = [
    'db/migrations/0001_init.sql',
    'db/migrations/0273_legacy.sql',
    'db/migrations/20261227101500_existing_ts.sql',
  ];
  const bad = detectMigrationCollisions(
    trunk,
    [
      {
        pr: 30,
        files: [
          'db/migrations/20261345120000_bad_month_day.sql',
          'db/migrations/20261399259999_all_bad.sql',
          'db/migrations/20260229120000_non_leap.sql',
          'db/migrations/0274_backslide_seq.sql',
        ],
      },
    ],
    { rootDir: 'db/migrations', mode: 'hybrid', frozenThrough: 273 },
  );
  assert.deepEqual(
    bad.map((c) => [c.file.split('/').pop(), c.kind]),
    [
      ['0274_backslide_seq.sql', 'invalid-prefix'],
      ['20260229120000_non_leap.sql', 'invalid-timestamp'],
      ['20261345120000_bad_month_day.sql', 'invalid-timestamp'],
      ['20261399259999_all_bad.sql', 'invalid-timestamp'],
    ],
  );

  // Older timestamp allowed by default (parallel PRs), rejected when strictChronological is enabled.
  const relaxed = detectMigrationCollisions(
    trunk,
    [{ pr: 31, files: ['db/migrations/20261227090000_earlier_branch.sql'] }],
    { rootDir: 'db/migrations', mode: 'hybrid' },
  );
  assert.deepEqual(relaxed, []);

  const strict = detectMigrationCollisions(
    trunk,
    [{ pr: 31, files: ['db/migrations/20261227090000_earlier_branch.sql'] }],
    { rootDir: 'db/migrations', mode: 'hybrid', strictChronological: true },
  );
  assert.equal(strict.length, 1);
  assert.equal(strict[0]?.kind, 'out-of-order');
  assert.equal(strict[0]?.nextFree, 20261227101501);
});

test('mutated and deleted committed migrations fail in pure API and real git migrationsMain CLI', (t) => {
  const trunk = [
    'db/migrations/0001_init.sql',
    'db/migrations/20261227101500_orders.sql',
  ];
  const pure = detectMigrationCollisions(
    trunk,
    [
      {
        pr: 40,
        files: [],
        modified: ['db/migrations/20261227101500_orders.sql'],
        deleted: ['db/migrations/0001_init.sql'],
      },
    ],
    { rootDir: 'db/migrations', mode: 'hybrid' },
  );
  assert.deepEqual(pure.map((c) => c.kind), ['deleted-migration', 'mutated-migration']);

  const { dir, git } = initMigrationRepo(t);
  const runCli = (extra: readonly string[] = []): { readonly code: number; readonly out: string } => {
    let out = '';
    const code = migrationsMain(
      ['--base', 'main', '--root', dir, '--mode', 'hybrid', '--frozen-through', '0273', ...extra],
      dir,
      (s) => { out += s; },
    );
    return { code, out };
  };

  // 1. Valid forward timestamp addition passes.
  git('checkout', '-q', '-b', 'feat/valid-ts', 'main');
  writeFileSync(join(dir, 'db/migrations/20261227101600_invoices.sql'), 'CREATE TABLE invoices (id bigint PRIMARY KEY);\n');
  git('add', '.');
  git('commit', '-q', '-m', 'add valid timestamp migration');
  const valid = runCli();
  assert.equal(valid.code, 0, valid.out);
  assert.match(valid.out, /clean/);

  // 2. Mutating committed timestamp migration fails closed.
  git('checkout', '-q', '-b', 'feat/mutate-ts', 'main');
  writeFileSync(join(dir, 'db/migrations/20261227101500_orders.sql'), 'CREATE TABLE orders (id bigint PRIMARY KEY, edited boolean);\n');
  git('add', '.');
  git('commit', '-q', '-m', 'edit existing timestamp migration');
  const mutated = runCli();
  assert.equal(mutated.code, 1, mutated.out);
  assert.match(mutated.out, /mutated-migration/);

  // 3. Deleting committed timestamp migration fails closed.
  git('checkout', '-q', '-b', 'feat/delete-ts', 'main');
  unlinkSync(join(dir, 'db/migrations/20261227101500_orders.sql'));
  git('add', '-A');
  git('commit', '-q', '-m', 'delete existing timestamp migration');
  const deleted = runCli();
  assert.equal(deleted.code, 1, deleted.out);
  assert.match(deleted.out, /deleted-migration/);

  // 4. Adding invalid timestamp fails closed.
  git('checkout', '-q', '-b', 'feat/invalid-ts', 'main');
  writeFileSync(join(dir, 'db/migrations/20261345120000_bad.sql'), 'SELECT 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'add invalid timestamp');
  const invalid = runCli();
  assert.equal(invalid.code, 1, invalid.out);
  assert.match(invalid.out, /invalid-timestamp/);

  // 5. Adding legacy 4-digit migration past frozenThrough fails closed.
  git('checkout', '-q', '-b', 'feat/frozen-seq', 'main');
  writeFileSync(join(dir, 'db/migrations/0274_legacy.sql'), 'SELECT 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'add frozen 4-digit migration');
  const frozen = runCli();
  assert.equal(frozen.code, 1, frozen.out);
  assert.match(frozen.out, /invalid-prefix/);

  // 6. Strict chronological ordering rejects older timestamp via CLI flag.
  git('checkout', '-q', '-b', 'feat/old-ts', 'main');
  writeFileSync(join(dir, 'db/migrations/20261227090000_older.sql'), 'SELECT 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'add older timestamp');
  assert.equal(runCli().code, 0);
  const olderStrict = runCli(['--strict-order']);
  assert.equal(olderStrict.code, 1, olderStrict.out);
  assert.match(olderStrict.out, /out-of-order/);

  // 7. Renaming a committed timestamp migration is caught as deleted-migration.
  git('checkout', '-q', '-b', 'feat/rename-ts', 'main');
  git('mv', 'db/migrations/20261227101500_orders.sql', 'db/migrations/20261227101500_orders_renamed.sql');
  git('commit', '-q', '-m', 'rename committed timestamp migration');
  const renamed = runCli();
  assert.equal(renamed.code, 1, renamed.out);
  assert.match(renamed.out, /deleted-migration/);

  // 8. Editing a committed legacy 4-digit migration fails closed.
  git('checkout', '-q', '-b', 'feat/edit-legacy', 'main');
  writeFileSync(join(dir, 'db/migrations/0001_init.sql'), 'CREATE TABLE items (id bigint PRIMARY KEY, x int);\n');
  git('add', '.');
  git('commit', '-q', '-m', 'edit committed legacy migration');
  const legacyEdit = runCli();
  assert.equal(legacyEdit.code, 1, legacyEdit.out);
  assert.match(legacyEdit.out, /mutated-migration/);

  // 9. CLI flag validation (--mode, --frozen-through, --help).
  let helpOut = '';
  assert.equal(migrationsMain(['--help'], dir, (s) => { helpOut += s; }), 0);
  assert.match(helpOut, /--mode hybrid\|sequential\|timestamp/);
  assert.match(helpOut, /--frozen-through/);
  let badModeOut = '';
  assert.equal(migrationsMain(['--base', 'main', '--root', dir, '--mode', 'bogus'], dir, (s) => { badModeOut += s; }), 2);
  assert.match(badModeOut, /--mode must be/);
  let badFrozenOut = '';
  assert.equal(migrationsMain(['--base', 'main', '--root', dir, '--frozen-through', 'abc'], dir, (s) => { badFrozenOut += s; }), 2);
  assert.match(badFrozenOut, /--frozen-through/);
});

test('legacy 4-digit sequential checks remain 100% backwards-compatible', () => {
  const trunk = ['db/migrations/core/0001_init.sql', 'db/migrations/core/0002_users.sql'];
  const collisions = detectMigrationCollisions(trunk, [
    {
      pr: 10,
      files: [
        'db/migrations/core/0001_below.sql',
        'db/migrations/core/0002_dup_trunk.sql',
        'db/migrations/core/0003_a.sql',
        'db/migrations/core/0003_b.sql',
      ],
    },
    { pr: 11, files: ['db/migrations/core/0003_conflict_pr.sql'] },
  ]);
  assert.deepEqual(collisions.map((c) => c.kind), ['pr-vs-trunk', 'pr-vs-trunk', 'pr-internal', 'pr-vs-pr']);
  const fourth = collisions[3];
  assert.ok(fourth !== undefined);
  assert.equal(fourth.nextFree, 4);
  assert.equal(
    describeMigrationCollision(fourth),
    'PR #11 db/migrations/core/0003_conflict_pr.sql: pr-vs-pr with PR #10 db/migrations/core/0003_a.sql; renumber it to 0004',
  );
});
