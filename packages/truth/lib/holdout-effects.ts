// Ordered side-effect capture, canonical value encoding, and workdir filesystem effect diffing
// for the out-of-band holdout verifier. Strictly `node:*` imports so the sandboxed worker needs
// zero extra filesystem read grants beyond this file and the target under test.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export type CanonicalJson =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalJson[]
  | { readonly [key: string]: CanonicalJson };

export interface EffectEvent {
  readonly seq: number;
  readonly kind: string;
  readonly payload: CanonicalJson;
}

export interface FsEffectEntry {
  readonly path: string;
  readonly op: 'created' | 'modified' | 'deleted';
  readonly sha256?: string;
  readonly size?: number;
}

export interface WorkdirFile {
  readonly sha256: string;
  readonly size: number;
}

interface EffectSink {
  readonly maxEffects: number;
  readonly events: EffectEvent[];
  overflow: boolean;
}

const effectStorage = new AsyncLocalStorage<EffectSink>();

/** Deterministic canonical JSON projection preserving JS edge values (-0, NaN, Infinity, bigint, Date, Map, Set, Uint8Array). */
export function canonicalize(value: unknown, seen: Set<unknown> = new Set()): CanonicalJson {
  if (value === null) return null;
  if (value === undefined) return { $t: 'undefined' };
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return { $t: 'num', v: '-0' };
    if (Number.isNaN(value)) return { $t: 'num', v: 'NaN' };
    if (value === Infinity) return { $t: 'num', v: 'Infinity' };
    if (value === -Infinity) return { $t: 'num', v: '-Infinity' };
    return value;
  }
  if (typeof value === 'bigint') return { $t: 'bigint', v: value.toString() };
  if (typeof value === 'symbol') return { $t: 'symbol', v: value.toString() };
  if (typeof value === 'function') return { $t: 'function', v: value.name };
  if (typeof value !== 'object') return { $t: 'other', v: typeof value };

  const obj = value;
  if (seen.has(obj)) return { $t: 'circular' };
  seen.add(obj);
  try {
    if (value instanceof Date) return { $t: 'Date', v: Number.isNaN(value.getTime()) ? 'Invalid' : value.toISOString() };
    if (value instanceof RegExp) return { $t: 'RegExp', source: value.source, flags: value.flags };
    if (value instanceof Uint8Array) {
      return { $t: 'bytes', sha256: createHash('sha256').update(value).digest('hex'), length: value.byteLength };
    }
    if (value instanceof Error) {
      const code = 'code' in value && typeof (value as { code?: unknown }).code === 'string'
        ? (value as { code: string }).code
        : '';
      return { $t: 'Error', name: value.name, code, message: value.message };
    }
    if (value instanceof Map) {
      const entries = [...value.entries()]
        .map(([k, v]) => [canonicalize(k, seen), canonicalize(v, seen)] as const)
        .toSorted((a, b) => JSON.stringify(a[0]).localeCompare(JSON.stringify(b[0])));
      return { $t: 'Map', entries };
    }
    if (value instanceof Set) {
      const items = [...value.values()]
        .map((v) => canonicalize(v, seen))
        .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return { $t: 'Set', items };
    }
    if (Array.isArray(value)) return value.map((item) => canonicalize(item, seen));
    const rec = value as Record<string, unknown>;
    const out: Record<string, CanonicalJson> = {};
    for (const k of Object.keys(rec).toSorted()) {
      out[k] = canonicalize(Reflect.get(rec, k), seen);
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

export const canonicalString = (value: unknown): string => JSON.stringify(canonicalize(value));

/** Records an ordered domain side-effect during a holdout capture; safe no-op outside a capture. */
export function recordEffect(kind: string, payload: unknown = null): void {
  const sink = effectStorage.getStore();
  if (sink === undefined) return;
  if (sink.events.length >= sink.maxEffects) {
    sink.overflow = true;
    return;
  }
  sink.events.push({
    seq: sink.events.length,
    kind,
    payload: canonicalize(payload),
  });
}

export interface CapturedCall {
  readonly ok: boolean;
  readonly value: CanonicalJson;
  readonly throws: { readonly name: string; readonly code: string; readonly message: string } | null;
  readonly sandboxEscape: boolean;
  readonly effects: readonly EffectEvent[];
  readonly effectOverflow: boolean;
}

function classifyError(err: unknown): {
  readonly name: string;
  readonly code: string;
  readonly message: string;
  readonly sandboxEscape: boolean;
} {
  if (err instanceof Error) {
    const code = 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
    const sandboxEscape = code === 'ERR_ACCESS_DENIED'
      || /ERR_ACCESS_DENIED|Access to this API has been restricted/i.test(err.message);
    return { name: err.name, code, message: err.message, sandboxEscape };
  }
  const msg = String(err);
  return { name: typeof err, code: '', message: msg, sandboxEscape: /ERR_ACCESS_DENIED/.test(msg) };
}

/** Runs `fn` inside an isolated ordered effect capture context and returns canonical value/throw + effects. */
export async function withEffectCapture(maxEffects: number, fn: () => unknown): Promise<CapturedCall> {
  const sink: EffectSink = { maxEffects, events: [], overflow: false };
  return effectStorage.run(sink, async () => {
    try {
      const value = await fn();
      return {
        ok: true,
        value: canonicalize(value),
        throws: null,
        sandboxEscape: false,
        effects: sink.events,
        effectOverflow: sink.overflow,
      };
    } catch (err) {
      const info = classifyError(err);
      return {
        ok: false,
        value: null,
        throws: { name: info.name, code: info.code, message: info.message },
        sandboxEscape: info.sandboxEscape,
        effects: sink.events,
        effectOverflow: sink.overflow,
      };
    }
  });
}

/** Snapshots every regular file inside an isolated case workdir with size and SHA-256 content hash. */
export function snapshotWorkdir(root: string): ReadonlyMap<string, WorkdirFile> {
  const out = new Map<string, WorkdirFile>();
  const walkDir = (cur: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(cur).toSorted();
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(cur, name);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        walkDir(full);
      } else if (st.isFile()) {
        const rel = relative(root, full).split(sep).join('/');
        const buf = readFileSync(full);
        out.set(rel, { sha256: createHash('sha256').update(buf).digest('hex'), size: buf.byteLength });
      }
    }
  };
  walkDir(root);
  return out;
}

