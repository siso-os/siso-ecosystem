import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkForUpdateLockSafety, findPgBin, pgBinCandidates } from './find-pg-bin.ts';
import type { FindPgBinOptions } from './find-pg-bin.ts';

const HOME = '/srv/fakehome';
const MISE = `${HOME}/.local/share/mise/installs/postgres`;

function world(present: readonly string[], extra: Partial<FindPgBinOptions> = {}): FindPgBinOptions {
  const files = new Set(present);
  return {
    env: { PATH: '' },
    home: HOME,
    exists: (p) => files.has(p),
    listDir: (d) => (d === MISE ? ['15.4', '16.2', '16.10'] : []),
    versionOf: () => null,
    ...extra,
  };
}

describe('findPgBin', () => {
  test('explicit PG_BIN wins over every other dir', () => {
    const o = world(['/pin/bin/psql', '/opt/homebrew/opt/postgresql@16/bin/psql'], { env: { PG_BIN: '/pin/bin', PATH: '' }, platform: 'darwin' });
    assert.equal(findPgBin('psql', o), '/pin/bin/psql');
  });
  test('mise PG16 installs come numerically newest-first from homedir, never 15.x', () => {
    const o = world([`${MISE}/16.2/bin/initdb`, `${MISE}/16.10/bin/initdb`, `${MISE}/15.4/bin/initdb`], { platform: 'linux' });
    assert.equal(findPgBin('initdb', o), `${MISE}/16.10/bin/initdb`);
    assert.ok(!pgBinCandidates(o).some((c) => c.dir.includes('15.4')));
  });
  test('planted: a darwin Homebrew path is never handed out on linux, and vice versa', () => {
    const brew = '/opt/homebrew/opt/postgresql@16/bin/pg_ctl';
    const deb = '/usr/lib/postgresql/16/bin/pg_ctl';
    assert.equal(findPgBin('pg_ctl', world([brew], { platform: 'linux' })), null);
    assert.equal(findPgBin('pg_ctl', world([deb], { platform: 'darwin' })), null);
    assert.equal(findPgBin('pg_ctl', world([brew, deb], { platform: 'darwin' })), brew);
    assert.equal(findPgBin('pg_ctl', world([brew, deb], { platform: 'linux' })), deb);
  });
  test('/usr/bin and PATH dirs need a 16.x --version; another major is refused', () => {
    const v = (n: string) => (): string => `psql (PostgreSQL) ${n}\n`;
    assert.equal(findPgBin('psql', world(['/usr/bin/psql'], { platform: 'linux', versionOf: v('16.4') })), '/usr/bin/psql');
    assert.equal(findPgBin('psql', world(['/usr/bin/psql'], { platform: 'linux', versionOf: v('17.1') })), null);
    const path = world(['/tools/pg/psql'], { platform: 'linux', env: { PATH: '/tools/pg' }, versionOf: v('16.0') });
    assert.equal(findPgBin('psql', path), '/tools/pg/psql');
  });
  test('nothing installed resolves to null, never throws', () => {
    assert.equal(findPgBin('psql', world([], { platform: 'win32' })), null);
  });
});

describe('checkForUpdateLockSafety (WH-02 R4)', () => {
  test('planted: a FOR UPDATE that serializes a non-key write is flagged and rewritten', () => {
    const sql = 'SELECT balance FROM wallets WHERE id = $1\nFOR UPDATE OF wallets;\nUPDATE wallets SET balance = balance - $2 WHERE id = $1;';
    const r = checkForUpdateLockSafety(sql, ['id']);
    assert.equal(r.safe, false);
    assert.deepEqual(r.findings.map((f) => f.line), [2]);
    assert.match(r.fixed, /^FOR NO KEY UPDATE OF wallets;$/m);
    assert.equal(checkForUpdateLockSafety(r.fixed, ['id']).safe, true);
  });
  test('a key update or a delete keeps FOR UPDATE; policy DDL is not a lock', () => {
    assert.equal(checkForUpdateLockSafety('SELECT 1 FROM t WHERE id = $1 FOR UPDATE; UPDATE t SET "id" = $2 WHERE id = $1;', ['id']).safe, true);
    assert.equal(checkForUpdateLockSafety('SELECT 1 FROM t WHERE id = 1 FOR UPDATE; DELETE FROM t WHERE id = 1;').safe, true);
    assert.equal(checkForUpdateLockSafety('CREATE POLICY p ON t AS RESTRICTIVE FOR UPDATE USING (true);').safe, true);
    assert.equal(checkForUpdateLockSafety('SELECT 1 FROM t FOR NO KEY UPDATE').safe, true);
  });
  test('two locks in one script are both flagged and both rewritten', () => {
    const r = checkForUpdateLockSafety('SELECT 1 FROM a FOR UPDATE;\nSELECT 2 FROM b for update;');
    assert.equal(r.findings.length, 2);
    assert.equal(r.fixed, 'SELECT 1 FROM a FOR NO KEY UPDATE;\nSELECT 2 FROM b FOR NO KEY UPDATE;');
  });
});
