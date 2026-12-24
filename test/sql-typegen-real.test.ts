// sql-typegen against a live PostgreSQL 16 and the strict type checker. The emitter's rules, without a process: sql-typegen.test.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, must, put } from '../test-support/support.ts';
import { stopWhenGone } from '../packages/db/index.ts';
import { PgError, PgWire, describeQueriesWithPg, emitTypesFromDescriptions, generateTypes, main as typegenMain, type ColumnDesc, type NamedQuery, type PgConnect } from '../packages/db/sql-typegen.ts';

const col = (name: string, oid: number, notNull = true): ColumnDesc => ({ name, oid, notNull });

// ---- emitted text really is TypeScript: compile it with the kit's own tsc ----------------------------------------------------------
const findTsc = (): string => {
  for (const c of [process.env['SISO_TSC'], join(KIT_ROOT, 'node_modules/.bin/tsc')]) if (c !== undefined && existsSync(c)) return c;
  throw new Error('typescript is a bedrock devDependency: run npm ci in siso-bedrock (or set SISO_TSC)');
};
const tsc = (dir: string, files: string[]): { status: number; out: string } => {
  put(dir, { 'tsconfig.json': { compilerOptions: { strict: true, noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, noUnusedLocals: false, target: 'es2023', lib: ['es2023'], module: 'nodenext', moduleResolution: 'nodenext', allowImportingTsExtensions: true, skipLibCheck: true, types: [], noEmit: true }, files } });
  // tsc turns on Node's module compile cache, which would leave $TMPDIR/node-compile-cache behind: off for this child
  const r = spawnSync(findTsc(), ['-p', 'tsconfig.json'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' } });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
};

test('the emitted file compiles under strict tsc; a wrongly-typed use of it does not (planted faults)', (t) => {
  const dir = makeTmp(t, 'tg');
  const types = { 50_001: { kind: 'enum', labels: ['happy', 'sad'] } } as const;
  const e = emitTypesFromDescriptions([
    { name: 'everything', params: [23, 25, 20, 1007], nullableParams: [2], columns: [col('i', 23), col('b', 20), col('t', 25), col('ts', 1184), col('flag', 16), col('u', 2950), col('n', 1700), col('j', 3802), col('arr', 1009), col('maybe', 1007, false), col('mood', 50_001), col('raw', 17, false)] },
    { name: 'nothing', params: [], columns: [] },
  ], { types });
  put(dir, {
    'types.ts': e.text,
    'good.ts': `import type { EverythingParams, EverythingRow, NothingRow, Queries } from './types.ts';
const params: EverythingParams = [1, null, '9', [1, 2]];
const row: EverythingRow = { i: 1, b: '9', t: 'x', ts: '2026-12-09T00:00:00Z', flag: true, u: 'u', n: '1.5', j: { any: 'thing' }, arr: ['a'], maybe: null, mood: 'happy', raw: null };
const q: Queries['everything']['row']['mood'] = 'sad';
const none: NothingRow[] = [];
export const used = [params, row, q, none];
`,
    'bad-extra.ts': `import type { EverythingRow } from './types.ts';\nexport const r: EverythingRow = { i: '1' } as EverythingRow;\nexport const s: number = ({} as EverythingRow).t;\n`,
    'bad-null.ts': `import type { EverythingRow } from './types.ts';\nexport const r = (x: EverythingRow): number => x.maybe.length;\n`,
    'bad-enum.ts': `import type { EverythingRow } from './types.ts';\nexport const r = (x: EverythingRow): 'happy' => x.mood;\n`,
    'bad-param.ts': `import type { EverythingParams } from './types.ts';\nexport const p: EverythingParams = [1, null, 9, [1]];\n`,
  });
  assert.equal(tsc(dir, ['types.ts', 'good.ts']).status, 0, tsc(dir, ['types.ts', 'good.ts']).out);
  for (const [bad, code] of [['bad-extra.ts', 'TS2322'], ['bad-null.ts', 'TS18047'], ['bad-enum.ts', 'TS2322'], ['bad-param.ts', 'TS2322']] as const) {
    const r = tsc(dir, ['types.ts', bad]);
    assert.notEqual(r.status, 0, `${bad} must fail the typecheck`);
    assert.match(r.out, new RegExp(code), `${bad}: ${r.out}`);
  }
});

// ---- real PostgreSQL 16 -----------------------------------------------------------------------------------------------------------
function findPg16(): string | null {
  const roots: string[] = [];
  if (process.env['PG_BIN'] !== undefined) roots.push(process.env['PG_BIN']);
  const mise = join(homedir(), '.local/share/mise/installs/postgres');
  if (existsSync(mise)) for (const v of readdirSync(mise).filter((d) => /^16(\.|$)/.test(d)).toSorted().toReversed()) roots.push(join(mise, v, 'bin'));
  roots.push('/usr/lib/postgresql/16/bin', ...(process.env['PATH'] ?? '').split(':').filter(Boolean));
  for (const r of roots) {
    if (!existsSync(join(r, 'initdb')) || !existsSync(join(r, 'pg_ctl')) || !existsSync(join(r, 'postgres'))) continue;
    const v = spawnSync(join(r, 'postgres'), ['--version'], { encoding: 'utf8' });
    if (v.status === 0 && /\) 16\./.test(v.stdout)) return r;
  }
  return null;
}

interface Cluster { readonly socketDir: string; readonly port: number; readonly admin: PgConnect }
/** A throwaway cluster: trust for postgres, scram-sha-256 for everyone else, unix socket only; stopped and deleted in t.after. */
function startCluster(t: TestContext, bin: string): Cluster {
  const root = mkdtempSync(join(tmpdir(), 'siso-bedrock-pg-'));
  const data = join(root, 'data');
  const port = 30_000 + Math.floor(Math.random() * 20_000);
  const run = (cmd: string, args: string[]): void => { const r = spawnSync(join(bin, cmd), args, { encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}${r.stdout}`); };
  stopWhenGone(bin, data, root);
  run('initdb', ['-D', data, '-A', 'trust', '-U', 'postgres', '--no-sync']);
  writeFileSync(join(data, 'pg_hba.conf'), 'local all postgres trust\nlocal all all scram-sha-256\n');
  chmodSync(join(data, 'pg_hba.conf'), 0o600);
  // one hook, in this order: stop the postmaster first, only then delete its directory (the reverse leaks a running postgres)
  t.after(() => { spawnSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop'], { encoding: 'utf8' }); rmSync(root, { recursive: true, force: true }); });
  run('pg_ctl', ['-D', data, '-o', `-p ${port} -c listen_addresses='' -c unix_socket_directories=${root} -c fsync=off -c max_connections=20`, '-w', '-l', join(root, 'log'), 'start']);
  return { socketDir: root, port, admin: { socketDir: root, port, user: 'postgres', database: 'postgres' } };
}
const ddl = async (c: PgConnect, ...sql: string[]): Promise<void> => { const w = await PgWire.connect(c); try { for (const s of sql) await w.simple(s); } finally { w.close(); } };
const scalar = async (c: PgConnect, sql: string): Promise<string> => { const w = await PgWire.connect(c); try { return must((await w.simple(sql))[0]?.[0]); } finally { w.close(); } };

const SCHEMA = [
  `CREATE TYPE mood AS ENUM ('happy', 'sad')`,
  `CREATE DOMAIN email AS text CHECK (position('@' in value) > 1)`,
  `CREATE TABLE creators (id bigserial PRIMARY KEY, handle text NOT NULL, bio text, age int4 NOT NULL, score float8, balance numeric(12,2) NOT NULL, ext uuid NOT NULL, born date, seen timestamptz,
     tags text[] NOT NULL DEFAULT '{}', ids int4[], meta jsonb NOT NULL DEFAULT '{}', active bool NOT NULL, mood mood NOT NULL, contact email, raw bytea, small int2 NOT NULL DEFAULT 1, made timestamp NOT NULL DEFAULT now())`,
  `CREATE TABLE shows (id serial PRIMARY KEY, creator_id bigint NOT NULL REFERENCES creators(id), title text NOT NULL)`,
];
const QUERIES: NamedQuery[] = [
  { name: 'getCreator', sql: 'SELECT id, handle, bio, age, score, balance, ext, born, seen, tags, ids, meta, active, mood, contact, raw, small, made FROM creators WHERE id = $1' },
  { name: 'getCreatorStar', sql: 'SELECT * FROM creators WHERE id = $1' },
  { name: 'insertCreator', sql: 'INSERT INTO creators (handle, age, balance, ext, active, mood) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', nullableParams: [] },
  { name: 'insertShow', sql: 'INSERT INTO shows (creator_id, title) VALUES ($1, $2)' },
  { name: 'listShows', sql: 'SELECT c.handle, s.title FROM creators c LEFT JOIN shows s ON s.creator_id = c.id WHERE c.age > $1' },
  { name: 'countCreators', sql: 'SELECT count(*) AS n FROM creators', notNullColumns: ['n'] },
  { name: 'countLoose', sql: 'SELECT count(*) AS n FROM creators' },
  { name: 'tagsAny', sql: 'SELECT id FROM creators WHERE $1::text[] && tags OR $2::int4[] IS NULL' },
];

const PG = findPg16();
{ // a required host tool, never a skip: without PG16 these tests fail on `must`, they are never left unregistered
  test('live PostgreSQL 16: Parse/Describe a real schema (enum, domain, arrays, NOT NULL, outer join, INSERT ... RETURNING), emit, and the emitted file compiles', async (t) => {
    const c = startCluster(t, must(PG, 'PG16 binaries (initdb, pg_ctl, postgres 16.x; set PG_BIN): a required host tool, never a skip'));
    await ddl(c.admin, ...SCHEMA);
    const d = await describeQueriesWithPg(c.admin, [...QUERIES, { name: 'broken', sql: 'SELECT nope FROM creators' }, { name: 'badSyntax', sql: 'SELEKT 1' }]);
    assert.deepEqual(d.failures.map((f) => [f.name, f.sqlstate]).toSorted((x, y) => (x.join(',') < y.join(',') ? -1 : x.join(',') > y.join(',') ? 1 : 0)), [['badSyntax', '42601'], ['broken', '42703']]);
    assert.match(must(d.failures.find((f) => f.name === 'broken')).message, /column "nope" does not exist/);
    assert.deepEqual(d.descriptions.map((x) => x.name).toSorted(), ['countCreators', 'countLoose', 'getCreator', 'getCreatorStar', 'insertCreator', 'insertShow', 'listShows', 'tagsAny']);
    assert.equal(must(d.descriptions.find((x) => x.name === 'insertShow')).columns.length, 0, 'an INSERT without RETURNING has no result columns');

    const emitted = emitTypesFromDescriptions(d.descriptions, { types: d.types });
    assert.deepEqual(emitted.unmapped, [], 'every OID in this schema mapped');
    const text = emitted.text;
    const row = (name: string): string => must(new RegExp(`export interface ${name}Row \\{\\n([\\s\\S]*?)\\n\\}`).exec(text))[1] ?? '';
    const get = row('GetCreator');
    for (const want of ['readonly id: string;', 'readonly handle: string;', 'readonly bio: string | null;', 'readonly age: number;', 'readonly score: number | null;', 'readonly balance: string;', 'readonly ext: string;', 'readonly born: string | null;', 'readonly seen: string | null;',
      'readonly tags: string[];', 'readonly ids: number[] | null;', 'readonly meta: unknown;', 'readonly active: boolean;', 'readonly mood: "happy" | "sad";', 'readonly contact: string | null;', 'readonly raw: Uint8Array | null;', 'readonly small: number;', 'readonly made: string;']) {
      assert.ok(get.includes(want), `GetCreatorRow lacks "${want}":\n${get}`);
    }
    assert.match(text, /export type GetCreatorParams = readonly \[p1: string\];/);
    assert.match(text, /export type InsertCreatorParams = readonly \[p1: string, p2: number, p3: string, p4: string, p5: boolean, p6: "happy" \| "sad"\];/);
    assert.match(text, /export interface InsertCreatorRow \{\n {2}readonly id: string;\n\}/);
    assert.match(text, /export type InsertShowRow = never; \/\/ no result rows/);
    assert.match(text, /export type InsertShowParams = readonly \[p1: string, p2: string\];/);
    assert.match(text, /export type TagsAnyParams = readonly \[p1: string\[\], p2: number\[\]\];/);
    assert.match(row('ListShows'), /readonly title: string \| null;/, 'the outer side of a LEFT JOIN is nullable');
    assert.match(row('ListShows'), /readonly handle: string \| null;/, 'conservative: every column of an outer-join query may be null');
    assert.match(row('CountCreators'), /readonly n: string;/, 'notNullColumns pins count(*) non-null (int8 -> string)');
    assert.match(row('CountLoose'), /readonly n: string \| null;/, 'an expression is nullable unless pinned');
    assert.equal(get, row('GetCreatorStar').split('\n').filter((l) => /\b(?:id|handle|bio|age|score|balance|ext|born|seen|tags|ids|meta|active|mood|contact|raw|small|made):/.test(l)).join('\n'));
    assert.equal(emitTypesFromDescriptions(d.descriptions.toReversed(), { types: d.types }).text, text, 'byte-stable across runs and input order');
    assert.ok(emitTypesFromDescriptions(d.descriptions, { types: d.types, int8: 'bigint' }).text.includes('readonly id: bigint;'));

    // PREPARE never runs the statement: the INSERT was described, and nothing was written.
    assert.equal(await scalar(c.admin, 'SELECT count(*) FROM creators'), '0');
    assert.equal(await scalar(c.admin, 'SELECT count(*) FROM shows'), '0');

    // compile it: a consumer that reads the columns the schema has
    const dir = makeTmp(t, 'tg');
    put(dir, { 'types.ts': text, 'use.ts': `import type { GetCreatorRow, GetCreatorStarRow, InsertCreatorParams } from './types.ts';\nexport const name = (r: GetCreatorRow): string => r.handle;\nexport const bio = (r: GetCreatorRow): string => r.bio ?? '';\nexport const star = (r: GetCreatorStarRow): string => r.handle;\nexport const ins: InsertCreatorParams = ['a', 1, '1.50', '00000000-0000-0000-0000-000000000000', true, 'happy'];\n` });
    const ok = tsc(dir, ['types.ts', 'use.ts']);
    assert.equal(ok.status, 0, ok.out);

    // PLANTED FAULT 1: relax NOT NULL on handle -> regenerate -> the consumer that assumed `string` no longer compiles
    await ddl(c.admin, 'ALTER TABLE creators ALTER COLUMN handle DROP NOT NULL');
    const relaxed = await generateTypes(c.admin, QUERIES.filter((q) => q.name === 'getCreator'));
    put(dir, { 'types.ts': relaxed.text });
    const nul = tsc(dir, ['types.ts', 'use.ts']);
    assert.notEqual(nul.status, 0, 'a nullability change must break the consumer');
    assert.match(nul.out, /use\.ts\(\d+,\d+\): error TS2322: Type 'string \| null' is not assignable to type 'string'/);
    await ddl(c.admin, 'ALTER TABLE creators ALTER COLUMN handle SET NOT NULL');

    // PLANTED FAULT 2: rename the column. SELECT * regenerates with the new name, so `r.handle` stops compiling...
    await ddl(c.admin, 'ALTER TABLE creators RENAME COLUMN handle TO display_name');
    const renamed = await generateTypes(c.admin, QUERIES.filter((q) => q.name === 'getCreatorStar'));
    assert.ok(renamed.text.includes('readonly display_name: string;') && !renamed.text.includes('readonly handle:'));
    put(dir, { 'types.ts': renamed.text.replace(/GetCreatorStar/g, 'GetCreatorStar'), 'use-star.ts': `import type { GetCreatorStarRow } from './types.ts';\nexport const star = (r: GetCreatorStarRow): string => r.handle;\n` });
    const broke = tsc(dir, ['types.ts', 'use-star.ts']);
    assert.notEqual(broke.status, 0, 'a renamed column must break typecheck');
    assert.match(broke.out, /use-star\.ts\(2,\d+\): error TS2339: Property 'handle' does not exist on type 'GetCreatorStarRow'/);
    // ...and the explicit-column query no longer prepares at all: generation fails loudly instead of emitting stale types.
    await assert.rejects(generateTypes(c.admin, QUERIES.filter((q) => q.name === 'getCreator')), /1 query\(ies\) do not prepare:\n {2}getCreator \[42703\] column "handle" does not exist/);
    // the control: after fixing the consumer, it compiles again
    put(dir, { 'use-star.ts': `import type { GetCreatorStarRow } from './types.ts';\nexport const star = (r: GetCreatorStarRow): string => r.display_name;\n` });
    assert.equal(tsc(dir, ['types.ts', 'use-star.ts']).status, 0);
  });

  test('live PostgreSQL 16: SCRAM-SHA-256 login works, a wrong or missing password is refused; the CLI writes the same file', async (t) => {
    const c = startCluster(t, must(PG, 'PG16 binaries (initdb, pg_ctl, postgres 16.x; set PG_BIN): a required host tool, never a skip'));
    await ddl(c.admin, `CREATE ROLE app LOGIN PASSWORD 'planted-pw-1'`, 'CREATE TABLE t (id int4 PRIMARY KEY, label text)', 'GRANT SELECT ON t TO app');
    const app: PgConnect = { socketDir: c.socketDir, port: c.port, user: 'app', database: 'postgres', password: 'planted-pw-1' };
    const ok = await generateTypes(app, [{ name: 'one', sql: 'SELECT 1 AS one' }, { name: 'rows', sql: 'SELECT id, label FROM t' }]);
    assert.match(ok.text, /export interface OneRow \{\n {2}readonly one: number \| null;\n\}/);
    assert.match(ok.text, /export interface RowsRow \{\n {2}readonly id: number;\n {2}readonly label: string \| null;\n\}/);
    await assert.rejects(PgWire.connect({ ...app, password: 'wrong' }), (e: unknown) => e instanceof PgError && e.sqlstate === '28P01');
    const { password: _drop, ...noPw } = app;
    await assert.rejects(PgWire.connect(noPw), /wants a password/);
    await assert.rejects(PgWire.connect({ socketDir: c.socketDir, port: c.port + 1, user: 'app', database: 'postgres', password: 'x', timeoutMs: 2000 }), /ENOENT|ECONNREFUSED/);
    // CLI
    const dir = makeTmp(t, 'tg');
    put(dir, { 'q.json': [{ name: 'rows', sql: 'SELECT id, label FROM t' }] });
    const r = spawnSync(process.execPath, [join(KIT_ROOT, 'packages/db/sql-typegen.ts'), '--queries', join(dir, 'q.json'), '--out', join(dir, 'out.ts'), '--socket-dir', c.socketDir, '--port', String(c.port), '--user', 'app'], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'planted-pw-1' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /1 queries -> /);
    assert.equal(readFileSync(join(dir, 'out.ts'), 'utf8'), emitTypesFromDescriptions((await describeQueriesWithPg(app, [{ name: 'rows', sql: 'SELECT id, label FROM t' }])).descriptions).text);
    const bad = spawnSync(process.execPath, [join(KIT_ROOT, 'packages/db/sql-typegen.ts'), '--queries', join(dir, 'q.json'), '--out', join(dir, 'out2.ts'), '--socket-dir', c.socketDir, '--port', String(c.port), '--user', 'app'], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'wrong' } });
    assert.equal(bad.status, 1);
    assert.ok(!existsSync(join(dir, 'out2.ts')));
    assert.equal(await typegenMain([]), 2);
  });
}

test('PostgreSQL 16 is a required host tool (PG_BIN, mise or PATH): the live tests above always run, never a skip', () => {
  assert.match(spawnSync(join(must(PG, 'PG16 binaries: a required host tool'), 'postgres'), ['--version'], { encoding: 'utf8' }).stdout, /\) 16\./);
});
