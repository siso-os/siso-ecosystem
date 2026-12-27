// schema-key-align-gate: the tables and JSONB keys runtime SQL uses must be the ones migrations create.
// Migrations (applied in path order) declare tables (CREATE/RENAME/DROP) and the JSONB keys written per column
// (jsonb_set paths, jsonb_build_object, JSON defaults). Every SQL string in TS source is then checked:
//   unknown-table     the query reads/writes a table no migration creates (or one a later migration dropped/renamed)
//   unknown-json-key  `col->>'id'` reads a key never written to `col` when `col` has known keys (`paymentId`)
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { finding, isRecord, report, scanRepoEntries } from './shared.ts';
import type { Finding, GateReport, RepoEntry, Tree } from './shared.ts';
import { jsonReads, jsonWrites, looksLikeSql, stripSqlComments, tableEvents, tableRefs } from './sql-facts.ts';
import { extractStrings } from './ts-strings.ts';

const GATE = 'schema-key-align';
const CACHE_FILENAME = 'v22-schema-facts-v1.json';
const CACHE_VERSION = 'v22-schema-facts-1';
const MAX_TS_CACHE_ENTRIES = 50_000;
const MAX_SQL_CACHE_ENTRIES = 20_000;

export interface SchemaAlignOptions {
  /** Repo-relative folders holding migration `.sql` files (searched recursively). */
  readonly migrationRoots: readonly string[];
  /** Table names provided outside migrations (extensions, foreign tables) that queries may use. */
  readonly externalTables: readonly string[];
}

export interface SchemaFacts {
  readonly tables: ReadonlySet<string>;
  readonly removed: ReadonlyMap<string, string>;
  readonly jsonKeys: ReadonlyMap<string, ReadonlySet<string>>;
}

export const SCHEMA_SOURCE_RE = /\.(?:ts|tsx|mts|cts)$/;
export const isSchemaTestFile = (p: string): boolean => /\.(?:test|spec)\.[cm]?tsx?$/.test(p);

/**
 * Sound fail-closed pre-filter before lexing TS/TSX source: a string literal can only match `looksLikeSql` or
 * `CREATE ... TABLE` when raw source holds one of those keywords, a JSONB arrow literal, or a `\u`/`\x` escape.
 */
