// Door for the migration-hash PostgreSQL 16 template DB pool + tmpfs + embedded-postgres (PG 16.15.0) hook.
export {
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
} from './pg16-template-pool.ts';
export type {
  MigrationHashManifest,
  Pg16CloneStrategy,
  Pg16DbLease,
  Pg16Driver,
  Pg16DriverSession,
  Pg16DriverStartOptions,
  Pg16PoolStats,
  Pg16StorageMode,
  ResolvedStorageDir,
  TmpfsOptions,
} from './pg16-template-pool.ts';
