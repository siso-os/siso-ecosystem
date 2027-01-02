import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { main } from '../../bin/siso-db-rehearse.ts';
import { must } from '../../test-support/support.ts';
import { findPgBin, PgConn, rehearseMigrations, TempCluster, type RehearsalOptions, type RehearsalReport, type RehearsalTarget } from './index.ts';
import { pendingFiles } from './rehearsal.core.ts';

const root = mkdtempSync(join(tmpdir(), 'rehearsal-test-'));
after(() => { rmSync(root, { recursive: true, force: true }); });
const SHOP = `CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, age TEXT);
  CREATE UNIQUE INDEX users_email ON users (email);
  CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users (id), total_minor INTEGER NOT NULL);
  CREATE TABLE done (name TEXT PRIMARY KEY);
  CREATE VIEW big AS SELECT id FROM orders WHERE total_minor > 100;
  INSERT INTO users VALUES (1,'ann@example.com','41'),(2,'bo@example.com','unknown'),(3,'cy@example.com',NULL);
  INSERT INTO orders VALUES (10,1,500),(11,1,500),(12,2,90);
  INSERT INTO done VALUES ('0001_start.sql');`;

/** A repo with one pending migration, and a private folder in which every copy must appear and be gone again. */
function repo(name: string, sql: string): { dir: string; tmp: string } {
  const dir = join(root, name), tmp = join(dir, 'tmp');
  mkdirSync(join(dir, 'migrations'), { recursive: true });
  mkdirSync(tmp);
  writeFileSync(join(dir, 'migrations/0001_start.sql'), 'SELECT this_must_never_run;');
  writeFileSync(join(dir, 'migrations/0002_next.sql'), sql);
  return { dir, tmp };
}
type Try = (sql: string, more?: Partial<RehearsalOptions>) => Promise<RehearsalReport>;
const ats = (report: RehearsalReport): string[] => report.findings.map((one) => `${one.rule.replace('rehearsal/', '')} ${one.at}`);

/** The same promises on both engines. `p` is how the engine writes a table's name. */
async function keeps(attempt: Try, p: string): Promise<void> {
  const good = await attempt(`ALTER TABLE users ADD COLUMN city TEXT; CREATE TABLE notes (id INTEGER PRIMARY KEY);
    INSERT INTO orders VALUES (13,3,10); INSERT INTO done VALUES ('x')`);
  assert.deepEqual(ats(good), []);
  assert.deepEqual(good.ran.map((one) => one.file), ['migrations/0002_next.sql']);
  assert.deepEqual(good.tables.find((one) => one.table === `${p}orders`), { table: `${p}orders`, before: 3, after: 4, lost: 0 });

  const next = 'failed migrations/0002_next.sql';
  const planted: [string, string[]][] = [
    ["DELETE FROM orders WHERE id=12; UPDATE users SET age='0' WHERE age='unknown'; DROP VIEW big",
      [`dropped view:${p}big`, `rows-changed rows:${p}users`, `rows-lost rows:${p}orders`]],
    // The count of orders stays the same, so only the content gives it away.
    ['DELETE FROM orders WHERE id=12; INSERT INTO orders VALUES (14,2,90); ALTER TABLE users DROP COLUMN age',
      [`dropped column:${p}users.age`, `rows-changed rows:${p}orders`]],
    // A new name is a loss too: the version that is still running asks for the old one.
    ['DROP VIEW big; DROP TABLE orders; ALTER TABLE users RENAME TO people', [`dropped table:${p}orders`, `dropped table:${p}users`, `dropped view:${p}big`]],
    ['ALTER TABLE users ADD COLUMN broken TEXT; SELECT nothing_here FROM users', [next]],
    ["INSERT INTO users VALUES (4,'ann@example.com',NULL)", [next]],
    ['BEGIN; DELETE FROM orders', [next]],
  ];
  for (const [sql, wanted] of planted) {
    const report = await attempt(sql);
    assert.equal(report.ok, false, sql);
    assert.deepEqual(ats(report).toSorted(), wanted, sql);
    assert.doesNotMatch(JSON.stringify(report), /example\.com|unknown/, 'a report never quotes a row');
  }

  // Allowing one column to change keeps the others checked, and a permission nothing needs is refused.
  const both = 'UPDATE users SET age=NULL; DELETE FROM orders WHERE id=12', age = `values:${p}users.age`;
  assert.deepEqual(ats(await attempt(both, { allow: [age, `rows:${p}orders`, `table:${p}orders`] })), [`allow-unused table:${p}orders`]);
  assert.deepEqual(ats(await attempt(`${both}; UPDATE users SET email='x' || id`, { allow: [age] })).toSorted(),
    [`rows-changed rows:${p}users`, `rows-lost rows:${p}orders`]);
}