export const SQL_FILE_PREFILTER = /(?:\b(?:with|select|insert|update|delete|merge|create)\b|->>?\s*'|\\u|\\x)/i;
const CREATE_FILE_PREFILTER = /(?:create\s+(?:\w+\s+)?table|\\u|\\x)/i;

export function isMigrationSqlPath(path: string, roots: readonly string[]): boolean {
  return path.endsWith('.sql') && roots.some((r) => path.startsWith(`${r.replace(/\/+$/, '')}/`));
}

type KeyPair = readonly [column: string, key: string];
type CachedSite = readonly [
  line: number,
  refs: readonly string[],
  reads: readonly KeyPair[],
  writes: readonly KeyPair[],
];
interface CachedSourceFacts {
  readonly s: readonly CachedSite[];
  readonly c: readonly string[];
}
type CachedTableEvent = readonly ['create' | 'drop' | 'rename', string, string];
interface CachedSqlFacts {
  readonly e: readonly CachedTableEvent[];
  readonly w: readonly KeyPair[];
}
interface CacheStore {
  readonly ts: Map<string, CachedSourceFacts>;
  readonly sql: Map<string, CachedSqlFacts>;
  dirty: boolean;
}

function mapEntries(map: ReadonlyMap<string, ReadonlySet<string>>): KeyPair[] {
  const out: KeyPair[] = [];
  for (const [col, set] of map) for (const key of set) out.push([col, key]);
  return out;
}

function applyPairs(pairs: readonly KeyPair[], into: Map<string, Set<string>>): void {
  for (const [col, key] of pairs) {
    const set = into.get(col) ?? new Set<string>();
    set.add(key);
    into.set(col, set);
  }
}

function extractSqlFacts(raw: string): CachedSqlFacts {
  const sql = stripSqlComments(raw);
  const events: CachedTableEvent[] = tableEvents(sql).map((ev) => [ev.kind, ev.name, ev.to]);
  const writes = new Map<string, Set<string>>();
  jsonWrites(sql, writes);
  return { e: events, w: mapEntries(writes) };
}

function applySqlFacts(path: string, cached: CachedSqlFacts, tables: Set<string>, removed: Map<string, string>, jsonKeys: Map<string, Set<string>>): void {
  for (const [kind, name, to] of cached.e) {
    if (kind === 'create') {
      tables.add(name);
      removed.delete(name);
    } else if (kind === 'drop') {
      tables.delete(name);
      removed.set(name, `dropped in ${path}`);
    } else {
      tables.delete(name);
      tables.add(to);
      removed.set(name, `renamed to ${to} in ${path}`);
    }
  }
  applyPairs(cached.w, jsonKeys);
}

/** Replays migrations in path order into the final schema facts. */
export function schemaFacts(files: Tree, roots: readonly string[]): SchemaFacts {
  const tables = new Set<string>();
  const removed = new Map<string, string>();
  const jsonKeys = new Map<string, Set<string>>();
  for (const path of [...files.keys()].filter((p) => isMigrationSqlPath(p, roots)).toSorted()) {
    applySqlFacts(path, extractSqlFacts(files.get(path) ?? ''), tables, removed, jsonKeys);
  }
  return { tables, removed, jsonKeys };
}

function analyzeSource(src: string): CachedSourceFacts {
  if (!SQL_FILE_PREFILTER.test(src)) return EMPTY_SOURCE_FACTS;
  const hasCreate = CREATE_FILE_PREFILTER.test(src);
  const sites: CachedSite[] = [];
  const creates: string[] = [];
  let lastOffset = 0;
  let lastLine = 1;
  for (const lit of extractStrings(src)) {
    if (looksLikeSql(lit.text)) {
      const limit = lit.offset < src.length ? lit.offset : src.length;
      let nl = src.indexOf('\n', lastOffset);
      while (nl >= 0 && nl < limit) {
        lastLine += 1;
        lastOffset = nl + 1;
        nl = src.indexOf('\n', lastOffset);
      }
      lastOffset = limit;
      const refs = [...new Set(tableRefs(lit.text))];
      const reads: KeyPair[] = jsonReads(lit.text).map((r) => [r.column, r.key]);
      const writes = new Map<string, Set<string>>();
      jsonWrites(lit.text, writes);
      sites.push([lastLine, refs, reads, mapEntries(writes)]);
    }
    if (hasCreate) {
      for (const ev of tableEvents(lit.text)) if (ev.kind === 'create') creates.push(ev.to);
    }
  }
  return { s: sites, c: creates };
}

interface SiteWithPath {
  readonly path: string;
  readonly site: CachedSite;
}

function evaluate(
  facts: SchemaFacts,
  sites: readonly SiteWithPath[],
  localTables: ReadonlySet<string>,
  options: SchemaAlignOptions,
): GateReport {
  const external = new Set(options.externalTables.map((t) => t.toLowerCase()));
  const keys = new Map<string, Set<string>>();
  for (const [col, set] of facts.jsonKeys) keys.set(col, new Set(set));
  for (const entry of sites) applyPairs(entry.site[3], keys);
  const findings: Finding[] = [];
  let refs = 0;
  let reads = 0;
  for (const entry of sites) {
    const [line, siteRefs, siteReads] = entry.site;
    const subject = `${entry.path}:${line}`;
    if (facts.tables.size > 0) {
      for (const t of siteRefs) {
        refs += 1;
        if (facts.tables.has(t) || external.has(t) || localTables.has(t)) continue;
        const why = facts.removed.get(t);
        findings.push(finding(GATE, 'unknown-table', 'hard', subject, why === undefined
          ? `query uses table "${t}" that no migration creates`
          : `query uses table "${t}", ${why}`));
      }
    }
    for (const [column, key] of siteReads) {
      reads += 1;
      const known = keys.get(column);
      if (known === undefined || known.size === 0 || known.has(key)) continue;
      findings.push(finding(GATE, 'unknown-json-key', 'hard', subject,
        `reads ${column}->>'${key}' but ${column} is only written with keys: ${[...known].toSorted().join(', ')}`));
    }
  }
  return report(GATE, findings, { tables: facts.tables.size, sqlStrings: sites.length, tableRefs: refs, jsonReads: reads });
}

export function checkSchemaKeyAlign(files: Tree, options: SchemaAlignOptions): GateReport {
  const facts = schemaFacts(files, options.migrationRoots);
  const sites: SiteWithPath[] = [];
  const localTables = new Set<string>();
  for (const [path, src] of files) {
    if (!SCHEMA_SOURCE_RE.test(path) || isSchemaTestFile(path)) continue;
    const analyzed = analyzeSource(src);
    for (const site of analyzed.s) sites.push({ path, site });
    for (const table of analyzed.c) localTables.add(table);
  }
  return evaluate(facts, sites, localTables, options);
}

function resolveCacheDir(env: NodeJS.ProcessEnv): string | undefined {
  if (env['SISO_GATES_NO_CACHE'] === '1') return undefined;
  const raw = env['SISO_GATES_CACHE_DIR'] || env['SISO_CACHE_DIR'];
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

function isKeyPair(v: unknown): v is KeyPair {
  return Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string';
}

const EMPTY_SOURCE_FACTS: CachedSourceFacts = { s: [], c: [] };

function parseSourceEntry(v: unknown): CachedSourceFacts | undefined {
  if (v === 0) return EMPTY_SOURCE_FACTS;
  if (!isRecord(v) || !Array.isArray(v['s']) || !Array.isArray(v['c'])) return undefined;
  if (!v['c'].every((x): x is string => typeof x === 'string')) return undefined;
  const s: CachedSite[] = [];
  for (const row of v['s']) {
    if (!Array.isArray(row) || row.length !== 4) return undefined;
    if (typeof row[0] !== 'number' || !Array.isArray(row[1]) || !Array.isArray(row[2]) || !Array.isArray(row[3])) return undefined;
    if (!row[1].every((x): x is string => typeof x === 'string')) return undefined;
    if (!row[2].every(isKeyPair) || !row[3].every(isKeyPair)) return undefined;
    s.push([row[0], row[1], row[2], row[3]]);
  }
  return { s, c: v['c'] };
}

function parseSqlEntry(v: unknown): CachedSqlFacts | undefined {
  if (!isRecord(v) || !Array.isArray(v['e']) || !Array.isArray(v['w'])) return undefined;
  if (!v['w'].every(isKeyPair)) return undefined;
  const e: CachedTableEvent[] = [];
  for (const row of v['e']) {
    if (!Array.isArray(row) || row.length !== 3) return undefined;
    if (row[0] !== 'create' && row[0] !== 'drop' && row[0] !== 'rename') return undefined;
    if (typeof row[1] !== 'string' || typeof row[2] !== 'string') return undefined;
    e.push([row[0], row[1], row[2]]);
  }
  return { e, w: v['w'] };
}

function loadCache(cacheDir: string | undefined): CacheStore | undefined {
  if (cacheDir === undefined) return undefined;
  const store: CacheStore = { ts: new Map(), sql: new Map(), dirty: false };
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(cacheDir, CACHE_FILENAME), 'utf8'));
    if (!isRecord(parsed) || parsed['version'] !== CACHE_VERSION) return store;
    const rawTs = parsed['ts'];
    if (isRecord(rawTs)) {
      for (const [sha, entry] of Object.entries(rawTs)) {
        const valid = parseSourceEntry(entry);
        if (valid !== undefined) store.ts.set(sha, valid);
      }
    }
    const rawSql = parsed['sql'];
    if (isRecord(rawSql)) {
      for (const [sha, entry] of Object.entries(rawSql)) {
        const valid = parseSqlEntry(entry);
        if (valid !== undefined) store.sql.set(sha, valid);
      }
    }
  } catch {
    return store;
  }
  return store;
}

