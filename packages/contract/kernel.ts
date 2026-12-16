// The kernel's four primitives: a Pin (what exact bytes we depend on), a Receipt (what a check concluded about which
// inputs), an Event (what happened, when, by whom) and a Fact (what we believe, on what evidence, until when).
// Pure: no wall clock, randomness or I/O. Every time is passed in as a strict UTC instant; every record enters through
// a strict parser that refuses unknown keys, so a typo or an injected field is an error, never ignored.
import { err, ok } from './brand.ts';
import type { ActorId, Brand, Parsed } from './brand.ts';
import { sha256 } from './narrow.ts';
import { parseActorId } from './parse.ts';
import { isRecord, parseStrictJson, unknownKeys } from './strict-json.ts';
import type { FieldValue, WideEventRecord } from './wide-event.ts';
import { canonicalJson } from './write-guard.ts';

export const PIN_SCHEMA = 'siso.pin/1';
export const RECEIPT_SCHEMA = 'siso.receipt/1';
export const EVENT_SCHEMA = 'siso.event/1';
export const FACT_SCHEMA = 'siso.fact/1';
export const KERNEL_LIMITS = { maxIdChars: 128, maxTextChars: 1024, maxFields: 128 } as const;

/** A stable record id: letters, digits and `._:-/@`, starting with a letter or digit, at most 128 chars. */
export type KernelId = Brand<string, 'KernelId'>;
/** A strict UTC instant `YYYY-MM-DDTHH:MM:SS[.sss]Z` naming a real calendar time. */
export type IsoInstant = Brand<string, 'IsoInstant'>;
/** 64 lowercase hex chars. */
export type Sha256Hex = Brand<string, 'Sha256Hex'>;
export type Verdict = 'pass' | 'fail' | 'inconclusive';
export const VERDICTS: readonly Verdict[] = ['pass', 'fail', 'inconclusive'];

export type Pin = Brand<{
  readonly schema: typeof PIN_SCHEMA; readonly id: KernelId; readonly target: string; readonly digestSha256: Sha256Hex;
  readonly pinnedAt: IsoInstant; readonly source: string;
}, 'Pin'>;

export type KernelReceipt = Brand<{
  readonly schema: typeof RECEIPT_SCHEMA; readonly id: KernelId; readonly subject: string; readonly verdict: Verdict;
  readonly inputsSha256: Sha256Hex; readonly producedAt: IsoInstant; readonly signerKid?: KernelId; readonly sig?: string;
}, 'KernelReceipt'>;

export type KernelEvent = Brand<{
  readonly schema: typeof EVENT_SCHEMA; readonly id: KernelId; readonly kind: string; readonly at: IsoInstant;
  readonly actor?: ActorId; readonly traceId?: KernelId; readonly fields: Readonly<Record<string, FieldValue>>;
}, 'KernelEvent'>;

export type Fact = Brand<{
  readonly schema: typeof FACT_SCHEMA; readonly id: KernelId; readonly claim: string; readonly value: FieldValue;
  readonly evidenceRef: string; readonly observedAt: IsoInstant; readonly expiresAt?: IsoInstant;
}, 'Fact'>;

export type KernelRecord = Pin | KernelReceipt | KernelEvent | Fact;

const ID = /^[A-Za-z0-9][\w.:@/-]*$/;
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ED25519_SIG = /^[A-Za-z0-9+/]{86}==$/;
const FIELD_KEY = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;

export function parseKernelId(input: unknown, what = 'id'): Parsed<KernelId> {
  if (typeof input !== 'string' || input.length === 0) return err(`${what}: expected a non-empty string`);
  if (input.length > KERNEL_LIMITS.maxIdChars) return err(`${what}: ${input.length} chars is over ${KERNEL_LIMITS.maxIdChars}`);
  if (!ID.test(input)) return err(`${what}: "${input}" has a character outside [A-Za-z0-9._:@/-]`);
  return ok(input as KernelId);
}

const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const isLeap = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysInMonth = (y: number, mo: number): number => (mo === 2 && isLeap(y) ? 29 : (DAYS[mo - 1] ?? 0));

/** Parses a strict UTC instant; refuses offsets, a missing Z and impossible dates such as 2026-02-30. */
export function parseIsoInstant(input: unknown, what = 'time'): Parsed<IsoInstant> {
  if (typeof input !== 'string') return err(`${what}: expected an ISO-8601 UTC string`);
  const m = INSTANT.exec(input);
  if (m === null) return err(`${what}: "${input}" is not YYYY-MM-DDTHH:MM:SS[.sss]Z`);
  const n = (i: number): number => Number(m[i] ?? '');
  const [y, mo, d, h, mi, s] = [n(1), n(2), n(3), n(4), n(5), n(6)];
  const real = mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth(y, mo) && h < 24 && mi < 60 && s < 60;
  return real ? ok(input as IsoInstant) : err(`${what}: "${input}" is not a real calendar time`);
}