describe('rehearsal', { concurrency: 2 }, () => {
  test('SQLite: additions pass, each planted loss is named, and neither the original nor a copy is left changed', async () => {
    const file = join(root, 'shop.db'), db = new DatabaseSync(file);
    db.exec(`PRAGMA journal_mode=WAL; ${SHOP}`);
    let n = 0;
    const attempt: Try = async (sql, more = {}) => {
      const at = repo(`lite-${++n}`, sql);
      const report = await rehearseMigrations({ target: { kind: 'sqlite', file }, repo: at.dir, ledger: 'done.name', tmp: at.tmp, ...more });
      assert.deepEqual(readdirSync(at.tmp), [], 'the copy is deleted');
      return report;
    };
    // `db` stays open: what is still in its write-ahead log belongs to the copy too.
    await keeps(attempt, '');
    // Rebuilding a table is how SQLite changes one, and with foreign keys on, dropping the old one can take other rows along.
    assert.deepEqual(ats(await attempt(`PRAGMA foreign_keys=OFF; CREATE TABLE u2 (id INTEGER PRIMARY KEY, email TEXT, age TEXT);
      INSERT INTO u2 SELECT * FROM users; DROP TABLE users; ALTER TABLE u2 RENAME TO users;`)), ['dropped unique:users(email)']);
    assert.ok(ats(await attempt('PRAGMA foreign_keys=OFF; DELETE FROM users WHERE id=1')).includes('broken orphans'));
    for (const sql of [`ATTACH '${join(root, 'other.db')}' AS other; CREATE TABLE other.x (id)`,
      "COPY users TO PROGRAM 'cat'", "SELECT 1; SELECT lo_export(1, 'x')"]) {
      assert.match(must((await attempt(sql)).findings[0]).message, /reaches outside/);
    }
    assert.equal(existsSync(join(root, 'other.db')), false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get()?.['n'], 3);
    db.close();
  });

  test('Postgres: the same promises, on a server of its own', async () => {
    const bin = must(findPgBin(), 'PG16 binaries (pg_ctl, initdb, psql 16.x; set PG_BIN): a required host tool, never a skip');
    const live = new TempCluster(bin);
    try {
      live.start();
      const conn = await PgConn.connect({ socketDir: live.socketDir, port: live.port, database: 'postgres' });
      await conn.query('CREATE ROLE app_reader LOGIN');
      await conn.query('CREATE DATABASE shop');
      await conn.close();
      const shop = await PgConn.connect({ socketDir: live.socketDir, port: live.port, database: 'shop' });
      await shop.query(`${SHOP} GRANT SELECT ON users TO app_reader; ALTER TABLE users ENABLE ROW LEVEL SECURITY;
        CREATE POLICY own ON users USING (true); ALTER TABLE orders ADD CONSTRAINT total_ok CHECK (total_minor >= 0);`);
      const url = `postgres://postgres@localhost/shop?host=${encodeURIComponent(live.socketDir)}&port=${live.port}`;
      const target: RehearsalTarget = { kind: 'postgres', url, bin };
      let n = 0;
      const attempt: Try = async (sql, more = {}) => {
        const at = repo(`pg-${++n}`, sql), tmp = mkdtempSync(join(tmpdir(), 'rh-'));
        const report = await rehearseMigrations({ target, repo: at.dir, ledger: 'done.name', tmp, ...more });
        assert.deepEqual(readdirSync(tmp), [], 'the copy is deleted');
        rmSync(tmp, { recursive: true });
        return report;
      };
      await keeps(attempt, 'public.');
      assert.deepEqual(ats(await attempt('CREATE INDEX CONCURRENTLY o1 ON orders (user_id); CREATE INDEX CONCURRENTLY o2 ON orders (total_minor)')), []);
      const walls = await attempt(`DROP POLICY own ON users; ALTER TABLE users DISABLE ROW LEVEL SECURITY; ALTER TABLE orders DROP CONSTRAINT total_ok;
        GRANT SELECT ON orders TO app_reader`);
      assert.deepEqual(ats(walls), ['dropped constraint:public.orders.total_ok', 'dropped policy:public.users.own', 'dropped rls:public.users']);
      // Postgres puts the value itself in this message.
      const cast = must((await attempt('ALTER TABLE users ALTER COLUMN age TYPE integer USING age::integer')).findings[0]);
      assert.equal(cast.message, '22P02: a stored value does not fit');
      assert.equal((await shop.query('SELECT COUNT(*) FROM orders')).rows[0]?.[0], '3');
      await shop.close();
      await assert.rejects(rehearseMigrations({ target: { ...target, url: url.replace('shop?', 'nothing?') }, repo: root, from: '0002' }),
        /psql: .*"nothing" does not exist/);
    } finally { live.stop(); }
  });
});

