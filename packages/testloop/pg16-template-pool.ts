// pg16-template-pool: migration-hash PostgreSQL 16 template DB pool (CREATE DATABASE ... TEMPLATE <hash_tmpl>)
// with deterministic single-byte migration invalidation, RAM tmpfs option, and embedded-postgres (PG 16.15.0) driver hook.
// Strictly PG16-compatible: NEVER uses PG18-only `file_copy_method='clone'`.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, posix } from 'node:path';

export const PG16_MAJOR = 16;
export const EMBEDDED_POSTGRES_16_VERSION = '16.15.0';

export type Pg16CloneStrategy = 'FILE_COPY' | 'WAL_LOG';
type Pg16DriverKind = 'system-pg16' | 'embedded-postgres-16';
export type Pg16StorageMode = 'tmpfs' | 'tmpdir-fallback' | 'explicit';

interface MigrationFileDigest {
  readonly relativePath: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface MigrationHashManifest {
  readonly migrationsDir: string;
  readonly sha256: string;
  readonly files: readonly MigrationFileDigest[];
}

export interface TmpfsOptions {
  readonly enabled: boolean;
  readonly mountDir?: string | undefined;
  readonly fallbackToTmpdir?: boolean | undefined;
}

export interface ResolvedStorageDir {
  readonly rootDir: string;
  readonly dataDir: string;
  readonly socketDir: string;
  readonly storageMode: Pg16StorageMode;
}

export interface Pg16DriverStartOptions {
  readonly dataDir: string;
  readonly socketDir: string;
  readonly port: number;
  readonly superuser: string;
}

export interface Pg16DriverSession {
  readonly kind: Pg16DriverKind;
  readonly version: string;
  readonly majorVersion: number;
  readonly port: number;
  readonly socketDir: string;
  readonly superuser: string;
  execSql(database: string, sql: string): Promise<string>;
  stop(): Promise<void>;
}

export interface Pg16Driver {
  readonly kind: Pg16DriverKind;
  readonly expectedVersion: string;
  start(opts: Pg16DriverStartOptions): Promise<Pg16DriverSession>;
}

interface SystemPg16DriverOptions {
  readonly binDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly home?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly exists?: ((p: string) => boolean) | undefined;
  readonly versionOf?: ((bin: string) => string | null) | undefined;
}

interface EmbeddedPg16BootstrapRequest {
  readonly version: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly installDir: string;
}

interface EmbeddedPostgres16Options {
  readonly version?: string | undefined;
  readonly binDir?: string | undefined;
  readonly cacheDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly home?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly exists?: ((p: string) => boolean) | undefined;
  readonly versionOf?: ((bin: string) => string | null) | undefined;
  readonly bootstrap?: ((req: EmbeddedPg16BootstrapRequest) => Promise<string>) | undefined;
}

interface Pg16TemplatePoolOptions {
  readonly driver: Pg16Driver;
  readonly templatePrefix?: string | undefined;
  readonly strategy?: Pg16CloneStrategy | undefined;
  readonly tmpfs?: TmpfsOptions | undefined;
  readonly baseDir?: string | undefined;
  readonly port?: number | undefined;
  readonly superuser?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

interface EnsureTemplateResult {
  readonly templateName: string;
  readonly migrationSha256: string;
  readonly migrationCount: number;
  readonly reused: boolean;
  readonly invalidatedPrevious: string | null;
}

export interface Pg16DbLease {
  readonly leaseId: string;
  readonly database: string;
  readonly templateName: string;
  readonly migrationSha256: string;
  readonly templateReused: boolean;
  readonly invalidatedPrevious: string | null;
  readonly strategy: Pg16CloneStrategy;
  readonly storageMode: Pg16StorageMode;
  readonly socketDir: string;
  readonly port: number;
  readonly superuser: string;
  execSql(sql: string): Promise<string>;
  release(): Promise<void>;
}

export interface Pg16PoolStats {
  readonly started: boolean;
  readonly closed: boolean;
  readonly driverKind: Pg16DriverKind;
  readonly serverVersion: string | null;
  readonly storageMode: Pg16StorageMode | null;
  readonly activeTemplate: string | null;
  readonly activeMigrationSha256: string | null;
  readonly templateBuilds: number;
  readonly templateHits: number;
  readonly invalidations: number;
  readonly clonesCreated: number;
  readonly activeLeases: number;
}

const PG16_VERSION_RE = /\b(16(?:\.\d+)+)\b/;
const ANY_PG_MAJOR_RE = /\b(\d+)(?:\.\d+)+\b/;
const PREFIX_RE = /^[a-z][a-z0-9_]{0,20}$/;
const TEMPLATE_IDENT_RE = /^tmpl_[a-z][a-z0-9_]{0,20}_[0-9a-f]{16}$/;
const CLONE_IDENT_RE = /^pg16_t_[0-9]+_[0-9a-f]{8}$/;
const PG18_ONLY_OPTION_RE = /\bfile_copy_method\s*=\s*['"]?clone['"]?/i;

/** Parses a PostgreSQL version string and enforces major version 16 (rejecting PG15 or PG18+). */
export function parsePg16Version(versionText: string): { readonly version: string; readonly major: number } {
  const m16 = PG16_VERSION_RE.exec(versionText);
  if (m16 !== null && m16[1] !== undefined) {
    return { version: m16[1], major: PG16_MAJOR };
  }
  const anyM = ANY_PG_MAJOR_RE.exec(versionText);
  const found = anyM?.[0] ?? versionText.trim();
  throw new Error(`pg16-template-pool: PostgreSQL 16.x is required (got "${found}")`);
}

/** Rejects PG18-only options such as `file_copy_method='clone'` and verifies a real PG16 clone strategy. */
export function assertPg16CloneSql(sql: string): void {
  if (PG18_ONLY_OPTION_RE.test(sql)) {
    throw new Error('pg16-template-pool: PG18-only file_copy_method=clone is forbidden; use PG16 STRATEGY FILE_COPY or WAL_LOG');
  }
}

/** Deterministic PG16-safe template database identifier (<= 63 bytes) derived from prefix + migration SHA256. */
export function templateNameForHash(prefix: string, migrationSha256: string): string {
  if (!PREFIX_RE.test(prefix)) {
    throw new Error(`pg16-template-pool: invalid template prefix "${prefix}" (expected /^[a-z][a-z0-9_]{0,20}$/)`);
  }
  const hex = migrationSha256.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error('pg16-template-pool: migrationSha256 must be 64 lowercase hex chars');
  }
  const name = `tmpl_${prefix}_${hex.slice(0, 16)}`;
  if (!TEMPLATE_IDENT_RE.test(name)) {
    throw new Error(`pg16-template-pool: derived template name "${name}" failed identifier validation`);
  }
  return name;
}

/** Builds real PG16 template creation/seal/clone/drop DDL with strict identifier checks. */
export function buildPg16TemplateSql(templateName: string): { readonly create: string; readonly seal: string; readonly drop: string } {
  if (!TEMPLATE_IDENT_RE.test(templateName)) {
    throw new Error(`pg16-template-pool: invalid template identifier "${templateName}"`);
  }
  return {
    create: `CREATE DATABASE ${templateName};`,
    seal: `ALTER DATABASE ${templateName} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false;`,
    drop: `DROP DATABASE IF EXISTS ${templateName} WITH (FORCE);`,
  };
}

/** Builds real PG16 `CREATE DATABASE ... TEMPLATE ... STRATEGY FILE_COPY|WAL_LOG` SQL (zero PG18 options). */
export function buildPg16CloneSql(
  cloneDb: string,
  templateName: string,
  strategy: Pg16CloneStrategy = 'FILE_COPY',
): string {
  if (!CLONE_IDENT_RE.test(cloneDb)) {
    throw new Error(`pg16-template-pool: invalid clone identifier "${cloneDb}"`);
  }
  if (!TEMPLATE_IDENT_RE.test(templateName)) {
    throw new Error(`pg16-template-pool: invalid template identifier "${templateName}"`);
  }
  if (strategy !== 'FILE_COPY' && strategy !== 'WAL_LOG') {
    throw new Error(`pg16-template-pool: unsupported PG16 clone strategy "${String(strategy)}"`);
  }
  const sql = `CREATE DATABASE ${cloneDb} TEMPLATE ${templateName} STRATEGY ${strategy};`;
  assertPg16CloneSql(sql);
  return sql;
}

/** Builds real PG16 `DROP DATABASE IF EXISTS <db> WITH (FORCE)` SQL. */
export function buildPg16DropCloneSql(cloneDb: string): string {
  if (!CLONE_IDENT_RE.test(cloneDb)) {
    throw new Error(`pg16-template-pool: invalid clone identifier "${cloneDb}"`);
  }
  return `DROP DATABASE IF EXISTS ${cloneDb} WITH (FORCE);`;
}

function collectSqlFiles(rootDir: string, relPrefix = ''): string[] {
  const dir = relPrefix === '' ? rootDir : join(rootDir, relPrefix);
  const entries = readdirSync(dir).toSorted();
  const out: string[] = [];
  for (const entry of entries) {
    const rel = relPrefix === '' ? entry : posix.join(relPrefix, entry);
    const full = join(rootDir, rel);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectSqlFiles(rootDir, rel));
    } else if (st.isFile() && entry.endsWith('.sql')) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Deterministic SHA256 over every `*.sql` migration file (sorted POSIX relative path, byte length, and exact bytes).
 * Any single-byte edit, rename, addition, or deletion deterministically invalidates the hash.
 */
export function computeMigrationHash(migrationsDir: string): MigrationHashManifest {
  if (!existsSync(migrationsDir) || !statSync(migrationsDir).isDirectory()) {
    throw new Error(`pg16-template-pool: migrationsDir does not exist: ${migrationsDir}`);
  }
  const relPaths = collectSqlFiles(migrationsDir);
  if (relPaths.length === 0) {
    throw new Error(`pg16-template-pool: no *.sql migrations found in ${migrationsDir}`);
  }
  const aggregate = createHash('sha256');
  const files: MigrationFileDigest[] = [];
  for (const relativePath of relPaths) {
    const content = readFileSync(join(migrationsDir, relativePath));
    const fileSha = createHash('sha256').update(content).digest('hex');
    aggregate.update(`${relativePath}\0${String(content.length)}\0`).update(content).update('\n');
    files.push({ relativePath, bytes: content.length, sha256: fileSha });
  }
  return {
    migrationsDir,
    sha256: aggregate.digest('hex'),
    files,
  };
}

function isWritableDir(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    accessSync(dirPath, constants.W_OK | constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the cluster storage root with optional RAM-backed `tmpfs` (`mountDir`, `$SISO_PG_TMP`, or `/dev/shm` on Linux).
 * Never hardcodes `/tmp` or `/var/folders` directly (uses `os.tmpdir()` when falling back).
 */
export function resolvePg16StorageDir(opts: {
  readonly tmpfs?: TmpfsOptions | undefined;
  readonly baseDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
} = {}): ResolvedStorageDir {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const tmpfs = opts.tmpfs;

  if (tmpfs?.enabled === true) {
    const candidates: string[] = [];
    if (tmpfs.mountDir !== undefined && tmpfs.mountDir.trim() !== '') candidates.push(tmpfs.mountDir);
    const envTmp = env['SISO_PG_TMP']?.trim() ?? '';
    if (envTmp !== '') candidates.push(envTmp);
    if (platform === 'linux') candidates.push('/dev/shm');

    for (const candidate of candidates) {
      if (isWritableDir(candidate)) {
        const rootDir = mkdtempSync(join(candidate, 'siso-pg16-'));
        return { rootDir, dataDir: join(rootDir, 'data'), socketDir: rootDir, storageMode: 'tmpfs' };
      }
    }
    if (tmpfs.fallbackToTmpdir === false) {
      throw new Error(
        `pg16-template-pool: tmpfs requested with fallbackToTmpdir=false, but no writable tmpfs mount was found (checked: ${candidates.join(', ') || 'none'})`,
      );
    }
    const rootDir = mkdtempSync(join(opts.baseDir ?? tmpdir(), 'siso-pg16-'));
    return { rootDir, dataDir: join(rootDir, 'data'), socketDir: rootDir, storageMode: 'tmpdir-fallback' };
  }

  const rootDir = mkdtempSync(join(opts.baseDir ?? tmpdir(), 'siso-pg16-'));
  return {
    rootDir,
    dataDir: join(rootDir, 'data'),
    socketDir: rootDir,
    storageMode: opts.baseDir !== undefined ? 'explicit' : 'tmpdir-fallback',
  };
}

const defaultVersionOf = (bin: string): string | null => {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  return r.status === 0 ? r.stdout : null;
};

function runPgBinary(binDir: string, tool: 'initdb' | 'pg_ctl' | 'psql', args: readonly string[], input?: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: process.env['PATH'] ?? '', LC_ALL: 'C', TZ: 'UTC' };
  try {
    const stdin = input === undefined ? {} : { input };
    return execFileSync(join(binDir, tool), [...args], {
      env,
      ...stdin,
      encoding: 'utf8',
      timeout: 120_000,
      stdio: 'pipe',
      maxBuffer: 16 << 20,
    });
  } catch (e) {
    const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr).trim().slice(-400) : '';
    throw new Error(`pg16-template-pool: ${tool} failed: ${stderr || (e instanceof Error ? e.message : String(e))}`, { cause: e });
  }
}

function startLocalPg16BinDir(
  kind: Pg16DriverKind,
  binDir: string,
  version: string,
  opts: Pg16DriverStartOptions,
): Pg16DriverSession {
  const serverOpts = `-k ${opts.socketDir} -p ${String(opts.port)} -c listen_addresses='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`;
  runPgBinary(binDir, 'initdb', ['-D', opts.dataDir, '-U', opts.superuser, '-A', 'trust', '--no-sync', '--locale=C', '-E', 'UTF8']);
  runPgBinary(binDir, 'pg_ctl', ['-D', opts.dataDir, '-w', '-l', join(opts.socketDir, 'server.log'), '-o', serverOpts, 'start']);

  let stopped = false;
  return {
    kind,
    version,
    majorVersion: PG16_MAJOR,
    port: opts.port,
    socketDir: opts.socketDir,
    superuser: opts.superuser,
    execSql(database: string, sql: string): Promise<string> {
      if (stopped) return Promise.reject(new Error('pg16-template-pool: driver session is stopped'));
      assertPg16CloneSql(sql);
      const out = runPgBinary(
        binDir,
        'psql',
        ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-h', opts.socketDir, '-p', String(opts.port), '-U', opts.superuser, '-d', database, '-f', '-'],
        sql,
      );
      return Promise.resolve(out);
    },
    stop(): Promise<void> {
      if (stopped) return Promise.resolve();
      stopped = true;
      runPgBinary(binDir, 'pg_ctl', ['-D', opts.dataDir, '-w', '-m', 'immediate', 'stop']);
      return Promise.resolve();
    },
  };
}

const SYSTEM_PG16_DIRS: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = {
  darwin: ['/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin'],
  linux: ['/usr/lib/postgresql/16/bin', '/usr/pgsql-16/bin'],
};

const safeReadDir = (dir: string): readonly string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** Finds a real PostgreSQL 16 binary directory (`initdb`, `pg_ctl`, `psql`, `postgres`). */
export function findSystemPg16BinDir(opts: SystemPg16DriverOptions = {}): { readonly binDir: string; readonly version: string } | null {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const there = opts.exists ?? existsSync;
  const versionOf = opts.versionOf ?? defaultVersionOf;

  const candidates: string[] = [];
  if (opts.binDir !== undefined && opts.binDir.trim() !== '') candidates.push(opts.binDir);
  const pgBin = env['PG_BIN']?.trim() ?? '';
  if (pgBin !== '') candidates.push(pgBin);
  const miseRoot = join(home, '.local', 'share', 'mise', 'installs', 'postgres');
  if (there(miseRoot)) {
    const vers = safeReadDir(miseRoot)
      .filter((v) => /^16(?:\.|$)/.test(v))
      .toSorted((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    for (const v of vers) candidates.push(join(miseRoot, v, 'bin'));
  }
  for (const dir of SYSTEM_PG16_DIRS[platform] ?? []) candidates.push(dir);
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (dir !== '') candidates.push(dir);
  }

  for (const dir of candidates) {
    const postgresBin = join(dir, 'postgres');
    const initdbBin = join(dir, 'initdb');
    if (!there(postgresBin) || !there(initdbBin)) continue;
    const rawVer = versionOf(postgresBin);
    if (rawVer === null) continue;
    const m = PG16_VERSION_RE.exec(rawVer);
    if (m !== null && m[1] !== undefined) return { binDir: dir, version: m[1] };
  }
  return null;
}

/** Driver 1: Real system/mise/Homebrew/apt PostgreSQL 16 binaries. */
export function createSystemPg16Driver(opts: SystemPg16DriverOptions = {}): Pg16Driver {
  return {
    kind: 'system-pg16',
    expectedVersion: '16.x',
    start(startOpts: Pg16DriverStartOptions): Promise<Pg16DriverSession> {
      const found = findSystemPg16BinDir(opts);
      if (found === null) {
        return Promise.reject(
          new Error('pg16-template-pool: PostgreSQL 16 binaries not found; set PG_BIN or install postgresql@16'),
        );
      }
      return Promise.resolve(startLocalPg16BinDir('system-pg16', found.binDir, found.version, startOpts));
    },
  };
}

/**
 * Driver 2: `embedded-postgres` (PG 16.15.0 default) driver hook.
 * Resolves cached/configured PG 16.15.0 binaries or invokes caller-supplied `bootstrap()` hook;
 * strictly validates major version === 16 and fails closed if unavailable.
 */
export function createEmbeddedPostgres16Driver(opts: EmbeddedPostgres16Options = {}): Pg16Driver {
  const version = opts.version ?? EMBEDDED_POSTGRES_16_VERSION;
  parsePg16Version(version);
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const there = opts.exists ?? existsSync;
  const versionOf = opts.versionOf ?? defaultVersionOf;
  const cacheRoot = opts.cacheDir ?? env['SISO_BIN_CACHE'] ?? join(home, '.cache', 'siso', 'bin');
  const installDir = join(cacheRoot, 'embedded-postgres', version, `${platform}-${arch}`);

  return {
    kind: 'embedded-postgres-16',
    expectedVersion: version,
    async start(startOpts: Pg16DriverStartOptions): Promise<Pg16DriverSession> {
      const candidates: string[] = [];
      if (opts.binDir !== undefined && opts.binDir.trim() !== '') candidates.push(opts.binDir);
      const fromEnv = env['SISO_EMBEDDED_PG16_BIN']?.trim() ?? '';
      if (fromEnv !== '') candidates.push(fromEnv);
      candidates.push(join(installDir, 'bin'));

      let resolvedBinDir = candidates.find((dir) => there(join(dir, 'postgres')) && there(join(dir, 'initdb'))) ?? null;
      if (resolvedBinDir === null && opts.bootstrap !== undefined) {
        const bootstrapped = await opts.bootstrap({ version, platform, arch, installDir });
        if (there(join(bootstrapped, 'postgres')) && there(join(bootstrapped, 'initdb'))) {
          resolvedBinDir = bootstrapped;
        }
      }
      if (resolvedBinDir === null) {
        const searched = candidates.join(', ');
        throw new Error(
          `pg16-template-pool: embedded-postgres PG ${version} binaries not found (searched: ${searched}); set SISO_EMBEDDED_PG16_BIN or bootstrap`,
        );
      }
      const rawVer = versionOf(join(resolvedBinDir, 'postgres'));
      if (rawVer === null) {
        throw new Error(`pg16-template-pool: failed to read --version from ${join(resolvedBinDir, 'postgres')}`);
      }
      const verified = parsePg16Version(rawVer);
      return startLocalPg16BinDir('embedded-postgres-16', resolvedBinDir, verified.version, startOpts);
    },
  };
}

/**
 * Migration-hash PG16 template DB pool:
 * - Builds one sealed `IS_TEMPLATE true` DB per exact SHA256 of `*.sql` migrations.
 * - Re-hashes migrations before every acquire: any single-byte edit invalidates & rebuilds the template.
 * - Clones per-test databases via PG16 `CREATE DATABASE ... TEMPLATE <hash_tmpl> STRATEGY FILE_COPY|WAL_LOG`.
 */
export class Pg16TemplatePool {
  readonly #driver: Pg16Driver;
  readonly #templatePrefix: string;
  readonly #strategy: Pg16CloneStrategy;
  readonly #tmpfs: TmpfsOptions | undefined;
  readonly #baseDir: string | undefined;
  readonly #port: number;
  readonly #superuser: string;
  readonly #env: Readonly<Record<string, string | undefined>> | undefined;
  readonly #platform: NodeJS.Platform | undefined;

  #storage: ResolvedStorageDir | null = null;
  #session: Pg16DriverSession | null = null;
  #closed = false;
  #activeTemplate: string | null = null;
  #activeHash: string | null = null;
  #templateBuilds = 0;
  #templateHits = 0;
  #invalidations = 0;
  #cloneSeq = 0;
  readonly #activeLeases = new Map<string, string>();

  constructor(opts: Pg16TemplatePoolOptions) {
    const prefix = opts.templatePrefix ?? 'app';
    if (!PREFIX_RE.test(prefix)) {
      throw new Error(`pg16-template-pool: invalid templatePrefix "${prefix}"`);
    }
    const strategy = opts.strategy ?? 'FILE_COPY';
    if (strategy !== 'FILE_COPY' && strategy !== 'WAL_LOG') {
      throw new Error(`pg16-template-pool: unsupported PG16 strategy "${String(strategy)}"`);
    }
    this.#driver = opts.driver;
    this.#templatePrefix = prefix;
    this.#strategy = strategy;
    this.#tmpfs = opts.tmpfs;
    this.#baseDir = opts.baseDir;
    this.#port = opts.port ?? 5432;
    this.#superuser = opts.superuser ?? 'postgres';
    this.#env = opts.env;
    this.#platform = opts.platform;
  }

  async #ensureSession(): Promise<{ readonly session: Pg16DriverSession; readonly storage: ResolvedStorageDir }> {
    if (this.#closed) throw new Error('pg16-template-pool: pool is closed');
    if (this.#session !== null && this.#storage !== null) {
      return { session: this.#session, storage: this.#storage };
    }
    const storage = resolvePg16StorageDir({
      tmpfs: this.#tmpfs,
      baseDir: this.#baseDir,
      env: this.#env,
      platform: this.#platform,
    });
    try {
      const session = await this.#driver.start({
        dataDir: storage.dataDir,
        socketDir: storage.socketDir,
        port: this.#port,
        superuser: this.#superuser,
      });
      if (session.majorVersion !== PG16_MAJOR) {
        await session.stop();
        throw new Error(`pg16-template-pool: driver started PG ${String(session.majorVersion)}, but PG 16 is required`);
      }
      this.#storage = storage;
      this.#session = session;
      return { session, storage };
    } catch (e) {
      rmSync(storage.rootDir, { recursive: true, force: true });
      throw e;
    }
  }

  /**
   * Ensures a sealed PG16 template matching the current exact SHA256 of `migrationsDir`.
   * Invalidates and rebuilds automatically if any single byte of any `.sql` file changed.
   */
  async ensureTemplate(migrationsDir: string): Promise<EnsureTemplateResult> {
    const manifest = computeMigrationHash(migrationsDir);
    const desiredName = templateNameForHash(this.#templatePrefix, manifest.sha256);
    const { session } = await this.#ensureSession();

    if (this.#activeTemplate === desiredName && this.#activeHash === manifest.sha256) {
      this.#templateHits++;
      return {
        templateName: desiredName,
        migrationSha256: manifest.sha256,
        migrationCount: manifest.files.length,
        reused: true,
        invalidatedPrevious: null,
      };
    }

    const previous = this.#activeTemplate;
    const ddl = buildPg16TemplateSql(desiredName);
    await session.execSql('postgres', ddl.create);
    for (const file of manifest.files) {
      const sql = readFileSync(join(manifest.migrationsDir, file.relativePath), 'utf8');
      await session.execSql(desiredName, sql);
    }
    await session.execSql('postgres', ddl.seal);

    if (previous !== null && previous !== desiredName) {
      this.#invalidations++;
      const prevDdl = buildPg16TemplateSql(previous);
      await session.execSql('postgres', prevDdl.drop);
    }

    this.#activeTemplate = desiredName;
    this.#activeHash = manifest.sha256;
    this.#templateBuilds++;

    return {
      templateName: desiredName,
      migrationSha256: manifest.sha256,
      migrationCount: manifest.files.length,
      reused: false,
      invalidatedPrevious: previous,
    };
  }

  /** Clones a fresh isolated per-test DB from the hash-verified PG16 template. */
  async acquire(migrationsDir: string): Promise<Pg16DbLease> {
    const ensured = await this.ensureTemplate(migrationsDir);
    const { session, storage } = await this.#ensureSession();
    const seq = ++this.#cloneSeq;
    const database = `pg16_t_${String(seq)}_${ensured.migrationSha256.slice(0, 8)}`;
    const cloneSql = buildPg16CloneSql(database, ensured.templateName, this.#strategy);
    await session.execSql('postgres', cloneSql);

    const leaseId = `pg16-lease-${String(seq)}`;
    this.#activeLeases.set(leaseId, database);
    let released = false;

    return {
      leaseId,
      database,
      templateName: ensured.templateName,
      migrationSha256: ensured.migrationSha256,
      templateReused: ensured.reused,
      invalidatedPrevious: ensured.invalidatedPrevious,
      strategy: this.#strategy,
      storageMode: storage.storageMode,
      socketDir: session.socketDir,
      port: session.port,
      superuser: session.superuser,
      execSql: (sql: string) => {
        if (released) return Promise.reject(new Error(`pg16-template-pool: lease "${leaseId}" is already released`));
        return session.execSql(database, sql);
      },
      release: async (): Promise<void> => {
        if (released) return;
        released = true;
        await this.release(leaseId);
      },
    };
  }

  /** Drops the cloned test database and releases its lease. */
  async release(leaseId: string): Promise<void> {
    const db = this.#activeLeases.get(leaseId);
    if (db === undefined) return;
    this.#activeLeases.delete(leaseId);
    if (this.#session === null) return;
    await this.#session.execSql('postgres', buildPg16DropCloneSql(db));
  }

  /** Returns live pool telemetry (hits, builds, invalidations, clones, storage mode). */
  stats(): Pg16PoolStats {
    return {
      started: this.#session !== null,
      closed: this.#closed,
      driverKind: this.#driver.kind,
      serverVersion: this.#session?.version ?? null,
      storageMode: this.#storage?.storageMode ?? null,
      activeTemplate: this.#activeTemplate,
      activeMigrationSha256: this.#activeHash,
      templateBuilds: this.#templateBuilds,
      templateHits: this.#templateHits,
      invalidations: this.#invalidations,
      clonesCreated: this.#cloneSeq,
      activeLeases: this.#activeLeases.size,
    };
  }

  /** Drops active clones, stops the PG16 cluster, and removes the temporary/tmpfs storage root. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const leaseIds = [...this.#activeLeases.keys()];
    for (const id of leaseIds) {
      try {
        await this.release(id);
      } catch (err) {
        if (!(err instanceof Error)) throw err;
      }
    }
    const session = this.#session;
    const storage = this.#storage;
    this.#session = null;
    this.#storage = null;
    try {
      if (session !== null) await session.stop();
    } finally {
      if (storage !== null) rmSync(storage.rootDir, { recursive: true, force: true });
    }
  }
}
