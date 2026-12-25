// Tests for pg16-template-pool: deterministic migration-hash invalidation on single-byte .sql edits,
// real PG16 DDL (rejecting PG18-only file_copy_method='clone'), tmpfs resolution, and embedded-postgres (PG 16.15.0) hook.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { describe, test } from 'node:test';
import { makeTmp } from '../../test-support/harness.ts';
import {
  assertPg16CloneSql,
  buildPg16CloneSql,
  buildPg16DropCloneSql,
  buildPg16TemplateSql,
  computeMigrationHash,
  createEmbeddedPostgres16Driver,
  createSystemPg16Driver,
  EMBEDDED_POSTGRES_16_VERSION,
  findSystemPg16BinDir,
  parsePg16Version,
  PG16_MAJOR,
  Pg16TemplatePool,
  resolvePg16StorageDir,
  templateNameForHash,
  type MigrationHashManifest,
  type Pg16CloneStrategy,
  type Pg16DbLease,
  type Pg16Driver,
  type Pg16DriverSession,
  type Pg16DriverStartOptions,
  type Pg16PoolStats,
  type Pg16StorageMode,
  type ResolvedStorageDir,
  type TmpfsOptions,
} from './pg16-template.api.ts';

interface RecordedSqlCall {
  readonly database: string;
  readonly sql: string;
}

/** In-process PG16 driver harness that records start options + DDL/migration calls and validates PG16 constraints. */
function makeRecordingPg16Driver(version = '16.15', majorVersion = 16): {
  readonly driver: Pg16Driver;
  readonly calls: RecordedSqlCall[];
  readonly starts: Pg16DriverStartOptions[];
  readonly templates: Set<string>;
  readonly clones: Set<string>;
} {
  const calls: RecordedSqlCall[] = [];
  const starts: Pg16DriverStartOptions[] = [];
  const templates = new Set<string>();
  const clones = new Set<string>();
  const driver: Pg16Driver = {
    kind: 'embedded-postgres-16',
    expectedVersion: version,
    start(opts: Pg16DriverStartOptions): Promise<Pg16DriverSession> {
      starts.push(opts);
      return Promise.resolve({
        kind: 'embedded-postgres-16',
        version,
        majorVersion,
        port: opts.port,
        socketDir: opts.socketDir,
        superuser: opts.superuser,
        execSql(database: string, sql: string): Promise<string> {
          assertPg16CloneSql(sql);
          calls.push({ database, sql });
          const createTmpl = /^CREATE DATABASE (tmpl_[a-z0-9_]+);$/.exec(sql.trim());
          if (createTmpl?.[1] !== undefined) templates.add(createTmpl[1]);
          const dropDb = /^DROP DATABASE IF EXISTS ([a-z0-9_]+) WITH \(FORCE\);$/.exec(sql.trim());
          if (dropDb?.[1] !== undefined) {
            templates.delete(dropDb[1]);
            clones.delete(dropDb[1]);
          }
          const cloneMatch = /^CREATE DATABASE (pg16_t_[a-z0-9_]+) TEMPLATE (tmpl_[a-z0-9_]+) STRATEGY (FILE_COPY|WAL_LOG);$/.exec(sql.trim());
          if (cloneMatch?.[1] !== undefined) clones.add(cloneMatch[1]);
          return Promise.resolve('OK\n');
        },
        stop: () => Promise.resolve(),
      });
    },
  };
  return { driver, calls, starts, templates, clones };
}