function saveCache(cacheDir: string | undefined, store: CacheStore | undefined): boolean {
  if (cacheDir === undefined || store === undefined || !store.dirty) return false;
  const target = join(cacheDir, CACHE_FILENAME);
  const tmp = join(cacheDir, `.${CACHE_FILENAME}.${process.pid}.${Date.now()}.tmp`);
  let wroteTmp = false;
  try {
    mkdirSync(cacheDir, { recursive: true });
    const tsObj: Record<string, CachedSourceFacts | 0> = {};
    for (const [sha, entry] of store.ts) {
      tsObj[sha] = entry.s.length === 0 && entry.c.length === 0 ? 0 : entry;
    }
    const payload = {
      version: CACHE_VERSION,
      ts: tsObj,
      sql: Object.fromEntries(store.sql),
    };
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    wroteTmp = true;
    renameSync(tmp, target);
    return true;
  } catch {
    if (wroteTmp) rmSync(tmp, { force: true });
    return false;
  }
}

function shouldReadForSchema(rel: string, migrationRoots: readonly string[]): boolean {
  return isMigrationSqlPath(rel, migrationRoots) || (SCHEMA_SOURCE_RE.test(rel) && !isSchemaTestFile(rel));
}

/** Runs schema-key-align over pre-scanned repo entries, reading only migration SQL and non-test TS files. */
export function checkSchemaKeyAlignEntries(
  root: string,
  entries: readonly RepoEntry[],
  options: SchemaAlignOptions,
  env: NodeJS.ProcessEnv = process.env,
): GateReport {
  const cacheDir = resolveCacheDir(env);
  const cache = loadCache(cacheDir);
  const tables = new Set<string>();
  const removed = new Map<string, string>();
  const jsonKeys = new Map<string, Set<string>>();
  const sites: SiteWithPath[] = [];
  const localTables = new Set<string>();

  for (const entry of entries) {
    if (isMigrationSqlPath(entry.path, options.migrationRoots)) {
      const sha = entry.blobSha;
      const hit = sha !== undefined && cache !== undefined ? cache.sql.get(sha) : undefined;
      const sqlData = hit ?? extractSqlFacts(readFileSync(join(root, entry.path), 'utf8'));
      if (hit === undefined && sha !== undefined && cache !== undefined && cache.sql.size < MAX_SQL_CACHE_ENTRIES) {
        cache.sql.set(sha, sqlData);
        cache.dirty = true;
      }
      applySqlFacts(entry.path, sqlData, tables, removed, jsonKeys);
    } else if (SCHEMA_SOURCE_RE.test(entry.path) && !isSchemaTestFile(entry.path)) {
      const sha = entry.blobSha;
      const hit = sha !== undefined && cache !== undefined ? cache.ts.get(sha) : undefined;
      const analyzed = hit ?? analyzeSource(readFileSync(join(root, entry.path), 'utf8'));
      if (hit === undefined && sha !== undefined && cache !== undefined && cache.ts.size < MAX_TS_CACHE_ENTRIES) {
        cache.ts.set(sha, analyzed);
        cache.dirty = true;
      }
      for (const site of analyzed.s) sites.push({ path: entry.path, site });
      for (const table of analyzed.c) localTables.add(table);
    }
  }

  saveCache(cacheDir, cache);
  return evaluate({ tables, removed, jsonKeys }, sites, localTables, options);
}

export function checkSchemaKeyAlignAt(root: string, options: SchemaAlignOptions, env: NodeJS.ProcessEnv = process.env): GateReport {
  const entries = scanRepoEntries(
    root,
    ['.sql', '.ts', '.tsx', '.mts', '.cts'],
    undefined,
    (rel) => shouldReadForSchema(rel, options.migrationRoots),
  );
  return checkSchemaKeyAlignEntries(root, entries, options, env);
}
