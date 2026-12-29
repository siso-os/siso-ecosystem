// flight-recorder: the last moments before a crash, already redacted, and the regression test they turn into.
//   record      one event into a ring bounded by count and by bytes; the oldest go first, each eviction is O(1)
//   snapshot    a `siso.flight-bundle/1`: the same events and reason always give the same bundle and digest
//   emitReplayTest  a `node:test` file that feeds the captured events, in order, to your handler
// Secrets are removed on the way in, not on the way out: the ring never holds one, so neither a heap dump nor a bundle can.
// Redaction errs towards hiding. A value under a sensitive name goes whatever it looks like, and a redactor that throws
// hides its value. It cannot know every shape a secret can take: pass `extraRedactors` for the ones only you use.
import { isRecord, parseJson, SECRET_RULES, sha256 } from '../contract/contract.api.ts';

export const FLIGHT_BUNDLE_SCHEMA = 'siso.flight-bundle/1';
export const REDACTED = '[REDACTED]';
const FAILED = '[REDACTION_FAILED]';
export const FLIGHT_KINDS = ['http', 'db', 'job', 'state', 'error'] as const;
export type FlightKind = (typeof FLIGHT_KINDS)[number];
export type FlightValue = string | number | boolean | null | readonly FlightValue[] | { readonly [k: string]: FlightValue };
export type FlightRedactor = (text: string) => string;

export interface FlightEventInput { readonly kind: FlightKind; readonly name: string; readonly data?: unknown }
export interface FlightEvent { readonly seq: number; readonly atMs: number; readonly kind: FlightKind; readonly name: string; readonly data: FlightValue }
export interface FlightBundle {
  readonly schema: typeof FLIGHT_BUNDLE_SCHEMA;
  readonly reason: string;
  /** Events recorded since the start, and how many of them the ring had already let go. */
  readonly recorded: number;
  readonly dropped: number;
  readonly events: readonly FlightEvent[];
  /** SHA-256 of everything above. */
  readonly digest: string;
}

// ---- redaction ------------------------------------------------------------------------------------------------------
const MAX_TEXT = 2000, SCAN_TEXT = 16_384, CUT_MARGIN = 1024, MAX_DEPTH = 8, MAX_WIDTH = 100, MAX_NODES = 2000;

const SECRET_NAMES = 'pass(?:word|wd|phrase)|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|credential|authorization|cookie';
const NAME_HAS =
  /password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|signingkey|credential|authorization|cookie|email|phone|sessionid|cardnumber/;
const NAME_IS = new Set(['pass', 'pwd', 'pin', 'otp', 'cvv', 'cvc', 'ssn', 'sid', 'session', 'auth', 'jwt', 'signature', 'dsn']);
const sensitive = (name: string): boolean => {
  const plain = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return NAME_IS.has(plain) || NAME_HAS.test(plain);
};

