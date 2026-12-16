import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertNotSuperuser, scanPgSuperuserTests } from './non-superuser-guard.ts';

// Built by concatenation so this file is not itself a superuser-connecting test.
const SUPER_URL = ['postgres:', '//', 'postgres@127.0.0.1:5432/app'].join('');

test('runtime: is_superuser on, rolsuper true and the pg text forms all throw loudly', async () => {
  for (const v of ['on', 'ON', ' on ', 'true', 't']) await assert.rejects(assertNotSuperuser(() => v), /is a superuser/, v);
  await assert.rejects(assertNotSuperuser(async () => 'on'), /SET ROLE/);
});

test('runtime: off, false and f pass, sync or async', async () => {
  for (const v of ['off', 'false', 'f', ' Off ']) await assert.doesNotReject(assertNotSuperuser(() => v), v);
  await assert.doesNotReject(assertNotSuperuser(async () => 'off'));
});

test('runtime: an empty or unknown answer is refused, never assumed safe; a throwing query propagates', async () => {
  await assert.rejects(assertNotSuperuser(() => ''), /cannot tell/);
  await assert.rejects(assertNotSuperuser(() => 'maybe'), /cannot tell/);
  await assert.rejects(assertNotSuperuser(() => { throw new Error('connection refused'); }), /connection refused/);
});

test('static: a test connecting as postgres with no restricted role is a finding at the connecting line', () => {
  const text = `import { connect } from './db.ts';\nconst c = connect('${SUPER_URL}');\nawait c.query('select 1');\n`;
  const f = scanPgSuperuserTests([{ file: 'a.test.ts', text }]);
  assert.equal(f.length, 1);
  assert.equal(f[0]?.code, 'PG_SUPERUSER_ONLY');
  assert.equal(f[0]?.line, 2);
});

test('static: each superuser spelling is caught', () => {
  const pgUser = 'postgres';
  const spellings = [`-U ${pgUser} -d app`, `{ user: '${pgUser}', host: 'x' }`, `PGUSER=${pgUser} psql`, SUPER_URL];
  for (const s of spellings) assert.equal(scanPgSuperuserTests([{ file: 'x.test.ts', text: s }]).length, 1, s);
});

test('static: SET ROLE, a restricted role or assertNotSuperuser makes the same connection clean', () => {
  const extras = ['await c.query("SET ROLE app_user")', 'await c.query("set local role app_user")', 'await assertNotSuperuser(q)', 'const r = "app_user"'];
  for (const extra of extras) {
    assert.deepEqual(scanPgSuperuserTests([{ file: 'ok.test.ts', text: `connect('${SUPER_URL}');\n${extra}\n` }]), [], extra);
  }
});

test('static: a test with no postgres connection at all is clean; findings are per file', () => {
  const files = [{ file: 'plain.test.ts', text: 'assert.equal(1, 1)' }, { file: 'bad.test.ts', text: SUPER_URL }, { file: 'bad2.test.ts', text: SUPER_URL }];
  assert.deepEqual(scanPgSuperuserTests(files).map((f) => f.file), ['bad.test.ts', 'bad2.test.ts']);
});
