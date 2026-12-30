// Native Node wrapper for crates/siso-seam-xray (zero-dependency pure-Rust TS/JS + PostgreSQL Static Seam X-Ray).
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { resolveNativeTool } from './native-accel.ts';

export const SEAM_XRAY_SCHEMA = 'siso.seam-xray/1' as const;

export interface SeamXrayTable {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly rls_enabled: boolean;
  readonly columns: readonly string[];
}

export interface SeamXrayView {
  readonly name: string;
  readonly file: string;
  readonly line: number;
}

export interface SeamXrayFunction {
  readonly name: string;
  readonly file: string;
  readonly line: number;
}

export interface SeamXrayTrigger {
  readonly name: string;
  readonly table: string;
  readonly file: string;
  readonly line: number;
}

export interface SeamXrayCatalog {
  readonly tables: readonly SeamXrayTable[];
  readonly views: readonly SeamXrayView[];
  readonly materialized_views: readonly SeamXrayView[];
  readonly functions: readonly SeamXrayFunction[];
  readonly triggers: readonly SeamXrayTrigger[];
}

export interface SeamXrayTableRef {
  readonly table: string;
  readonly file: string;
  readonly line: number;
  readonly operation: string;
  readonly reachable: boolean;
}

export interface SeamXrayRpcCall {
  readonly function: string;
  readonly file: string;
  readonly line: number;
  readonly reachable: boolean;
}

export interface PhantomTableFinding {
  readonly table: string;
  readonly file: string;
  readonly line: number;
  readonly operation: string;
  readonly message: string;
}

export interface OrphanTableFinding {
  readonly table: string;
  readonly file: string;
  readonly line: number;
  readonly rls_enabled: boolean;
  readonly message: string;
}

export interface WriteOnlyTableFinding {
  readonly table: string;
  readonly file: string;
  readonly line: number;
  readonly writers: readonly string[];
  readonly message: string;
}

export interface UnreachableModuleFinding {
  readonly file: string;
  readonly message: string;
}

export interface ProtectedTableWriteFinding {
  readonly table: string;
  readonly file: string;
  readonly line: number;
  readonly operation: string;
  readonly message: string;
}

export interface AllowedSeamFinding {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly target: string;
  readonly reason: string;
}

export interface SeamXrayFindings {
  readonly phantom_tables: readonly PhantomTableFinding[];
  readonly orphan_tables: readonly OrphanTableFinding[];
  readonly write_only_tables: readonly WriteOnlyTableFinding[];
  readonly unreachable_modules: readonly UnreachableModuleFinding[];
  readonly protected_table_writes: readonly ProtectedTableWriteFinding[];
  readonly allowed: readonly AllowedSeamFinding[];
}

export interface SeamXrayStats {
  readonly sql_files: number;
  readonly sql_statements: number;
  readonly code_files: number;
  readonly import_edges: number;
  readonly reachable_modules: number;
  readonly tables: number;
  readonly views: number;
  readonly materialized_views: number;
  readonly functions: number;
  readonly triggers: number;
  readonly writers: number;
  readonly readers: number;
  readonly rpc_calls: number;
  readonly threads: number;
}

export interface SeamXrayReport {
  readonly schema: typeof SEAM_XRAY_SCHEMA;
  readonly stats: SeamXrayStats;
  readonly catalog: SeamXrayCatalog;
  readonly writers: readonly SeamXrayTableRef[];
  readonly readers: readonly SeamXrayTableRef[];
  readonly rpc_calls: readonly SeamXrayRpcCall[];
  readonly findings: SeamXrayFindings;
  readonly elapsed_ms: number;
}

