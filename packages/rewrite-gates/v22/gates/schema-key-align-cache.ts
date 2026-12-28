// The schema-key-align gate's cache: the SQL facts of each file by git blob, so an unchanged file is not lexed again.
// A row that does not have the expected shape is dropped, so a damaged cache only costs time.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileWhole } from '../../../contract/contract.api.ts';
import { isRecord } from './shared.ts';

const CACHE_FILENAME = 'v22-schema-facts-v1.json';
const CACHE_VERSION = 'v22-schema-facts-1';

export type KeyPair = readonly [column: string, key: string];
export type CachedSite = readonly [
  line: number,
  refs: readonly string[],
  reads: readonly KeyPair[],
  writes: readonly KeyPair[],
];
export interface CachedSourceFacts {
  readonly s: readonly CachedSite[];
  readonly c: readonly string[];
}
export type CachedTableEvent = readonly ['create' | 'drop' | 'rename', string, string];
export interface CachedSqlFacts {
  readonly e: readonly CachedTableEvent[];
  readonly w: readonly KeyPair[];
}
export interface CacheStore {
  readonly ts: Map<string, CachedSourceFacts>;
  readonly sql: Map<string, CachedSqlFacts>;
  dirty: boolean;
}

export function resolveCacheDir(env: NodeJS.ProcessEnv): string | undefined {
  if (env['SISO_GATES_NO_CACHE'] === '1') return undefined;
  const raw = env['SISO_GATES_CACHE_DIR'] || env['SISO_CACHE_DIR'];
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

function isKeyPair(v: unknown): v is KeyPair {
  return Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string';
}

export const EMPTY_SOURCE_FACTS: CachedSourceFacts = { s: [], c: [] };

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

export function loadCache(cacheDir: string | undefined): CacheStore | undefined {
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

/** Best effort: a cache that cannot be written costs the next run time, never its answer. */
export function saveCache(cacheDir: string | undefined, store: CacheStore | undefined): boolean {
  if (cacheDir === undefined || store === undefined || !store.dirty) return false;
  const ts: Record<string, CachedSourceFacts | 0> = {};
  for (const [sha, entry] of store.ts) ts[sha] = entry.s.length === 0 && entry.c.length === 0 ? 0 : entry;
  try {
    writeFileWhole(join(cacheDir, CACHE_FILENAME), JSON.stringify({ version: CACHE_VERSION, ts, sql: Object.fromEntries(store.sql) }));
    return true;
  } catch {
    return false;
  }
}
