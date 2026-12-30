// pg-template-pool (MIT): one private, throwaway PG16 cluster per test run, one migrated template database per schema,
// and a fresh database per test cloned from it (CREATE DATABASE .. TEMPLATE .. STRATEGY FILE_COPY).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reapPgMarkers, rememberPgMarker } from './pg-markers.ts';
import { findPgBin } from './pg-rollback-harness.ts';
import { stopWhenGone } from './stop-when-gone.ts';
export type PgTool = 'initdb' | 'pg_ctl' | 'psql';
export type PgExec = (tool: PgTool, args: readonly string[], input?: string) => string;
export type CloneStrategy = 'FILE_COPY' | 'WAL_LOG';
export interface TemplatePoolOptions {
  readonly bin?: string; readonly exec?: PgExec; readonly baseDir?: string; readonly port?: number; readonly strategy?: CloneStrategy;
}
const TEMPLATE = /^template_[a-z][a-z0-9_]{0,40}$/, CLONE = /^t_[a-z0-9_]{1,40}$/;
export function templateIdent(name: string): string {
  if (!TEMPLATE.test(name)) throw new Error(`pg-template-pool: "${name}" is not a template identifier (template_[a-z][a-z0-9_]{0,40})`);
  return name;
}
interface ClusterArgs { readonly initdb: readonly string[]; readonly start: readonly string[]; readonly stop: readonly string[] }
export function clusterArgs(root: string, port = 5432): ClusterArgs {
  const data = join(root, 'data');
  const opts = `-k ${root} -p ${port} -c listen_addresses='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`;
  return {
    initdb: ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-sync', '--locale=C', '-E', 'UTF8'],
    start: ['-D', data, '-w', '-l', join(root, 'server.log'), '-o', opts, 'start'],
    stop: ['-D', data, '-w', '-m', 'immediate', 'stop'],
  };
}
export const psqlArgs = (root: string, db: string, port = 5432): readonly string[] =>
  ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-h', root, '-p', String(port), '-U', 'postgres', '-d', db, '-f', '-'];
export function templateSql(name: string): { readonly create: string; readonly seal: string } {
  const t = templateIdent(name);
  return { create: `CREATE DATABASE ${t}`, seal: `ALTER DATABASE ${t} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false` };
}
export function cloneSql(db: string, template: string, strategy: CloneStrategy = 'FILE_COPY'): string {
  if (!CLONE.test(db)) throw new Error(`pg-template-pool: "${db}" is not a clone identifier`);
  return `CREATE DATABASE ${db} TEMPLATE ${templateIdent(template)} STRATEGY ${strategy}`;
}
function defaultExec(bin: string): PgExec {
  const env = { PATH: process.env['PATH'] ?? '', LC_ALL: 'C', TZ: 'UTC' };
  return (tool, args, input) => {
    try {
      const stdin = input === undefined ? {} : { input };
      return execFileSync(join(bin, tool), [...args], { env, ...stdin, encoding: 'utf8', timeout: 120_000, stdio: 'pipe', maxBuffer: 16 << 20 });
    } catch (e) {
      const stderr = e instanceof Error && 'stderr' in e ? String(e.stderr).trim().slice(-400) : '';
      throw new Error(`pg-template-pool: ${tool} failed: ${stderr || (e instanceof Error ? e.message : String(e))}`, { cause: e });
    }
  };
}
export class TemplatePool {
  readonly root: string; readonly templates: readonly string[];
  readonly #exec: PgExec; readonly #port: number; readonly #strategy: CloneStrategy;
  #started = false; #closed = false; #next = 0;
  private constructor(root: string, templates: readonly string[], exec: PgExec, port: number, strategy: CloneStrategy) {
    this.root = root; this.templates = templates; this.#exec = exec; this.#port = port; this.#strategy = strategy;
  }
  static start(schemas: Readonly<Record<string, string>>, o: TemplatePoolOptions = {}): TemplatePool {
    const names = Object.keys(schemas).map(templateIdent);
    if (names.length === 0) throw new Error('pg-template-pool: at least one template schema is required');
    let exec = o.exec;
    let bin: string | null = null;
    if (exec === undefined) {
      bin = o.bin ?? findPgBin();
      if (bin === null) throw new Error('pg-template-pool: PostgreSQL 16 not found; set PG_BIN to its bin directory');
      exec = defaultExec(bin);
    }
    const pool = new TemplatePool(mkdtempSync(join(o.baseDir ?? tmpdir(), 'pg-tpl-')), names, exec, o.port ?? 5432, o.strategy ?? 'FILE_COPY');
    try {
      const args = clusterArgs(pool.root, pool.#port);
      if (bin !== null) { reapPgMarkers(); stopWhenGone(bin, join(pool.root, 'data'), pool.root); }
      pool.#exec('initdb', args.initdb);
      pool.#exec('pg_ctl', args.start);
      pool.#started = true;
      if (bin !== null) rememberPgMarker(join(pool.root, 'data'));
      for (const name of names) {
        const s = templateSql(name);
        pool.sql('postgres', s.create);
        pool.sql(name, schemas[name] ?? '');
        pool.sql('postgres', s.seal);
      }
      return pool;
    } catch (e) { pool.close(); throw e; }
  }
  sql(db: string, script: string): string {
    if (this.#closed) throw new Error('pg-template-pool: the pool is closed');
    return this.#exec('psql', psqlArgs(this.root, db, this.#port), script);
  }
  clone(template: string): string {
    if (!this.templates.includes(template)) throw new Error(`pg-template-pool: unknown template "${template}"`);
    const db = `t_${++this.#next}`;
    this.sql('postgres', cloneSql(db, template, this.#strategy));
    return db;
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { if (this.#started) this.#exec('pg_ctl', clusterArgs(this.root, this.#port).stop); }
    finally { rmSync(this.root, { recursive: true, force: true }); }
  }
}