/** Writes fast POSIX-shell fake PG 16.15.0 binaries (`postgres`, `initdb`, `pg_ctl`, `psql`) into a temp dir. */
function writeExecutablePg16BinDir(binDir: string, versionLabel = 'postgres (PostgreSQL) 16.15'): string {
  mkdirSync(binDir, { recursive: true });
  const logFile = join(binDir, 'pg-invocations.log');
  const writeSh = (name: string, body: string): void => {
    const p = join(binDir, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`, 'utf8');
    chmodSync(p, 0o755);
  };
  writeSh('postgres', `printf '%s\\n' ${JSON.stringify(versionLabel)}`);
  writeSh(
    'initdb',
    `if [ "$LC_ALL" != "C" ] || [ "$TZ" != "UTC" ]; then printf 'bad-env\\n' >&2; exit 2; fi
while [ "$#" -gt 0 ]; do if [ "$1" = "-D" ]; then mkdir -p "$2"; break; fi; shift; done
printf 'initdb\\n' >> ${JSON.stringify(logFile)}`,
  );
  writeSh(
    'pg_ctl',
    `last=""; for a in "$@"; do last="$a"; done
printf 'pg_ctl:%s\\n' "$last" >> ${JSON.stringify(logFile)}`,
  );
  writeSh(
    'psql',
    `db=""; prev=""
for a in "$@"; do if [ "$prev" = "-d" ]; then db="$a"; fi; prev="$a"; done
sql=$(tr '\\n' ' ')
case "$sql" in *FAIL_SQL*) printf 'syntax error near FAIL_SQL\\n' >&2; exit 1 ;; esac
printf 'psql:%s:%s\\n' "$db" "$sql" >> ${JSON.stringify(logFile)}
printf 'OK\\n'`,
  );
  return logFile;
}

describe('pg16-template-pool', { concurrency: true }, () => {
  test('PG16 version parser and clone SQL guard accept PG16 and strictly reject invalid identifiers & PG18 options', () => {
    assert.equal(PG16_MAJOR, 16);
    assert.equal(EMBEDDED_POSTGRES_16_VERSION, '16.15.0');
    assert.deepEqual(parsePg16Version('postgres (PostgreSQL) 16.15'), { version: '16.15', major: 16 });
    assert.deepEqual(parsePg16Version('16.15.0'), { version: '16.15.0', major: 16 });
    assert.throws(() => parsePg16Version('postgres (PostgreSQL) 15.8'), /PostgreSQL 16\.x is required/);
    assert.throws(() => parsePg16Version('postgres (PostgreSQL) 18.0'), /PostgreSQL 16\.x is required/);

    const hash = 'a'.repeat(64);
    const tmpl = templateNameForHash('billing', hash);
    assert.equal(tmpl, `tmpl_billing_${'a'.repeat(16)}`);
    assert.throws(() => templateNameForHash('Bad-Prefix', hash), /invalid template prefix/);
    assert.throws(() => templateNameForHash('app', 'not-hex'), /64 lowercase hex/);

    const ddl = buildPg16TemplateSql(tmpl);
    assert.equal(ddl.create, `CREATE DATABASE ${tmpl};`);
    assert.equal(ddl.seal, `ALTER DATABASE ${tmpl} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false;`);
    assert.equal(ddl.drop, `DROP DATABASE IF EXISTS ${tmpl} WITH (FORCE);`);
    assert.throws(() => buildPg16TemplateSql('bad-tmpl'), /invalid template identifier/);

    const cloneFileCopy = buildPg16CloneSql('pg16_t_1_aaaaaaaa', tmpl, 'FILE_COPY');
    assert.equal(cloneFileCopy, `CREATE DATABASE pg16_t_1_aaaaaaaa TEMPLATE ${tmpl} STRATEGY FILE_COPY;`);
    const cloneWalLog = buildPg16CloneSql('pg16_t_2_aaaaaaaa', tmpl, 'WAL_LOG');
    assert.equal(cloneWalLog, `CREATE DATABASE pg16_t_2_aaaaaaaa TEMPLATE ${tmpl} STRATEGY WAL_LOG;`);
    assert.equal(buildPg16DropCloneSql('pg16_t_1_aaaaaaaa'), 'DROP DATABASE IF EXISTS pg16_t_1_aaaaaaaa WITH (FORCE);');

    assert.throws(
      () => assertPg16CloneSql("CREATE DATABASE t1 TEMPLATE tmpl_a WITH (file_copy_method='clone');"),
      /PG18-only file_copy_method=clone is forbidden/,
    );
    assert.throws(() => buildPg16CloneSql('bad-db', tmpl), /invalid clone identifier/);
    assert.throws(() => buildPg16CloneSql('pg16_t_1_aaaaaaaa', 'bad-tmpl'), /invalid template identifier/);
    assert.throws(() => buildPg16DropCloneSql('bad-clone'), /invalid clone identifier/);
  });

  test('PLANTED single-byte migration edit invalidates template hash, drops stale template, and rebuilds new PG16 template', async (t) => {
    const dir = makeTmp(t, 'pg16-migrations');
    const migrationsDir = join(dir, 'migrations');
    const emptyDir = join(dir, 'empty-migrations');
    mkdirSync(join(migrationsDir, '003_nested'), { recursive: true });
    mkdirSync(emptyDir, { recursive: true });
    const mig1 = join(migrationsDir, '001_init.sql');
    writeFileSync(mig1, 'CREATE TABLE accounts (id BIGSERIAL PRIMARY KEY);\n');
    const mig2 = join(migrationsDir, '002_users.sql');
    writeFileSync(mig2, 'CREATE TABLE users (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL);\n');
    writeFileSync(join(migrationsDir, '003_nested', '01_idx.sql'), 'CREATE INDEX users_email_idx ON users(email);\n');
    // Non-.sql file must be ignored by computeMigrationHash
    writeFileSync(join(migrationsDir, 'README.txt'), 'not a sql migration\n');

    // Validation errors on computeMigrationHash
    assert.throws(() => computeMigrationHash(join(dir, 'nonexistent')), /migrationsDir does not exist/);
    assert.throws(() => computeMigrationHash(mig1), /migrationsDir does not exist/);
    assert.throws(() => computeMigrationHash(emptyDir), /no \*\.sql migrations found/);

    const h1: MigrationHashManifest = computeMigrationHash(migrationsDir);
    assert.equal(h1.files.length, 3);
    assert.equal(h1.sha256, computeMigrationHash(migrationsDir).sha256);

    const strategy: Pg16CloneStrategy = 'FILE_COPY';
    const rec = makeRecordingPg16Driver('16.15.0', 16);
    assert.throws(() => new Pg16TemplatePool({ driver: rec.driver, templatePrefix: 'Bad!' }), /invalid templatePrefix/);

    const pool = new Pg16TemplatePool({
      driver: rec.driver,
      templatePrefix: 'core',
      strategy,
      baseDir: dir,
    });
    t.after(() => pool.close());

    assert.equal(pool.stats().started, false);
    assert.equal(pool.stats().closed, false);

    // Acquire #1: builds template from migrations, verifies baseDir + dataDir + default superuser + leaseId
    const lease1: Pg16DbLease = await pool.acquire(migrationsDir);
    assert.equal(pool.stats().started, true);
    assert.equal(lease1.leaseId, 'pg16-lease-1');
    assert.equal(lease1.templateReused, false);
    assert.equal(lease1.invalidatedPrevious, null);
    assert.equal(lease1.migrationSha256, h1.sha256);
    assert.equal(lease1.templateName, templateNameForHash('core', h1.sha256));
    assert.equal(lease1.strategy, 'FILE_COPY');
    assert.equal(lease1.storageMode, 'explicit');
    assert.ok(lease1.socketDir.startsWith(dir));
    assert.equal(lease1.superuser, 'postgres');
    assert.equal(rec.starts[0]?.dataDir, join(lease1.socketDir, 'data'));
    assert.equal(rec.clones.has(lease1.database), true);
    assert.equal(await lease1.execSql('SELECT 1;'), 'OK\n');
    await lease1.release();
    assert.equal(rec.clones.has(lease1.database), false, 'release() must drop the cloned DB');
    await assert.rejects(() => lease1.execSql('SELECT 1;'), /already released/);

    // Acquire #2 (unchanged migrations): cache hit! Migrations NOT re-executed
    const callsBeforeHit = rec.calls.length;
    const lease2 = await pool.acquire(migrationsDir);
    assert.equal(lease2.templateReused, true);
    assert.equal(lease2.templateName, lease1.templateName);
    assert.equal(rec.calls.length, callsBeforeHit + 1, 'only the CREATE DATABASE ... TEMPLATE clone runs on cache hit');
    await lease2.release();

    // PLANTED SINGLE-BYTE MIGRATION EDIT: flip 1 single character in 002_users.sql ('email' -> 'emai1')
    const original = readFileSync(mig2, 'utf8');
    const mutated = original.replace('email TEXT', 'emai1 TEXT');
    assert.equal(Buffer.byteLength(mutated), Buffer.byteLength(original));
    writeFileSync(mig2, mutated);

    const h2 = computeMigrationHash(migrationsDir);
    assert.notEqual(h2.sha256, h1.sha256, 'a single-byte edit must flip the migration hash');

    // Acquire #3: MUST detect staleness, invalidate old template, drop it, and build new template
    const lease3 = await pool.acquire(migrationsDir);
    assert.equal(lease3.templateReused, false);
    assert.equal(lease3.invalidatedPrevious, lease1.templateName);
    assert.notEqual(lease3.templateName, lease1.templateName);
    assert.equal(lease3.migrationSha256, h2.sha256);
    assert.equal(rec.templates.has(lease1.templateName), false, 'stale template must be dropped');
    assert.equal(rec.templates.has(lease3.templateName), true, 'new template must be active');

    const stats: Pg16PoolStats = pool.stats();
    assert.equal(stats.templateBuilds, 2);
    assert.equal(stats.templateHits, 1);
    assert.equal(stats.invalidations, 1);
    assert.equal(stats.clonesCreated, 3);
    assert.equal(stats.activeLeases, 1);

    // Leave lease3 active and call pool.close(): MUST release/drop lease3, mark closed, and block further acquires
    await pool.close();
    assert.equal(rec.clones.has(lease3.database), false, 'close() must release active leases');
    assert.equal(pool.stats().closed, true);
    assert.equal(pool.stats().activeLeases, 0);
    await assert.rejects(() => pool.acquire(migrationsDir), /pool is closed/);
  });

  test('tmpfs resolution supports writable mount, $SISO_PG_TMP, explicit baseDir prefix, non-dir rejection, and platform option', async (t) => {
    const dir = makeTmp(t, 'pg16-tmpfs');
    const ramMount = join(dir, 'fake-ramdisk');
    mkdirSync(ramMount, { recursive: true });
    const notADir = join(dir, 'regular-file');
    writeFileSync(notADir, 'x', 'utf8');

    const tmpfsCfg: TmpfsOptions = { enabled: true, mountDir: ramMount };
    const r1: ResolvedStorageDir = resolvePg16StorageDir({ tmpfs: tmpfsCfg, platform: 'darwin' });
    t.after(() => rmSync(r1.rootDir, { recursive: true, force: true }));
    const wantMode: Pg16StorageMode = 'tmpfs';
    assert.equal(r1.storageMode, wantMode);
    assert.ok(r1.rootDir.startsWith(ramMount));
    assert.ok(basename(r1.rootDir).startsWith('siso-pg16-'));

    const r2 = resolvePg16StorageDir({ tmpfs: { enabled: true }, env: { SISO_PG_TMP: ramMount }, platform: 'darwin' });
    t.after(() => rmSync(r2.rootDir, { recursive: true, force: true }));
    assert.equal(r2.storageMode, 'tmpfs');
    assert.ok(r2.rootDir.startsWith(ramMount));

    const rExplicit = resolvePg16StorageDir({ baseDir: dir });
    t.after(() => rmSync(rExplicit.rootDir, { recursive: true, force: true }));
    assert.equal(rExplicit.storageMode, 'explicit');
    assert.ok(basename(rExplicit.rootDir).startsWith('siso-pg16-'));

    const missingMount = join(dir, 'does-not-exist');
    const rFallback = resolvePg16StorageDir({
      tmpfs: { enabled: true, mountDir: missingMount, fallbackToTmpdir: true },
      baseDir: dir,
      env: {},
      platform: 'darwin',
    });
    t.after(() => rmSync(rFallback.rootDir, { recursive: true, force: true }));
    assert.equal(rFallback.storageMode, 'tmpdir-fallback');
    assert.ok(basename(rFallback.rootDir).startsWith('siso-pg16-'));

    // Passing a regular file as mountDir fails isWritableDir -> throws in strict mode
    assert.throws(
      () =>
        resolvePg16StorageDir({
          tmpfs: { enabled: true, mountDir: notADir, fallbackToTmpdir: false },
          env: {},
          platform: 'darwin',
        }),
      /no writable tmpfs mount was found/,
    );

    // Verify Pg16TemplatePool forwards opts.platform (on Linux CI, darwin avoids /dev/shm and fails closed)
    const migDir = join(dir, 'm');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(join(migDir, '01.sql'), 'SELECT 1;\n');
    const rec = makeRecordingPg16Driver('16.15', 16);
    const strictDarwinPool = new Pg16TemplatePool({
      driver: rec.driver,
      tmpfs: { enabled: true, mountDir: missingMount, fallbackToTmpdir: false },
      env: {},
      platform: 'darwin',
    });
    t.after(() => strictDarwinPool.close());
    await assert.rejects(() => strictDarwinPool.acquire(migDir), /no writable tmpfs mount was found/);
  });

  test('embedded-postgres (PG 16.15.0) & system PG16 drivers: version checks, mise numeric sort, PATH, bootstrap, and psql error', async (t) => {
    const dir = makeTmp(t, 'pg16-embedded');
    const migrationsDir = join(dir, 'sql');
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(join(migrationsDir, '001.sql'), 'CREATE TABLE items (id INT);\n');

    // Rejects non-16 version up front
    assert.throws(() => createEmbeddedPostgres16Driver({ version: '18.0.0' }), /PostgreSQL 16\.x is required/);

    // Fails closed when no binary & no bootstrap hook; checks expectedVersion & default home installDir
    const missingDriver = createEmbeddedPostgres16Driver({
      env: {},
      platform: 'linux',
      arch: 'x64',
      exists: () => false,
    });
    assert.equal(missingDriver.expectedVersion, '16.15.0');
    const missingPool = new Pg16TemplatePool({ driver: missingDriver, baseDir: dir });
    t.after(() => missingPool.close());
    await assert.rejects(
      () => missingPool.acquire(migrationsDir),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.includes(join(homedir(), '.cache', 'siso', 'bin', 'embedded-postgres', '16.15.0', 'linux-x64', 'bin')));
        return true;
      },
    );

    // Partial binDir (postgres without initdb) must NOT match and partial bootstrap dir must fail closed
    const partialDir = join(dir, 'partial-pg');
    mkdirSync(partialDir, { recursive: true });
    writeFileSync(join(partialDir, 'postgres'), '#!/bin/sh\necho 16.15\n', 'utf8');
    const partialBootstrapDriver = createEmbeddedPostgres16Driver({
      binDir: partialDir,
      cacheDir: join(dir, 'empty-cache'),
      env: {},
      home: dir,
      bootstrap: () => Promise.resolve(partialDir),
    });
    await assert.rejects(
      () => partialBootstrapDriver.start({ dataDir: join(dir, 'd0'), socketDir: dir, port: 55_410, superuser: 'postgres' }),
      /binaries not found/,
    );

    // Bootstrap hook provisions executable PG 16.15.0 binaries and runs full template pool lifecycle + psql error check
    let bootstrapInstallDir = '';
    const provisionedBinDir = join(dir, 'provisioned-pg16', 'bin');
    let logFile = '';
    const embeddedDriver = createEmbeddedPostgres16Driver({
      version: EMBEDDED_POSTGRES_16_VERSION,
      cacheDir: join(dir, 'empty-cache'),
      env: {},
      home: dir,
      platform: 'linux',
      arch: 'x64',
      bootstrap(req): Promise<string> {
        bootstrapInstallDir = req.installDir;
        logFile = writeExecutablePg16BinDir(provisionedBinDir, 'postgres (PostgreSQL) 16.15');
        return Promise.resolve(provisionedBinDir);
      },
    });
    const pool = new Pg16TemplatePool({
      driver: embeddedDriver,
      tmpfs: { enabled: true, mountDir: dir },
      port: 55_416,
      superuser: 'pgadmin',
    });
    const lease = await pool.acquire(migrationsDir);
    assert.equal(bootstrapInstallDir, join(dir, 'empty-cache', 'embedded-postgres', '16.15.0', 'linux-x64'));
    assert.equal(lease.storageMode, 'tmpfs');
    assert.equal(lease.port, 55_416);
    assert.equal(lease.superuser, 'pgadmin');
    assert.ok(lease.socketDir.startsWith(dir));
    assert.equal(pool.stats().serverVersion, '16.15');
    // Verify psql error propagates formatted message with stderr
    await assert.rejects(() => lease.execSql('FAIL_SQL;'), /pg16-template-pool: psql failed: syntax error near FAIL_SQL/);
    await lease.release();
    await pool.close();

    const log = readFileSync(logFile, 'utf8');
    assert.match(log, /initdb/);
    assert.match(log, /pg_ctl:start/);
    assert.match(log, /CREATE DATABASE tmpl_app_/);
    assert.match(log, /ALTER DATABASE tmpl_app_.*IS_TEMPLATE true ALLOW_CONNECTIONS false/);
    assert.match(log, /STRATEGY FILE_COPY/);
    assert.match(log, /pg_ctl:stop/);
    assert.equal(existsSync(lease.socketDir), false, 'close() must remove storage dir');

    // Rejects a driver claiming non-16 major version
    const wrongMajor = makeRecordingPg16Driver('18.0', 18);
    const badMajorPool = new Pg16TemplatePool({ driver: wrongMajor.driver, baseDir: dir });
    t.after(() => badMajorPool.close());
    await assert.rejects(() => badMajorPool.acquire(migrationsDir), /PG 16 is required/);

    // System PG16 discovery: mise numeric descending sort (16.15 > 16.2), linux system dir, PATH empty-segment filter, and start()
    assert.equal(findSystemPg16BinDir({ env: { PATH: '' }, home: dir, exists: () => false }), null);
    const sysMissing = createSystemPg16Driver({ env: { PATH: '' }, home: dir, exists: () => false });
    assert.equal(sysMissing.expectedVersion, '16.x');
    await assert.rejects(
      () => sysMissing.start({ dataDir: dir, socketDir: dir, port: 5432, superuser: 'postgres' }),
      /PostgreSQL 16 binaries not found/,
    );

    const miseHome = join(dir, 'mise-home');
    const mise162 = join(miseHome, '.local', 'share', 'mise', 'installs', 'postgres', '16.2', 'bin');
    const mise1615 = join(miseHome, '.local', 'share', 'mise', 'installs', 'postgres', '16.15', 'bin');
    writeExecutablePg16BinDir(mise162, 'postgres (PostgreSQL) 16.2');
    writeExecutablePg16BinDir(mise1615, 'postgres (PostgreSQL) 16.15');
    assert.deepEqual(
      findSystemPg16BinDir({ env: { PATH: '' }, home: miseHome, platform: 'darwin' }),
      { binDir: mise1615, version: '16.15' },
    );

    assert.deepEqual(
      findSystemPg16BinDir({
        env: { PATH: '' },
        home: dir,
        platform: 'linux',
        exists: (p) => p.startsWith('/usr/lib/postgresql/16/bin/'),
        versionOf: () => 'postgres (PostgreSQL) 16.14',
      }),
      { binDir: '/usr/lib/postgresql/16/bin', version: '16.14' },
    );

    assert.deepEqual(
      findSystemPg16BinDir({ env: { PATH: `${delimiter}${provisionedBinDir}` }, home: dir, platform: 'darwin' }),
      { binDir: provisionedBinDir, version: '16.15' },
    );

    const sysDriver = createSystemPg16Driver({ binDir: provisionedBinDir, env: {}, home: dir });
    const sysSession = await sysDriver.start({
      dataDir: join(dir, 'sys-data'),
      socketDir: dir,
      port: 55_417,
      superuser: 'postgres',
    });
    assert.equal(sysSession.kind, 'system-pg16');
    assert.equal(sysSession.socketDir, dir);
    assert.equal(await sysSession.execSql('postgres', 'SELECT 1;'), 'OK\n');
    await sysSession.stop();
  });
});