export interface SeamXrayOptions {
  readonly root: string;
  readonly sqlDirs?: readonly string[];
  readonly codeDirs?: readonly string[];
  readonly entrypoints?: readonly string[];
  readonly configPath?: string;
  readonly protect?: readonly string[];
  readonly allowWriters?: Readonly<Record<string, readonly string[]>>;
  readonly useDefaultProtected?: boolean;
  readonly failOnFindings?: boolean;
  readonly pretty?: boolean;
  readonly threads?: number;
  readonly bin?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SeamXrayRunResult {
  readonly ok: boolean;
  readonly exit: 0 | 1 | 2;
  readonly report: SeamXrayReport | null;
  readonly error: string | null;
}

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BIN_NAME = process.platform === 'win32' ? 'siso-seam-xray.exe' : 'siso-seam-xray';

/** Where `$XDG_CACHE_HOME` keeps a hydrated binary, when it does. Without one, resolveNativeTool looks in `~/.cache` itself. */
function xdgBinDir(env: NodeJS.ProcessEnv): string | undefined {
  const base = env['XDG_CACHE_HOME'];
  if (base === undefined || base === '') return undefined;
  const dir = join(resolve(base), 'siso-ecosystem', 'bin');
  const names = [`siso-seam-xray-${process.platform}-${process.arch}`, 'siso-seam-xray'];
  return names.some((name) => existsSync(join(dir, name))) ? dir : undefined;
}

/**
 * `override`, SISO_SEAM_XRAY_BIN, a build of this checkout, the hydrated cache, PATH; null when none has it. A cached or PATH binary is
 * used only when its digest or version is proved (native-accel.ts), and one that is there and wrong throws. SISO_NATIVE_OFF=1 skips those two.
 */
export function resolveSeamXrayBinary(override?: string, env: NodeJS.ProcessEnv = process.env, repoRoot: string = REPO_ROOT): string | null {
  const candidates: string[] = [];
  if (override !== undefined && override !== '') candidates.push(resolve(override));
  const envBin = env['SISO_SEAM_XRAY_BIN'];
  if (envBin !== undefined && envBin !== '') candidates.push(resolve(envBin));
  const cargoTarget = env['CARGO_TARGET_DIR'];
  if (cargoTarget !== undefined && cargoTarget !== '') {
    candidates.push(join(resolve(cargoTarget), 'release', BIN_NAME));
    candidates.push(join(resolve(cargoTarget), 'debug', BIN_NAME));
  }
  candidates.push(
    join(repoRoot, '.out', 'bin', BIN_NAME),
    join(repoRoot, 'crates', 'target', 'release', BIN_NAME),
    join(repoRoot, 'crates', 'siso-seam-xray', 'target', 'release', BIN_NAME),
  );
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  // A named binary that is missing was passed over above, so the lookup below must not see its variable.
  const { SISO_SEAM_XRAY_BIN: _named, ...rest } = env, binDir = env['SISO_NATIVE_BIN_DIR'] ?? xdgBinDir(env), home = env['HOME'];
  const at = resolveNativeTool('siso-seam-xray', {
    env: binDir === undefined ? rest : { ...rest, SISO_NATIVE_BIN_DIR: binDir }, repoRoot, ...(home === undefined ? {} : { home }),
  });
  return at.found ? at.path : null;
}

function asStr(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== 'string') throw new Error(`seam-xray report field '${key}' must be a string`);
  return v;
}

function asNum(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== 'number') throw new Error(`seam-xray report field '${key}' must be a number`);
  return v;
}

function asBool(obj: Record<string, unknown>, key: string): boolean {
  const v = obj[key];
  if (typeof v !== 'boolean') throw new Error(`seam-xray report field '${key}' must be a boolean`);
  return v;
}

function asRecordField(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = obj[key];
  if (!isRecord(v)) throw new Error(`seam-xray report field '${key}' must be an object`);
  return v;
}

function asArrayField(obj: Record<string, unknown>, key: string): readonly unknown[] {
  const v = obj[key];
  if (!Array.isArray(v)) throw new Error(`seam-xray report field '${key}' must be an array`);
  return v;
}

function asStrArray(obj: Record<string, unknown>, key: string): string[] {
  return asArrayField(obj, key).map((item) => {
    if (typeof item !== 'string') throw new Error(`seam-xray report array '${key}' must contain strings`);
    return item;
  });
}

function parseTableRef(raw: unknown): SeamXrayTableRef {
  if (!isRecord(raw)) throw new Error('seam-xray table ref must be an object');
  return {
    table: asStr(raw, 'table'),
    file: asStr(raw, 'file'),
    line: asNum(raw, 'line'),
    operation: asStr(raw, 'operation'),
    reachable: asBool(raw, 'reachable'),
  };
}