export function parseSha256Hex(input: unknown, what = 'sha256'): Parsed<Sha256Hex> {
  return typeof input === 'string' && HEX64.test(input) ? ok(input as Sha256Hex) : err(`${what}: expected 64 lowercase hex chars`);
}

/** Epoch milliseconds of a parsed instant (pure: the instant is data, not the clock). */
export function instantMs(t: IsoInstant): number {
  return Date.parse(t);
}

function text(input: unknown, what: string): Parsed<string> {
  if (typeof input !== 'string' || input.trim() === '') return err(`${what}: expected a non-empty string`);
  if (input.length > KERNEL_LIMITS.maxTextChars) return err(`${what}: ${input.length} chars is over ${KERNEL_LIMITS.maxTextChars}`);
  return ok(input);
}

function fieldValue(input: unknown, what: string): Parsed<FieldValue> {
  if (input === null || typeof input === 'string' || typeof input === 'boolean') return ok(input);
  if (typeof input === 'number' && Number.isFinite(input)) return ok(input);
  return err(`${what}: expected a string, finite number, boolean or null`);
}

/** Checks the object shape shared by every record: a record, the right schema, no unknown keys. */
function envelope(input: unknown, schema: string, keys: readonly string[]): Parsed<Record<string, unknown>> {
  if (!isRecord(input)) return err(`${schema}: expected an object`);
  if (input['schema'] !== schema) return err(`${schema}: schema is ${JSON.stringify(input['schema'])}`);
  const extra = unknownKeys(input, ['schema', ...keys]);
  return extra.length > 0 ? err(`${schema}: unknown key(s) ${extra.join(', ')}`) : ok(input);
}

/** Runs each field parser in order and returns the first error, so a record is all-valid or refused. */
function collect(parts: Readonly<Record<string, Parsed<unknown>>>): Parsed<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(parts)) {
    if (!p.ok) return err(p.error);
    if (p.value !== undefined) out[k] = p.value;
  }
  return ok(out);
}

const optional = <T>(input: unknown, parse: (v: unknown) => Parsed<T>): Parsed<T | undefined> =>
  input === undefined ? ok(undefined) : parse(input);

export function parsePin(input: unknown): Parsed<Pin> {
  const e = envelope(input, PIN_SCHEMA, ['id', 'target', 'digestSha256', 'pinnedAt', 'source']);
  if (!e.ok) return e;
  const v = e.value;
  const r = collect({
    id: parseKernelId(v['id'], 'pin.id'), target: text(v['target'], 'pin.target'),
    digestSha256: parseSha256Hex(v['digestSha256'], 'pin.digestSha256'), pinnedAt: parseIsoInstant(v['pinnedAt'], 'pin.pinnedAt'),
    source: text(v['source'], 'pin.source'),
  });
  return r.ok ? ok({ schema: PIN_SCHEMA, ...r.value } as Pin) : r;
}

export function parseKernelReceipt(input: unknown): Parsed<KernelReceipt> {
  const e = envelope(input, RECEIPT_SCHEMA, ['id', 'subject', 'verdict', 'inputsSha256', 'producedAt', 'signerKid', 'sig']);
  if (!e.ok) return e;
  const v = e.value;
  const verdict = v['verdict'];
  if (typeof verdict !== 'string' || !(VERDICTS as readonly string[]).includes(verdict)) return err(`receipt.verdict: expected one of ${VERDICTS.join(', ')}`);
  if ((v['signerKid'] === undefined) !== (v['sig'] === undefined)) return err('receipt: signerKid and sig come together or not at all');
  const r = collect({
    id: parseKernelId(v['id'], 'receipt.id'), subject: text(v['subject'], 'receipt.subject'), verdict: ok(verdict),
    inputsSha256: parseSha256Hex(v['inputsSha256'], 'receipt.inputsSha256'), producedAt: parseIsoInstant(v['producedAt'], 'receipt.producedAt'),
    signerKid: optional(v['signerKid'], (x) => parseKernelId(x, 'receipt.signerKid')),
    sig: optional(v['sig'], (x) => (typeof x === 'string' && ED25519_SIG.test(x) ? ok(x) : err('receipt.sig: expected a base64 Ed25519 signature'))),
  });
  return r.ok ? ok({ schema: RECEIPT_SCHEMA, ...r.value } as KernelReceipt) : r;
}