const TEXT_RULES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g, REDACTED],
  [/\b((?:set-)?cookie|(?:proxy-)?authorization)(\\*["']?\s*[:=]\s*)[^\r\n]+/gi, `$1$2${REDACTED}`],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`],
  [/([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#@]+@/gi, `$1${REDACTED}@`],
  [new RegExp(`((?:${SECRET_NAMES})[a-z0-9_-]{0,30}\\\\*["']?\\s*[:=]\\s*)(?:\\\\*"[^"]*"|'[^']*'|[^\\s,;&}\\]"']+)`, 'gi'), `$1${REDACTED}`],
  ...SECRET_RULES.map((r) => [new RegExp(r.re.source, r.re.flags.includes('g') ? r.re.flags : `${r.re.flags}g`), REDACTED] as const),
  [/\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{16,}/g, REDACTED],
  [/[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){1,8}/gu, REDACTED],
];

function redactText(raw: string, extra: readonly FlightRedactor[]): string {
  const long = raw.length > SCAN_TEXT;
  let out = long ? raw.slice(0, SCAN_TEXT) : raw;
  try {
    for (const [re, by] of TEXT_RULES) out = out.replace(re, by);
    for (const fn of extra) out = fn(out);
  } catch { return FAILED; }
  if (typeof out !== 'string') return FAILED;
  // A secret cut in half at SCAN_TEXT may match no rule, so the end of a scanned part is never kept.
  const end = Math.min(MAX_TEXT, long ? Math.max(0, out.length - CUT_MARGIN) : out.length);
  return end < out.length || long ? `${out.slice(0, end)}…(${raw.length} chars)` : out;
}

/** A plain JSON copy of `value` with no secret, no cycle and a bounded size. */
export function redactFlightData(value: unknown, extra: readonly FlightRedactor[] = []): FlightValue {
  let nodes = 0;
  const open = new Set<NonNullable<unknown>>();
  const inside = (v: NonNullable<unknown>, depth: number): FlightValue => {
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return `[${v.byteLength} bytes]`;
    if (v instanceof Error) {
      const cause: unknown = v.cause, more = Object.entries(v).filter(([k]) => k !== 'cause');
      return walkEntries([['name', v.name], ['message', v.message], ...(cause === undefined ? [] : [['cause', cause] as const]), ...more], depth);
    }
    if (v instanceof Map) return walkEntries([...v].map(([k, x]) => [typeof k === 'string' ? k : typeof k, x] as const), depth);
    if (v instanceof Set || Array.isArray(v)) {
      const items: unknown[] = [...v];
      // Raw header lists are flat: a name, then its value.
      const out = items.slice(0, MAX_WIDTH).map((x, i) => {
        const before = items[i - 1];
        return typeof before === 'string' && before.length < 64 && sensitive(before) && x !== null ? REDACTED : walk(x, depth + 1);
      });
      return items.length > MAX_WIDTH ? [...out, `…(${items.length} items)`] : out;
    }
    const entries = Object.entries(v);
    const label = entries.find(([k, x]) => /^(?:name|key|header|field)$/i.test(k) && typeof x === 'string' && sensitive(x));
    return walkEntries(label ? entries.map(([k, x]) => [k, /^values?$/i.test(k) ? REDACTED : x] as const) : entries, depth);
  };
  const walkEntries = (entries: readonly (readonly [string, unknown])[], depth: number): FlightValue => {
    const out: Record<string, FlightValue> = {};
    for (const [k, x] of entries.slice(0, MAX_WIDTH).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const name = k === '__proto__' ? '[__proto__]' : redactText(k, extra);
      out[name] = sensitive(k) && x !== null && x !== undefined && typeof x !== 'boolean' ? REDACTED : walk(x, depth + 1);
    }
    if (entries.length > MAX_WIDTH) out['…'] = `${entries.length} keys`;
    return out;
  };
  const walk = (v: unknown, depth: number): FlightValue => {
    nodes += 1;
    if (nodes > MAX_NODES) return '[TRUNCATED]';
    if (typeof v === 'string') return redactText(v, extra);
    if (v === null || v === undefined || typeof v === 'boolean') return v ?? null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
    if (typeof v !== 'object') return typeof v === 'bigint' ? String(v) : `[${typeof v}]`;
    if (open.has(v)) return '[CIRCULAR]';
    if (depth >= MAX_DEPTH) return '[TRUNCATED]';
    open.add(v);
    try { return inside(v, depth); } catch { return FAILED; } finally { open.delete(v); }
  };
  return walk(value, 0);
}

// ---- the ring -------------------------------------------------------------------------------------------------------
export interface FlightRecorderOptions {
  readonly maxEvents: number;
  /** Ceiling on the JSON size of everything held. An event larger than this is kept as a marker without its data. */
  readonly maxBytes: number;
  readonly extraRedactors?: readonly FlightRedactor[];
  readonly now?: () => number;
}
export interface FlightRecorder {
  record(event: FlightEventInput): void;
  snapshot(reason: string): FlightBundle;
  readonly size: number;
  readonly bytes: number;
}
const MIN_BYTES = 1024;
const digestOf = (b: Omit<FlightBundle, 'digest'>): string => sha256(JSON.stringify([b.schema, b.reason, b.recorded, b.dropped, b.events]));

export function createFlightRecorder(o: FlightRecorderOptions): FlightRecorder {
  if (!Number.isSafeInteger(o.maxEvents) || o.maxEvents < 1) throw new Error('INVALID_MAX_EVENTS');
  if (!Number.isSafeInteger(o.maxBytes) || o.maxBytes < MIN_BYTES) throw new Error(`INVALID_MAX_BYTES: at least ${MIN_BYTES}`);
  const extra = o.extraRedactors ?? [], now = o.now ?? Date.now;
  const slots = new Map<number, { readonly event: FlightEvent; readonly bytes: number }>();
  let oldest = 0, count = 0, bytes = 0, seq = 0;
  const evictOldest = (): void => {
    bytes -= slots.get(oldest)?.bytes ?? 0;
    slots.delete(oldest);
    oldest = (oldest + 1) % o.maxEvents;
    count -= 1;
  };
  const sizeOf = (e: FlightEvent): number => Buffer.byteLength(JSON.stringify(e));
  return {
    get size() { return count; },
    get bytes() { return bytes; },
    record(input) {
      seq += 1;
      const data = redactFlightData(input.data, extra);
      let event: FlightEvent = { seq, atMs: now(), kind: input.kind, name: redactText(input.name, extra).slice(0, 200), data };
      let size = sizeOf(event);
      if (size > o.maxBytes) {
        event = { ...event, name: event.name.slice(0, 40), data: { oversizedBytes: size } };
        size = sizeOf(event);
      }
      const fits = (): boolean => count === 0 || (count < o.maxEvents && bytes + size <= o.maxBytes);
      while (!fits()) evictOldest();
      slots.set((oldest + count) % o.maxEvents, { event, bytes: size });
      count += 1;
      bytes += size;
    },
    snapshot(reason) {
      const events = Array.from({ length: count }, (_, i) => slots.get((oldest + i) % o.maxEvents)?.event).filter((e) => e !== undefined);
      const bundle = { schema: FLIGHT_BUNDLE_SCHEMA, reason: redactText(reason, extra), recorded: seq, dropped: seq - count, events } as const;
      return { ...bundle, digest: digestOf(bundle) };
    },
  };
}

// ---- replay ---------------------------------------------------------------------------------------------------------
const isKind = (x: unknown): x is FlightKind => FLIGHT_KINDS.some((k) => k === x);

/** Read a stored bundle. One that was edited, or is not a bundle, is refused; its data is redacted again on the way in. */
export function parseFlightBundle(text: string): FlightBundle {
  const raw = parseJson(text);
  if (!isRecord(raw) || raw['schema'] !== FLIGHT_BUNDLE_SCHEMA || !Array.isArray(raw['events'])) throw new Error('NOT_A_FLIGHT_BUNDLE');
  const { reason, recorded, dropped, digest } = raw;
  if (typeof reason !== 'string' || typeof recorded !== 'number' || typeof dropped !== 'number') throw new Error('NOT_A_FLIGHT_BUNDLE');
  const events = raw['events'].map((e: unknown): FlightEvent => {
    if (!isRecord(e)) throw new Error('NOT_A_FLIGHT_EVENT');
    const { seq, atMs, kind, name } = e;
    if (typeof seq !== 'number' || typeof atMs !== 'number' || !isKind(kind) || typeof name !== 'string') throw new Error('NOT_A_FLIGHT_EVENT');
    return { seq, atMs, kind, name, data: redactFlightData(e['data']) };
  });
  const bundle = { schema: FLIGHT_BUNDLE_SCHEMA, reason, recorded, dropped, events } as const;
  if (digestOf(bundle) !== digest) throw new Error('FLIGHT_BUNDLE_DIGEST_MISMATCH');
  return { ...bundle, digest: digestOf(bundle) };
}

export interface ReplayTestOptions {
  /** Import path, seen from the emitted file, of the module holding the handler. */
  readonly module: string;
  /** Its exported `(event) => unknown`, called once for each captured event that is not an `error` (default `replay`). */
  readonly handler?: string;
  readonly testName?: string;
}

/** A test that fails while the captured sequence still breaks the handler, and passes once it no longer does. */
export function emitReplayTest(bundle: FlightBundle, o: ReplayTestOptions): string {
  const handler = o.handler ?? 'replay';
  if (!/^[A-Za-z_$][\w$]*$/.test(handler)) throw new Error('INVALID_HANDLER_NAME');
  if (o.module === '') throw new Error('INVALID_MODULE');
  const { events, reason } = parseFlightBundle(JSON.stringify(bundle));
  if (!events.some((e) => e.kind !== 'error')) throw new Error('NOTHING_TO_REPLAY');
  const lines = events.map((e) => `  ${JSON.stringify(e)},`);
  return `// Generated from flight bundle ${bundle.digest}. Every value was redacted when it was recorded.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ${handler} as handle } from ${JSON.stringify(o.module)};

interface CapturedEvent { readonly seq: number; readonly atMs: number; readonly kind: string; readonly name: string; readonly data: unknown }
const captured: readonly CapturedEvent[] = [
${lines.join('\n')}
];

test(${JSON.stringify(o.testName ?? `replay: ${reason}`)}, async () => {
  const survived: number[] = [], sequence = captured.filter((e) => e.kind !== 'error');
  for (const event of sequence) {
    await assert.doesNotReject(async () => { await handle(event); }, \`event \${event.seq} (\${event.kind} \${event.name}) broke the handler\`);
    survived.push(event.seq);
  }
  assert.deepEqual(survived, sequence.map((e) => e.seq));
});
`;
}