export function parseSeamXrayReport(stdout: string): SeamXrayReport {
  const raw = parseJson(stdout);
  if (!isRecord(raw)) throw new Error('seam-xray output must be a JSON object');
  const schema = asStr(raw, 'schema');
  if (schema !== SEAM_XRAY_SCHEMA) {
    throw new Error(`unexpected seam-xray schema '${schema}', expected '${SEAM_XRAY_SCHEMA}'`);
  }

  const statsObj = asRecordField(raw, 'stats');
  const stats: SeamXrayStats = {
    sql_files: asNum(statsObj, 'sql_files'),
    sql_statements: asNum(statsObj, 'sql_statements'),
    code_files: asNum(statsObj, 'code_files'),
    import_edges: asNum(statsObj, 'import_edges'),
    reachable_modules: asNum(statsObj, 'reachable_modules'),
    tables: asNum(statsObj, 'tables'),
    views: asNum(statsObj, 'views'),
    materialized_views: asNum(statsObj, 'materialized_views'),
    functions: asNum(statsObj, 'functions'),
    triggers: asNum(statsObj, 'triggers'),
    writers: asNum(statsObj, 'writers'),
    readers: asNum(statsObj, 'readers'),
    rpc_calls: asNum(statsObj, 'rpc_calls'),
    threads: asNum(statsObj, 'threads'),
  };

  const catObj = asRecordField(raw, 'catalog');
  const parseView = (item: unknown): SeamXrayView => {
    if (!isRecord(item)) throw new Error('seam-xray view entry must be an object');
    return { name: asStr(item, 'name'), file: asStr(item, 'file'), line: asNum(item, 'line') };
  };
  const catalog: SeamXrayCatalog = {
    tables: asArrayField(catObj, 'tables').map((item) => {
      if (!isRecord(item)) throw new Error('seam-xray table entry must be an object');
      return {
        name: asStr(item, 'name'),
        file: asStr(item, 'file'),
        line: asNum(item, 'line'),
        rls_enabled: asBool(item, 'rls_enabled'),
        columns: asStrArray(item, 'columns'),
      };
    }),
    views: asArrayField(catObj, 'views').map(parseView),
    materialized_views: asArrayField(catObj, 'materialized_views').map(parseView),
    functions: asArrayField(catObj, 'functions').map(parseView),
    triggers: asArrayField(catObj, 'triggers').map((item) => {
      if (!isRecord(item)) throw new Error('seam-xray trigger entry must be an object');
      return {
        name: asStr(item, 'name'),
        table: asStr(item, 'table'),
        file: asStr(item, 'file'),
        line: asNum(item, 'line'),
      };
    }),
  };

  const writers = asArrayField(raw, 'writers').map(parseTableRef);
  const readers = asArrayField(raw, 'readers').map(parseTableRef);
  const rpc_calls = asArrayField(raw, 'rpc_calls').map((item) => {
    if (!isRecord(item)) throw new Error('seam-xray rpc_call entry must be an object');
    return {
      function: asStr(item, 'function'),
      file: asStr(item, 'file'),
      line: asNum(item, 'line'),
      reachable: asBool(item, 'reachable'),
    };
  });

  const fObj = asRecordField(raw, 'findings');
  const findings: SeamXrayFindings = {
    phantom_tables: asArrayField(fObj, 'phantom_tables').map((item) => {
      if (!isRecord(item)) throw new Error('phantom_table finding must be an object');
      return {
        table: asStr(item, 'table'),
        file: asStr(item, 'file'),
        line: asNum(item, 'line'),
        operation: asStr(item, 'operation'),
        message: asStr(item, 'message'),
      };
    }),
    orphan_tables: asArrayField(fObj, 'orphan_tables').map((item) => {
      if (!isRecord(item)) throw new Error('orphan_table finding must be an object');
      return {
        table: asStr(item, 'table'),
        file: asStr(item, 'file'),
        line: asNum(item, 'line'),
        rls_enabled: asBool(item, 'rls_enabled'),
        message: asStr(item, 'message'),
      };
    }),
    write_only_tables: asArrayField(fObj, 'write_only_tables').map((item) => {
      if (!isRecord(item)) throw new Error('write_only_table finding must be an object');
      return {
        table: asStr(item, 'table'),
        file: asStr(item, 'file'),
        line: asNum(item, 'line'),
        writers: asStrArray(item, 'writers'),
        message: asStr(item, 'message'),
      };
    }),
    unreachable_modules: asArrayField(fObj, 'unreachable_modules').map((item) => {
      if (!isRecord(item)) throw new Error('unreachable_module finding must be an object');
      return { file: asStr(item, 'file'), message: asStr(item, 'message') };
    }),
    protected_table_writes: asArrayField(fObj, 'protected_table_writes').map((item) => {
      if (!isRecord(item)) throw new Error('protected_table_write finding must be an object');
      return {
        table: asStr(item, 'table'),
        file: asStr(item, 'file'),
        line: asNum(item, 'line'),
        operation: asStr(item, 'operation'),
        message: asStr(item, 'message'),
      };
    }),
    allowed: asArrayField(fObj, 'allowed').map((item) => {
      if (!isRecord(item)) throw new Error('allowed finding must be an object');
      return {
        rule: asStr(item, 'rule'),
        file: asStr(item, 'file'),
        line: asNum(item, 'line'),
        target: asStr(item, 'target'),
        reason: asStr(item, 'reason'),
      };
    }),
  };

  return {
    schema: SEAM_XRAY_SCHEMA,
    stats,
    catalog,
    writers,
    readers,
    rpc_calls,
    findings,
    elapsed_ms: asNum(raw, 'elapsed_ms'),
  };
}

