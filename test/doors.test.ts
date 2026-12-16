// Doors: a product repo reaches SISO Ecosystem's Bedrock library through package doors (`@siso/ecosystem/<pkg>`), never a deep path.
// Each door named in package.json `exports` must load, and the library calls the dogfood repo needed are on them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const exportsMap = (): Record<string, string> => {
  const pkg: unknown = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const ex = typeof pkg === 'object' && pkg !== null && 'exports' in pkg ? pkg.exports : null;
  assert.ok(typeof ex === 'object' && ex !== null, 'package.json has an exports map');
  return Object.fromEntries(Object.entries(ex).filter((e): e is [string, string] => typeof e[1] === 'string'));
};

test('every door in package.json exports loads by its package name', async () => {
  const doors = Object.keys(exportsMap()).filter((k) => k !== './package.json');
  assert.ok(doors.length >= 9);
  for (const d of doors) {
    const mod: unknown = await import(`@siso/ecosystem/${d.slice(2)}`);
    assert.ok(typeof mod === 'object' && mod !== null && Object.keys(mod).length > 0, `${d} exports something`);
  }
});

test('the library calls a product repo needs are on the gates and db doors', async () => {
  const gates = await import('@siso/ecosystem/gates');
  const db = await import('@siso/ecosystem/db');
  for (const fn of [gates.lintMigration, gates.buildFrozenLedger, gates.migrationDirs, gates.parseLockList, gates.loadRepoConfig, gates.runGates]) assert.equal(typeof fn, 'function');
  for (const fn of [db.checkMatrix, db.pgRoleFindings, db.findPgBin]) assert.equal(typeof fn, 'function');
  assert.equal(typeof db.PsqlSession, 'function');
  assert.equal(typeof db.TempCluster, 'function');
  assert.deepEqual(db.DEFAULT_TIERS, ['viewer', 'operator', 'admin']);
});