export function parseFields(input: unknown, what = 'fields'): Parsed<Readonly<Record<string, FieldValue>>> {
  if (!isRecord(input)) return err(`${what}: expected an object`);
  const keys = Object.keys(input);
  if (keys.length > KERNEL_LIMITS.maxFields) return err(`${what}: ${keys.length} fields is over ${KERNEL_LIMITS.maxFields}`);
  const out: Record<string, FieldValue> = {};
  for (const k of keys.toSorted()) {
    if (!FIELD_KEY.test(k)) return err(`${what}: key "${k}" is not dotted snake_case`);
    const fv = fieldValue(input[k], `${what}.${k}`);
    if (!fv.ok) return fv;
    out[k] = fv.value;
  }
  return ok(out);
}

export function parseKernelEvent(input: unknown): Parsed<KernelEvent> {
  const e = envelope(input, EVENT_SCHEMA, ['id', 'kind', 'at', 'actor', 'traceId', 'fields']);
  if (!e.ok) return e;
  const v = e.value;
  const kind = typeof v['kind'] === 'string' && FIELD_KEY.test(v['kind']) ? ok(v['kind']) : err('event.kind: expected dotted snake_case');
  const r = collect({
    id: parseKernelId(v['id'], 'event.id'), kind, at: parseIsoInstant(v['at'], 'event.at'),
    actor: optional(v['actor'], parseActorId), traceId: optional(v['traceId'], (x) => parseKernelId(x, 'event.traceId')),
    fields: parseFields(v['fields'], 'event.fields'),
  });
  return r.ok ? ok({ schema: EVENT_SCHEMA, ...r.value } as KernelEvent) : r;
}

export function parseFact(input: unknown): Parsed<Fact> {
  const e = envelope(input, FACT_SCHEMA, ['id', 'claim', 'value', 'evidenceRef', 'observedAt', 'expiresAt']);
  if (!e.ok) return e;
  const v = e.value;
  if (!('value' in v)) return err('fact.value: missing');
  const r = collect({
    id: parseKernelId(v['id'], 'fact.id'), claim: text(v['claim'], 'fact.claim'), value: fieldValue(v['value'], 'fact.value'),
    evidenceRef: text(v['evidenceRef'], 'fact.evidenceRef'), observedAt: parseIsoInstant(v['observedAt'], 'fact.observedAt'),
    expiresAt: optional(v['expiresAt'], (x) => parseIsoInstant(x, 'fact.expiresAt')),
  });
  if (!r.ok) return r;
  const fact = { schema: FACT_SCHEMA, ...r.value } as Fact;
  if (fact.expiresAt !== undefined && instantMs(fact.expiresAt) <= instantMs(fact.observedAt)) return err('fact.expiresAt: must be after observedAt');
  return ok(fact);
}

/** Parses any kernel record from strict JSON text, dispatching on its `schema`. */
export function parseKernelJson(textIn: string): Parsed<KernelRecord> {
  const j = parseStrictJson(textIn);
  if (!j.ok) return j;
  const schema = isRecord(j.value) ? j.value['schema'] : undefined;
  switch (schema) {
    case PIN_SCHEMA: return parsePin(j.value);
    case RECEIPT_SCHEMA: return parseKernelReceipt(j.value);
    case EVENT_SCHEMA: return parseKernelEvent(j.value);
    case FACT_SCHEMA: return parseFact(j.value);
    default: return err(`kernel: unknown schema ${JSON.stringify(schema)}`);
  }
}

/** Lifts a WideEvent into a kernel event; outcome, duration and dropped-field count become fields. */
export function fromWideEvent(
  rec: WideEventRecord,
  meta: { readonly id: string; readonly at: string; readonly actor?: string; readonly traceId?: string },
): Parsed<KernelEvent> {
  return parseKernelEvent({
    schema: EVENT_SCHEMA, id: meta.id, kind: rec.name, at: meta.at, actor: meta.actor, traceId: meta.traceId,
    fields: { ...rec.fields, outcome: rec.outcome, duration_ms: rec.durationMs, dropped: rec.dropped },
  });
}

/** Whether a fact still holds at `at` (a passed-in instant, never the clock): observed by then and not yet expired. */
export function factHolds(fact: Fact, at: IsoInstant): boolean {
  const t = instantMs(at);
  return instantMs(fact.observedAt) <= t && (fact.expiresAt === undefined || t < instantMs(fact.expiresAt));
}

/** The bytes a receipt signature covers: the receipt without `sig`, canonical JSON. */
export function receiptSigningPayload(r: KernelReceipt): string {
  return canonicalJson(Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'sig')));
}

/** A content address for any kernel record: sha256 of its canonical JSON. */
export function kernelDigest(r: KernelRecord): Sha256Hex {
  return sha256(canonicalJson(r)) as Sha256Hex;
}