export function buildSeamXrayArgs(options: SeamXrayOptions): string[] {
  const args: string[] = ['--root', resolve(options.root)];
  if (options.sqlDirs !== undefined && options.sqlDirs.length > 0) {
    args.push('--sql-dirs', ...options.sqlDirs);
  }
  if (options.codeDirs !== undefined && options.codeDirs.length > 0) {
    args.push('--code-dirs', ...options.codeDirs);
  }
  if (options.entrypoints !== undefined && options.entrypoints.length > 0) {
    args.push('--entrypoints', ...options.entrypoints);
  }
  if (options.configPath !== undefined && options.configPath !== '') {
    args.push('--config', options.configPath);
  }
  if (options.protect !== undefined) {
    for (const t of options.protect) args.push('--protect', t);
  }
  if (options.allowWriters !== undefined) {
    for (const [tbl, paths] of Object.entries(options.allowWriters)) {
      for (const p of paths) args.push('--allow-writer', `${tbl}=${p}`);
    }
  }
  if (options.useDefaultProtected === false) args.push('--no-default-protected');
  if (options.failOnFindings === true) args.push('--fail-on-findings');
  if (options.pretty === true) args.push('--pretty');
  if (options.threads !== undefined) args.push('--threads', String(options.threads));
  return args;
}

export function runSeamXray(options: SeamXrayOptions): SeamXrayRunResult {
  const env = options.env ?? process.env;
  let bin: string | null;
  try { bin = resolveSeamXrayBinary(options.bin, env); } catch (err: unknown) {
    return { ok: false, exit: 2, report: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (bin === null) {
    return {
      ok: false,
      exit: 2,
      report: null,
      error: 'siso-seam-xray binary not found (run node bin/siso-hydrate-native.ts, '
        + 'build crates/siso-seam-xray with cargo build --release or set SISO_SEAM_XRAY_BIN)',
    };
  }
  const args = buildSeamXrayArgs(options);
  const res = spawnSync(bin, args, {
    cwd: resolve(options.root),
    env: { ...env, TZ: 'UTC' },
    encoding: 'utf8',
    maxBuffer: 128 << 20,
    timeout: 60_000,
  });

  if (res.error !== undefined) {
    return { ok: false, exit: 2, report: null, error: res.error.message };
  }
  const status = res.status;
  if (status !== 0 && status !== 1) {
    const errText = (res.stderr ?? '').trim();
    return {
      ok: false,
      exit: 2,
      report: null,
      error: errText !== '' ? errText : `siso-seam-xray exited with status ${String(status)}`,
    };
  }

  try {
    const report = parseSeamXrayReport(res.stdout ?? '');
    return { ok: status === 0, exit: status, report, error: null };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, exit: 2, report: null, error: `failed to parse seam-xray JSON: ${msg}` };
  }
}

const isMainModule = (): boolean => {
  if (process.argv[1] === undefined) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
};
if (isMainModule()) {
  const bin = resolveSeamXrayBinary();
  if (bin === null) {
    process.stderr.write('siso-seam-xray binary not found\n');
    process.exitCode = 2;
  } else {
    const res = spawnSync(bin, process.argv.slice(2), { stdio: 'inherit', env: { ...process.env, TZ: 'UTC' } });
    process.exitCode = res.status ?? 2;
  }
}
