// Whole-DB deterministic Merkle tree diff (order-invariant alpha-UUID & volatile-column normalization)
// + Zeller ddmin delta-debugging shrinker with dependency-closure support.
import { createHash } from 'node:crypto';

export type RowRecord = Readonly<Record<string, unknown>>;
export type DbSnapshot = Readonly<Record<string, readonly RowRecord[]>>;

export interface TableMerkle {
  readonly table: string;
  readonly rowCount: number;
  readonly rootHash: string;
  readonly rowHashes: readonly string[];
}

export interface DbMerkleTree {
  readonly rootHash: string;
  readonly tables: Readonly<Record<string, TableMerkle>>;
}

export interface DbDiff {
  readonly equal: boolean;
  readonly leftRoot: string;
  readonly rightRoot: string;
  readonly changedTables: readonly string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Strictly validate a parsed JSON value is a DbSnapshot table->rows[] record (rejects primitives, arrays, bad rows). */
export function parseDbSnapshot(raw: unknown, label = 'snapshot'): DbSnapshot {
  if (!isPlainRecord(raw)) {
    throw new TypeError(`${label}: expected a JSON object mapping table names to row arrays`);
  }
  const out: Record<string, readonly RowRecord[]> = {};
  for (const [table, rows] of Object.entries(raw)) {
    if (!Array.isArray(rows)) {
      throw new TypeError(`${label}.${table}: expected an array of row objects`);
    }
    const checked: RowRecord[] = [];
    for (const [i, row] of rows.entries()) {
      if (!isPlainRecord(row)) {
        throw new TypeError(`${label}.${table}[${i}]: expected a row object`);
      }
      checked.push(row);
    }
    out[table] = checked;
  }
  return out;
}

function replaceUuids(val: unknown, mapUuid: (lower: string) => string, ignoreCols: ReadonlySet<string>): unknown {
  if (typeof val === 'string' && UUID_RE.test(val)) return mapUuid(val.toLowerCase());
  if (Array.isArray(val)) return val.map((item) => replaceUuids(item, mapUuid, ignoreCols));
  if (isPlainRecord(val)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val).toSorted()) {
      if (ignoreCols.has(k)) continue;
      out[k] = replaceUuids(Reflect.get(val, k), mapUuid, ignoreCols);
    }
    return out;
  }
  return val;
}

function collectUuidPaths(
  val: unknown,
  path: string,
  ignoreCols: ReadonlySet<string>,
  out: Array<{ readonly uuid: string; readonly path: string }>,
): void {
  if (typeof val === 'string' && UUID_RE.test(val)) {
    out.push({ uuid: val.toLowerCase(), path });
    return;
  }
  if (Array.isArray(val)) {
    for (const [i, item] of val.entries()) collectUuidPaths(item, `${path}[${i}]`, ignoreCols, out);
    return;
  }
  if (isPlainRecord(val)) {
    for (const k of Object.keys(val).toSorted()) {
      if (ignoreCols.has(k)) continue;
      collectUuidPaths(Reflect.get(val, k), path ? `${path}.${k}` : k, ignoreCols, out);
    }
  }
}

function localAlphaSignature(row: RowRecord, ignoreCols: ReadonlySet<string>): string {
  const local = new Map<string, string>();
  const normalized = replaceUuids(
    row,
    (u) => {
      const hit = local.get(u);
      if (hit !== undefined) return hit;
      const sym = `<local:${local.size + 1}>`;
      local.set(u, sym);
      return sym;
    },
    ignoreCols,
  );
  return sha256(JSON.stringify(normalized));
}

/**
 * Derive order-invariant canonical UUID aliases across the whole DB:
 * 1) Hash each row with row-local alpha UUIDs (independent of row order and literal UUIDs).
 * 2) Fingerprint every UUID by its sorted multiset of (table, rowSig, path) occurrences across all tables.
 * 3) Refine once using neighbor fingerprints (Weisfeiler-Lehman 1-hop) so cross-table FK links resolve canonically.
 */