/** Computes a deterministic sorted list of filesystem effects between two workdir snapshots. */
export function diffWorkdir(
  before: ReadonlyMap<string, WorkdirFile>,
  after: ReadonlyMap<string, WorkdirFile>,
): readonly FsEffectEntry[] {
  const keys = [...new Set([...before.keys(), ...after.keys()])].toSorted();
  const diffs: FsEffectEntry[] = [];
  for (const path of keys) {
    const prev = before.get(path);
    const next = after.get(path);
    if (prev === undefined && next !== undefined) {
      diffs.push({ path, op: 'created', sha256: next.sha256, size: next.size });
    } else if (prev !== undefined && next === undefined) {
      diffs.push({ path, op: 'deleted' });
    } else if (prev !== undefined && next !== undefined && (prev.sha256 !== next.sha256 || prev.size !== next.size)) {
      diffs.push({ path, op: 'modified', sha256: next.sha256, size: next.size });
    }
  }
  return diffs;
}

function isVacuousCanonical(v: CanonicalJson): boolean {
  if (v === null || v === '' || v === false) return true;
  if (Array.isArray(v)) return v.every(isVacuousCanonical);
  if (typeof v !== 'object') return false;
  const rec = v as Readonly<Record<string, CanonicalJson>>;
  if (rec['$t'] === 'undefined') return true;
  if (rec['$t'] === 'num' && rec['v'] === 'NaN') return true;
  if (rec['$t'] === 'Error') return true;
  if (rec['ok'] === false || 'error' in rec) return true;
  if (typeof rec['status'] === 'number' && rec['status'] >= 400) return true;
  const keys = Object.keys(rec);
  if (keys.length === 0) return true;
  if ('data' in rec && keys.length <= 2) return isVacuousCanonical(rec['data'] ?? null);
  return Object.values(rec).every(isVacuousCanonical);
}

/** True when a case result produced neither a non-vacuous return value nor any observable side-effect. */
export function isVacuousCaseOutcome(
  ok: boolean,
  value: CanonicalJson,
  effects: readonly EffectEvent[],
  fsEffects: readonly FsEffectEntry[],
): boolean {
  if (!ok) return true;
  if (effects.length > 0 || fsEffects.length > 0) return false;
  return isVacuousCanonical(value);
}