test('a copy is gone even when the rehearsal is killed half-way', async () => {
  const at = repo('killed', 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n) SELECT MAX(i) FROM n'), file = join(root, 'killed.db');
  const db = new DatabaseSync(file);
  db.exec(SHOP);
  db.close();
  const script = `import { rehearseMigrations } from ${JSON.stringify(new URL('./index.ts', import.meta.url).href)};
    await rehearseMigrations({ target: { kind: 'sqlite', file: process.argv[1] }, repo: process.argv[2], ledger: 'done.name', tmp: process.argv[3] });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, file, at.dir, at.tmp], { stdio: ['ignore', 'ignore', 'pipe'] });
  const copies = (): string[] => readdirSync(at.tmp).flatMap((dir) => readdirSync(join(at.tmp, dir)));
  while (!copies().includes('after.db')) await new Promise((resolve) => { setImmediate(resolve); });
  child.kill('SIGKILL');
  // The watcher holds this pipe until it has deleted the copy.
  child.stderr.resume();
  await once(child, 'close');
  assert.deepEqual(readdirSync(at.tmp), []);
});

test('the command says what it did, and stops rather than guess which migrations are new', async () => {
  const at = repo('cli', 'DROP VIEW big; DROP TABLE orders;'), file = join(root, 'cli.db'), db = new DatabaseSync(file);
  db.exec(SHOP);
  const run = async (...args: string[]): Promise<{ code: number; out: string }> => {
    let out = '';
    const say = (text: string): void => { out += text; };
    const code = await main([...args, '--repo', at.dir], { out: say, err: say, env: { SHOP_URL: 'mysql://x/y', PG_BIN: process.env['PG_BIN'] } });
    return { code, out };
  };
  const bytes = readFileSync(file);
  const bad = await run('--sqlite', file, '--ledger', 'done.name');
  assert.equal(bad.code, 1);
  assert.match(bad.out, /✗ table:orders: table orders is gone[^]*--allow table:orders/);
  const fine = await run('--sqlite', file, '--ledger', 'done.name', '--allow', 'table:orders', '--allow', 'view:big');
  assert.equal(fine.code, 0);
  assert.match(fine.out, /ran migrations\/0002_next\.sql[^]*✓ nothing is lost: 2 tables and 4 rows/);
  assert.deepEqual(readFileSync(file), bytes);
  for (const [args, reason] of [
    [['--sqlite', file], /say which migrations are new/],
    [['--all'], /name one database/],
    [['--sqlite', `${file}.none`, '--all'], /no database at/],
    [['--sqlite', file, '--from', '0009'], /no migrations in/],
    [['--sqlite', file, '--ledger', 'users.email'], /none of them names a file here/],
    [['--postgres-env', 'NOT_SET', '--all'], /NOT_SET is not set/],
    [['--postgres-env', 'SHOP_URL', '--all'], /the address is not postgres/],
  ] as const) {
    const stopped = await run(...args);
    assert.equal(stopped.code, 2, args.join(' '));
    assert.match(stopped.out, reason);
  }
  db.exec("INSERT INTO done VALUES ('2')");
  db.close();
  assert.match((await run('--sqlite', file, '--ledger', 'done.name')).out, /nothing to rehearse/);
});

test('a ledger may name a file by path, name, number or checksum, but not by a number two files share', () => {
  const files = ['a/0001_x.sql', 'a/0002_y.sql', 'b/0002_z.sql'].map((name, i) => ({ name, sha256: `sum${i}` }));
  for (const first of ['a/0001_x.sql', '0001_x.sql', '0001_x', '0001', '1', 'sum0']) {
    assert.deepEqual(pendingFiles(files, [first]), ['a/0002_y.sql', 'b/0002_z.sql'], first);
  }
  assert.deepEqual(pendingFiles(files, ['1', '0002']), ['a/0002_y.sql', 'b/0002_z.sql']);
  assert.equal(pendingFiles(files, ['0002']), null);
  assert.deepEqual(pendingFiles(files, []), files.map((one) => one.name));
});