function buildDeterministicUuidMap(
  snapshot: DbSnapshot,
  tableNames: readonly string[],
  ignoreSet: ReadonlySet<string>,
): Map<string, string> {
  const occ1 = new Map<string, string[]>();
  const rowRefs: Array<{ readonly table: string; readonly row: RowRecord; readonly uuids: readonly { readonly uuid: string; readonly path: string }[] }> = [];

  for (const table of tableNames) {
    for (const row of snapshot[table] ?? []) {
      const uuids: Array<{ readonly uuid: string; readonly path: string }> = [];
      collectUuidPaths(row, '', ignoreSet, uuids);
      rowRefs.push({ table, row, uuids });
      if (uuids.length === 0) continue;
      const sig = localAlphaSignature(row, ignoreSet);
      for (const ref of uuids) {
        const list = occ1.get(ref.uuid) ?? [];
        list.push(`${table}:${sig}:${ref.path}`);
        occ1.set(ref.uuid, list);
      }
    }
  }

  const fp1 = new Map<string, string>();
  for (const [u, list] of occ1) fp1.set(u, sha256(list.toSorted().join('\n')));

  const occ2 = new Map<string, string[]>();
  for (const entry of rowRefs) {
    if (entry.uuids.length === 0) continue;
    const refinedSig = sha256(JSON.stringify(replaceUuids(entry.row, (u) => fp1.get(u) ?? u, ignoreSet)));
    for (const ref of entry.uuids) {
      const list = occ2.get(ref.uuid) ?? [];
      list.push(`${entry.table}:${refinedSig}:${ref.path}`);
      occ2.set(ref.uuid, list);
    }
  }

  const ranked = [...occ1.keys()]
    .map((u) => ({
      uuid: u,
      fp2: sha256((occ2.get(u) ?? []).toSorted().join('\n')),
      fp1: fp1.get(u) ?? '',
    }))
    .toSorted((a, b) => a.fp2.localeCompare(b.fp2) || a.fp1.localeCompare(b.fp1) || a.uuid.localeCompare(b.uuid));

  const uuidMap = new Map<string, string>();
  for (const [i, item] of ranked.entries()) uuidMap.set(item.uuid, `<uuid:${i + 1}>`);
  return uuidMap;
}

export function buildDbMerkle(snapshot: DbSnapshot, ignoreColumns: readonly string[] = ['created_at', 'updated_at']): DbMerkleTree {
  const valid = parseDbSnapshot(snapshot);
  const ignoreSet = new Set(ignoreColumns);
  const tableNames = Object.keys(valid).toSorted();
  const uuidMap = buildDeterministicUuidMap(valid, tableNames, ignoreSet);
  const tables: Record<string, TableMerkle> = {};

  for (const table of tableNames) {
    const rows = valid[table] ?? [];
    const rowHashes = rows
      .map((row) => sha256(JSON.stringify(replaceUuids(row, (u) => uuidMap.get(u) ?? u, ignoreSet))))
      .toSorted();
    const rootHash = sha256(`${table}:${rowHashes.join('|')}`);
    tables[table] = { table, rowCount: rows.length, rootHash, rowHashes };
  }
  const rootHash = sha256(tableNames.map((t) => `${t}=${tables[t]?.rootHash ?? ''}`).join('\n'));
  return { rootHash, tables };
}

export function diffDbMerkle(left: DbMerkleTree, right: DbMerkleTree): DbDiff {
  const names = new Set([...Object.keys(left.tables), ...Object.keys(right.tables)]);
  const changedTables = [...names]
    .filter((t) => left.tables[t]?.rootHash !== right.tables[t]?.rootHash)
    .toSorted();
  return { equal: changedTables.length === 0, leftRoot: left.rootHash, rightRoot: right.rootHash, changedTables };
}

export interface ShrinkOptions<T> {
  readonly closeDeps?: (subset: readonly T[], full: readonly T[]) => readonly T[];
  readonly maxProbes?: number;
}

export interface ShrinkResult<T> {
  readonly minimal: readonly T[];
  readonly probes: number;
  readonly originalLength: number;
}

/** Zeller's ddmin shrinker: reduces a failing sequence to a 1-minimal failing subsequence. */
export function ddminShrink<T>(items: readonly T[], fails: (candidate: readonly T[]) => boolean, opts: ShrinkOptions<T> = {}): ShrinkResult<T> {
  const maxProbes = opts.maxProbes ?? 500;
  let probes = 0;
  const check = (cand: readonly T[]): boolean => {
    if (probes >= maxProbes) return false;
    probes += 1;
    return fails(cand);
  };
  const close = (sub: readonly T[]): readonly T[] => (opts.closeDeps ? opts.closeDeps(sub, items) : sub);

  let current: readonly T[] = items;
  let n = 2;
  while (current.length >= 2) {
    if (probes >= maxProbes) break;
    const chunkSize = Math.ceil(current.length / n);
    let reduced = false;
    for (let i = 0; i < current.length; i += chunkSize) {
      const part = close(current.slice(i, i + chunkSize));
      if (part.length < current.length && part.length > 0 && check(part)) {
        current = part;
        n = 2;
        reduced = true;
        break;
      }
    }
    if (reduced) continue;
    for (let i = 0; i < current.length; i += chunkSize) {
      const complement = close([...current.slice(0, i), ...current.slice(i + chunkSize)]);
      if (complement.length < current.length && complement.length > 0 && check(complement)) {
        current = complement;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(current.length, n * 2);
    }
  }
  return { minimal: current, probes, originalLength: items.length };
}
