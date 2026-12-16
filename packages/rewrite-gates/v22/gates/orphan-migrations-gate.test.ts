import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { checkOrphanMigrations, checkOrphanMigrationsAt } from './orphan-migrations-gate.ts';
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
});
