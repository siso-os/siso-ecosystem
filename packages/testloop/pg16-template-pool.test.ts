// Tests for pg16-template-pool: deterministic migration-hash invalidation on single-byte .sql edits,
// real PG16 DDL (rejecting PG18-only file_copy_method='clone'), tmpfs resolution, and embedded-postgres (PG 16.15.0) hook.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** In-process PG16 driver harness that records every DDL/migration statement and validates PG16 constraints. */
function makeRecordingPg16Driver(version = '16.15', majorVersion = 16): {
  readonly driver: Pg16Driver;
  readonly calls: RecordedSqlCall[];
  readonly templates: Set<string>;
  readonly clones: Set<string>;
} {
  const calls: RecordedSqlCall[] = [];
  const templates = new Set<string>();
  const clones = new Set<string>();
  const driver: Pg16Driver = {
    kind: 'embedded-postgres-16',
    expectedVersion: version,
    start(opts: Pg16DriverStartOptions): Promise<Pg16DriverSession> {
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
  return { driver, calls, templates, clones };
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
    `while [ "$#" -gt 0 ]; do if [ "$1" = "-D" ]; then mkdir -p "$2"; break; fi; shift; done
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
printf 'psql:%s:%s\\n' "$db" "$sql" >> ${JSON.stringify(logFile)}
printf 'OK\\n'`,
  );
  return logFile;
}

describe('pg16-template-pool', { concurrency: true }, () => {
  test('PG16 version parser and clone SQL guard accept PG16 and strictly reject PG18-only file_copy_method=clone', () => {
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

    const cloneFileCopy = buildPg16CloneSql('pg16_t_1_aaaaaaaa', tmpl, 'FILE_COPY');
    assert.equal(cloneFileCopy, `CREATE DATABASE pg16_t_1_aaaaaaaa TEMPLATE ${tmpl} STRATEGY FILE_COPY;`);
    const cloneWalLog = buildPg16CloneSql('pg16_t_2_aaaaaaaa', tmpl, 'WAL_LOG');
    assert.equal(cloneWalLog, `CREATE DATABASE pg16_t_2_aaaaaaaa TEMPLATE ${tmpl} STRATEGY WAL_LOG;`);
    assert.equal(buildPg16DropCloneSql('pg16_t_1_aaaaaaaa'), 'DROP DATABASE IF EXISTS pg16_t_1_aaaaaaaa WITH (FORCE);');

    // Strictly reject PG18-only file_copy_method='clone'
    assert.throws(
      () => assertPg16CloneSql("CREATE DATABASE t1 TEMPLATE tmpl_a WITH (file_copy_method='clone');"),
      /PG18-only file_copy_method=clone is forbidden/,
    );
    assert.throws(() => buildPg16CloneSql('bad-db', tmpl), /invalid clone identifier/);
  });

  test('PLANTED single-byte migration edit invalidates template hash, drops stale template, and rebuilds new PG16 template', async (t) => {
    const dir = makeTmp(t, 'pg16-migrations');
    const migrationsDir = join(dir, 'migrations');
    mkdirSync(join(migrationsDir, '003_nested'), { recursive: true });
    writeFileSync(join(migrationsDir, '001_init.sql'), 'CREATE TABLE accounts (id BIGSERIAL PRIMARY KEY);\n');
    const mig2 = join(migrationsDir, '002_users.sql');
    writeFileSync(mig2, 'CREATE TABLE users (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL);\n');
    writeFileSync(join(migrationsDir, '003_nested', '01_idx.sql'), 'CREATE INDEX users_email_idx ON users(email);\n');

    const h1: MigrationHashManifest = computeMigrationHash(migrationsDir);
    assert.equal(h1.files.length, 3);
    assert.equal(h1.sha256, computeMigrationHash(migrationsDir).sha256);

    const strategy: Pg16CloneStrategy = 'FILE_COPY';
    const rec = makeRecordingPg16Driver('16.15.0', 16);
    const pool = new Pg16TemplatePool({
      driver: rec.driver,
      templatePrefix: 'core',
      strategy,
      baseDir: dir,
    });
    t.after(() => pool.close());

    // Acquire #1: builds template from migrations
    const lease1: Pg16DbLease = await pool.acquire(migrationsDir);
    assert.equal(lease1.templateReused, false);
    assert.equal(lease1.invalidatedPrevious, null);
    assert.equal(lease1.migrationSha256, h1.sha256);
    assert.equal(lease1.templateName, templateNameForHash('core', h1.sha256));
    assert.equal(lease1.strategy, 'FILE_COPY');
    assert.equal(await lease1.execSql('SELECT 1;'), 'OK\n');
    await lease1.release();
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
    await lease3.release();
    assert.equal(pool.stats().activeLeases, 0);
  });

  test('tmpfs resolution supports writable tmpfs mount, $SISO_PG_TMP, tmpdir fallback, and fail-closed strict mode', (t) => {
    const dir = makeTmp(t, 'pg16-tmpfs');
    const ramMount = join(dir, 'fake-ramdisk');
    mkdirSync(ramMount, { recursive: true });

    const tmpfsCfg: TmpfsOptions = { enabled: true, mountDir: ramMount };
    const r1: ResolvedStorageDir = resolvePg16StorageDir({ tmpfs: tmpfsCfg, platform: 'darwin' });
    t.after(() => rmSync(r1.rootDir, { recursive: true, force: true }));
    const wantMode: Pg16StorageMode = 'tmpfs';
    assert.equal(r1.storageMode, wantMode);
    assert.ok(r1.rootDir.startsWith(ramMount));

    const r2 = resolvePg16StorageDir({ tmpfs: { enabled: true }, env: { SISO_PG_TMP: ramMount }, platform: 'darwin' });
    t.after(() => rmSync(r2.rootDir, { recursive: true, force: true }));
    assert.equal(r2.storageMode, 'tmpfs');
    assert.ok(r2.rootDir.startsWith(ramMount));

    const missingMount = join(dir, 'does-not-exist');
    const rFallback = resolvePg16StorageDir({
      tmpfs: { enabled: true, mountDir: missingMount, fallbackToTmpdir: true },
      baseDir: dir,
      env: {},
      platform: 'darwin',
    });
    t.after(() => rmSync(rFallback.rootDir, { recursive: true, force: true }));
    assert.equal(rFallback.storageMode, 'tmpdir-fallback');

    assert.throws(
      () =>
        resolvePg16StorageDir({
          tmpfs: { enabled: true, mountDir: missingMount, fallbackToTmpdir: false },
          env: {},
          platform: 'darwin',
        }),
      /no writable tmpfs mount was found/,
    );
  });

  test('embedded-postgres (PG 16.15.0) driver hook validates version, runs bootstrap hook, and fails closed when missing', async (t) => {
    const dir = makeTmp(t, 'pg16-embedded');
    const migrationsDir = join(dir, 'sql');
    mkdirSync(migrationsDir, { recursive: true });
    writeFileSync(join(migrationsDir, '001.sql'), 'CREATE TABLE items (id INT);\n');

    // Rejects non-16 version up front
    assert.throws(() => createEmbeddedPostgres16Driver({ version: '18.0.0' }), /PostgreSQL 16\.x is required/);

    // Fails closed when no binary & no bootstrap hook
    const missingDriver = createEmbeddedPostgres16Driver({
      cacheDir: join(dir, 'empty-cache'),
      env: {},
      home: dir,
    });
    const missingPool = new Pg16TemplatePool({ driver: missingDriver, baseDir: dir });
    t.after(() => missingPool.close());
    await assert.rejects(() => missingPool.acquire(migrationsDir), /embedded-postgres PG 16\.15\.0 binaries not found/);

    // Bootstrap hook provisions executable PG 16.15.0 binaries and runs full template pool lifecycle
    let bootstrapCalledWith: string | null = null;
    const provisionedBinDir = join(dir, 'provisioned-pg16', 'bin');
    let logFile = '';
    const embeddedDriver = createEmbeddedPostgres16Driver({
      version: EMBEDDED_POSTGRES_16_VERSION,
      cacheDir: join(dir, 'empty-cache'),
      env: {},
      home: dir,
      bootstrap(req): Promise<string> {
        bootstrapCalledWith = req.version;
        logFile = writeExecutablePg16BinDir(provisionedBinDir, 'postgres (PostgreSQL) 16.15');
        return Promise.resolve(provisionedBinDir);
      },
    });
    const pool = new Pg16TemplatePool({
      driver: embeddedDriver,
      tmpfs: { enabled: true, mountDir: dir },
      port: 55_416,
    });
    const lease = await pool.acquire(migrationsDir);
    assert.equal(bootstrapCalledWith, '16.15.0');
    assert.equal(lease.storageMode, 'tmpfs');
    assert.equal(pool.stats().serverVersion, '16.15');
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

    // System PG16 discovery skips non-16 binaries and fails closed when absent
    assert.equal(findSystemPg16BinDir({ env: { PATH: '' }, home: dir, exists: () => false }), null);
    const sysMissing = createSystemPg16Driver({ env: { PATH: '' }, home: dir, exists: () => false });
    await assert.rejects(
      () => sysMissing.start({ dataDir: dir, socketDir: dir, port: 5432, superuser: 'postgres' }),
      /PostgreSQL 16 binaries not found/,
    );
    const sysFound = findSystemPg16BinDir({
      binDir: provisionedBinDir,
      env: {},
      home: dir,
    });
    assert.deepEqual(sysFound, { binDir: provisionedBinDir, version: '16.15' });
  });
});
