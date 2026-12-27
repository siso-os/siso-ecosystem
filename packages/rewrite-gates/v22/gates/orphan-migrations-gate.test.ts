import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { checkOrphanMigrationPaths, checkOrphanMigrations, checkOrphanMigrationsAt } from './orphan-migrations-gate.ts';
import { codes, tempTree, tree } from './test-util.ts';

const opts = { roots: ['db/migrations/app', 'db/migrations/ledger/'], allow: ['docs/archive'] };

describe('orphan-migrations-gate', () => {
  test('passes when every numbered migration sits in a registered root', () => {
    const r = checkOrphanMigrations(tree({
      'db/migrations/app/0001_init.sql': 'create table a (id int);',
      'db/migrations/ledger/0001_init.sql': 'create table l (id int);',
      'db/seed.sql': 'insert into a values (1);',
      'docs/archive/0007_old.sql': '-- kept for history',
    }), opts);
    assert.deepEqual(codes(r), []);
    assert.equal(r.ok, true);
    assert.equal(r.stats['registered'], 2);
  });

  test('FAILS on a planted owed/ migration the migrator never applies', () => {
    const r = checkOrphanMigrations(tree({
      'db/migrations/app/0001_init.sql': 'create table a (id int);',
      'service/db/owed/0239_add_column.sql': 'alter table a add column b int;',
    }), opts);
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ['orphan-migration']);
    assert.equal(r.findings[0]?.subject, 'service/db/owed/0239_add_column.sql');
  });

  test('FAILS on a numbered file nested one level below a root, and on duplicate numbers', () => {
    const r = checkOrphanMigrations(tree({
      'db/migrations/app/0001_init.sql': '',
      'db/migrations/app/0001_again.sql': '',
      'db/migrations/app/later/0002_x.sql': '',
    }), opts);
    assert.deepEqual(codes(r), ['duplicate-number', 'orphan-migration']);
  });

  test('warns softly when roots are declared but empty', () => {
    const r = checkOrphanMigrations(tree({}), opts);
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), ['empty-roots']);
  });

  test('reads a real directory tree and skips fixtures folders', () => {
    const t = tempTree({
      'db/migrations/app/0001_init.sql': 'select 1;',
      'feature/sql/0300_orphan.sql': 'select 1;',
      'pkg/fixtures/db/0001_fixture.sql': 'select 1;',
    });
    after(() => t.cleanup());
    const r = checkOrphanMigrationsAt(t.dir, opts);
    assert.deepEqual(r.findings.map((f) => f.subject), ['feature/sql/0300_orphan.sql']);
  });

  test('checks path iterables directly without file contents', () => {
    const r = checkOrphanMigrationPaths([
      'db/migrations/app/0001_init.sql',
      'owed/0009_missing.sql',
    ], opts);
    assert.equal(r.ok, false);
    assert.deepEqual(r.findings.map((f) => f.subject), ['owed/0009_missing.sql']);
  });

  test('git-backed listing preserves untracked files, skips deleted files, symlinks, and skip dirs', () => {
    const t = tempTree({
      'db/migrations/app/0001_init.sql': 'select 1;',
      'db/migrations/app/0002_deleted.sql': 'select 1;',
      'db/migrations/app/0003_link.sql': 'select 1;',
      'node_modules/pkg/0004_skip.sql': 'select 1;',
      'pkg/fixtures/0005_skip.sql': 'select 1;',
    });
    after(() => t.cleanup());
    const git = (...args: string[]): void => {
      execFileSync('git', ['-C', t.dir, ...args], { stdio: 'ignore' });
    };
    git('init');
    git('config', 'user.name', 'gate-test');
    git('config', 'user.email', 'gate-test@localhost.invalid');
    git('add', 'db/migrations/app/0001_init.sql', 'db/migrations/app/0002_deleted.sql', 'db/migrations/app/0003_link.sql');
    git('commit', '-m', 'init');
    rmSync(join(t.dir, 'db/migrations/app/0002_deleted.sql'));
    rmSync(join(t.dir, 'db/migrations/app/0003_link.sql'));
    symlinkSync(join(t.dir, 'db/migrations/app/0001_init.sql'), join(t.dir, 'db/migrations/app/0003_link.sql'));
    mkdirSync(join(t.dir, 'owed'), { recursive: true });
    writeFileSync(join(t.dir, 'owed/0006_untracked.sql'), 'select 1;');
    const r = checkOrphanMigrationsAt(t.dir, opts);
    assert.equal(r.ok, false);
    assert.deepEqual(r.findings.map((f) => f.subject), ['owed/0006_untracked.sql']);
    assert.equal(r.stats['registered'], 1);
  });
});
