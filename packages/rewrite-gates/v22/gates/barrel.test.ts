// The package barrel (packages/rewrite-gates/index.ts, the `./rewrite-gates` export) carries the four v2.2 structural
// gates next to the v1.8 five, so consumers import every gate from one door.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as pack from '../../index.ts';

test('the rewrite-gates barrel exports the four v2.2 gates and their disk wrappers as functions', () => {
  const entries = [
    pack.checkOrphanMigrations, pack.checkOrphanMigrationsAt, pack.checkSchemaKeyAlign, pack.checkSchemaKeyAlignAt,
    pack.checkSystemdContract, pack.checkSystemdContractAt, pack.checkRouteWire, pack.checkRouteWireAt,
  ];
  assert.equal(entries.length, 8);
  assert.ok(entries.every((fn) => typeof fn === 'function'));
  const r = pack.checkOrphanMigrations(new Map([['db/migrations/0001_init.sql', 'select 1;'], ['owed/0002_late.sql', 'select 1;']]), {
    roots: ['db/migrations'], allow: [],
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.findings.map((f) => f.subject), ['owed/0002_late.sql']);
});
