// Pure zero-dep JSON Schema request-body sampler generating deterministic valid minimal, valid full, and
// boundary/malformed validation test shapes so API validation suites can assert 400/422 rejection reliably.
// Zero I/O, zero wall clock, zero randomness.
import { isRecord } from '../types.ts';

export type JsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
export type BoundarySampleKind =
  | 'negative-number' | 'below-minimum' | 'above-maximum' | 'missing-required' | 'wrong-type'
  | 'oversized-string' | 'undersized-string' | 'invalid-enum' | 'oversized-array' | 'undersized-array' | 'extra-property';

export interface JsonSchema {
  readonly type?: JsonSchemaType | readonly JsonSchemaType[]; readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[]; readonly additionalProperties?: boolean | JsonSchema; readonly items?: JsonSchema;
  readonly minItems?: number; readonly maxItems?: number; readonly enum?: readonly unknown[]; readonly const?: unknown;
  readonly default?: unknown; readonly minimum?: number; readonly maximum?: number; readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number; readonly multipleOf?: number; readonly minLength?: number; readonly maxLength?: number;
  readonly format?: string; readonly pattern?: string; readonly nullable?: boolean;
  readonly oneOf?: readonly JsonSchema[]; readonly anyOf?: readonly JsonSchema[]; readonly allOf?: readonly JsonSchema[];
}
export interface BoundarySample {
  readonly id: string; readonly kind: BoundarySampleKind; readonly path: string;
  readonly description: string; readonly value: unknown; readonly expectedStatuses: readonly number[];
}
export interface SchemaSampleOptions {
  readonly maxDepth?: number; readonly defaultMaxStringLength?: number; readonly expectedRejectStatuses?: readonly number[];
}
export interface SchemaSampleBundle { readonly minimal: unknown; readonly full: unknown; readonly invalid: readonly BoundarySample[] }

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_REJECT_STATUSES: readonly number[] = [400, 422];
const INVALID_ENUM_SENTINEL = '__crucible_invalid_enum__';
const INVALID_ENUM_ALT = 987_654_321;

const hi = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : Math.max(a, b));
const lo = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : Math.min(a, b));

function mergeAllOf(schema: JsonSchema): JsonSchema {
  if (schema.allOf === undefined || schema.allOf.length === 0) return schema;
  const props: Record<string, JsonSchema> = { ...schema.properties };
  const req = new Set<string>(schema.required ?? []);
  let type = schema.type, minimum = schema.minimum, maximum = schema.maximum;
  let exclusiveMinimum = schema.exclusiveMinimum, exclusiveMaximum = schema.exclusiveMaximum;
  let minLength = schema.minLength, maxLength = schema.maxLength, minItems = schema.minItems, maxItems = schema.maxItems;
  let additionalProperties = schema.additionalProperties, items = schema.items;
  for (const part of schema.allOf) {
    const r = mergeAllOf(part);
    if (r.type !== undefined && type === undefined) type = r.type;
    if (r.properties !== undefined) for (const [k, v] of Object.entries(r.properties)) props[k] = v;
    for (const k of r.required ?? []) req.add(k);
    minimum = hi(minimum, r.minimum); maximum = lo(maximum, r.maximum);
    exclusiveMinimum = hi(exclusiveMinimum, r.exclusiveMinimum); exclusiveMaximum = lo(exclusiveMaximum, r.exclusiveMaximum);
    minLength = hi(minLength, r.minLength); maxLength = lo(maxLength, r.maxLength);
    minItems = hi(minItems, r.minItems); maxItems = lo(maxItems, r.maxItems);
    if (r.additionalProperties === false) additionalProperties = false;
    if (r.items !== undefined && items === undefined) items = r.items;
  }
  return {
    ...schema, ...(type !== undefined ? { type } : {}), ...(Object.keys(props).length > 0 ? { properties: props } : {}),
    ...(req.size > 0 ? { required: [...req] } : {}), ...(minimum !== undefined ? { minimum } : {}), ...(maximum !== undefined ? { maximum } : {}),
    ...(exclusiveMinimum !== undefined ? { exclusiveMinimum } : {}), ...(exclusiveMaximum !== undefined ? { exclusiveMaximum } : {}),
    ...(minLength !== undefined ? { minLength } : {}), ...(maxLength !== undefined ? { maxLength } : {}),
    ...(minItems !== undefined ? { minItems } : {}), ...(maxItems !== undefined ? { maxItems } : {}),
    ...(additionalProperties !== undefined ? { additionalProperties } : {}), ...(items !== undefined ? { items } : {}),
  };
}

function resolveSchema(raw: JsonSchema): JsonSchema {
  const merged = mergeAllOf(raw), branches = merged.oneOf ?? merged.anyOf;
  return branches !== undefined && branches.length > 0 ? resolveSchema(branches.find((b) => b.type !== 'null') ?? branches[0] ?? {}) : merged;
}

function primaryType(s: JsonSchema): JsonSchemaType {
  if (typeof s.type === 'string') return s.type;
  if (Array.isArray(s.type)) return s.type.find((t) => t !== 'null') ?? s.type[0] ?? 'string';
  return s.properties !== undefined || s.required !== undefined ? 'object' : s.items !== undefined ? 'array' : 'string';
}

function sampleString(s: JsonSchema, mode: 'minimal' | 'full'): string {
  const minLen = Math.max(0, s.minLength ?? 0);
  let base: string;
  switch (s.format) {
    case 'uuid': base = mode === 'minimal' ? '00000000-0000-4000-8000-000000000001' : '00000000-0000-4000-8000-000000000002'; break;
    case 'email': base = [mode === 'minimal' ? 'min' : 'full', 'example.invalid'].join('@'); break;
    case 'uri': case 'url': base = ['https:', '', 'app.example', mode === 'minimal' ? 'item' : 'items/full'].join('/'); break;
    case 'date': base = '2026-01-15'; break;
    case 'date-time': base = '2026-01-15T00:00:00Z'; break;
    case 'ipv4': base = '192.0.2.1'; break;
    default: base = mode === 'minimal' ? 'a' : 'sample-value'; break;
  }
  if (s.maxLength !== undefined && base.length > s.maxLength) base = base.slice(0, Math.max(0, s.maxLength));
  return base.length < minLen ? `${base}${'a'.repeat(minLen - base.length)}` : base;
}

function sampleNumeric(s: JsonSchema, isInt: boolean, mode: 'minimal' | 'full'): number {
  const exLow = s.exclusiveMinimum === undefined ? undefined : (isInt ? Math.floor(s.exclusiveMinimum) + 1 : s.exclusiveMinimum + 0.5);
  const exHigh = s.exclusiveMaximum === undefined ? undefined : (isInt ? Math.ceil(s.exclusiveMaximum) - 1 : s.exclusiveMaximum - 0.5);
  const low = hi(s.minimum, exLow), high = lo(s.maximum, exHigh);
  let val = mode === 'minimal' ? 0 : 1;
  if (low !== undefined && high !== undefined) {
    const bumped = isInt ? low + 1 : low + Math.min(1, (high - low) / 2);
    val = mode === 'minimal' ? low : (bumped <= high ? bumped : low);
  } else if (low !== undefined) val = mode === 'minimal' ? low : low + 1;
  else if (high !== undefined) val = mode === 'minimal' ? Math.min(0, high) : high;
  if (s.multipleOf !== undefined && s.multipleOf > 0) {
    let snapped = Math.ceil(val / s.multipleOf) * s.multipleOf;
    if (high !== undefined && snapped > high) snapped = Math.floor(high / s.multipleOf) * s.multipleOf;
    val = snapped;
  }
  return isInt ? Math.trunc(val) : val;
}

function sampleValid(raw: JsonSchema, mode: 'minimal' | 'full', depth: number, maxDepth: number): unknown {
  const s = resolveSchema(raw);
  if (s.const !== undefined) return s.const;
  if (s.enum !== undefined && s.enum.length > 0) return s.enum[mode === 'full' && s.enum.length > 1 ? 1 : 0] ?? s.enum[0];
  const kind = primaryType(s);
  if (mode === 'minimal' && s.default !== undefined && kind !== 'object') return s.default;
  switch (kind) {
    case 'null': return null;
    case 'boolean': return mode === 'full';
    case 'string': return sampleString(s, mode);
    case 'integer': return sampleNumeric(s, true, mode);
    case 'number': return sampleNumeric(s, false, mode);
    case 'array': {
      if (depth >= maxDepth) return [];
      const min = Math.max(0, s.minItems ?? 0), want = mode === 'minimal' ? min : Math.max(1, min);
      const count = s.maxItems !== undefined ? Math.min(want, s.maxItems) : want;
      const itemSchema = s.items ?? { type: 'string' };
      return Array.from({ length: count }, () => sampleValid(itemSchema, mode, depth + 1, maxDepth));
    }
    case 'object': {
      if (depth >= maxDepth) return {};
      const props = s.properties ?? {};
      const keys = mode === 'minimal' ? (s.required ?? []) : [...new Set([...Object.keys(props), ...(s.required ?? [])])];
      const out: Record<string, unknown> = {};
      for (const k of keys) out[k] = sampleValid(props[k] ?? { type: 'string' }, mode, depth + 1, maxDepth);
      return out;
    }
    default: { const ex: never = kind; throw new Error(`schema-samples: unsupported type ${String(ex)}`); }
  }
}

export const sampleValidMinimal = (schema: JsonSchema, options: SchemaSampleOptions = {}): unknown =>
  sampleValid(schema, 'minimal', 0, options.maxDepth ?? DEFAULT_MAX_DEPTH);
export const sampleValidFull = (schema: JsonSchema, options: SchemaSampleOptions = {}): unknown =>
  sampleValid(schema, 'full', 0, options.maxDepth ?? DEFAULT_MAX_DEPTH);

const WRONG_TYPE: Readonly<Record<JsonSchemaType, unknown>> = {
  string: 12_345, integer: 'not-an-integer', number: 'not-a-number', boolean: 'not-a-boolean',
  object: 'not-an-object', array: 'not-an-array', null: 'not-null',
};

function cloneJson(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((item) => cloneJson(item));
  if (!isRecord(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v)) out[k] = cloneJson(val);
  return out;
}

type MutAction = { readonly op: 'set'; readonly val: unknown } | { readonly op: 'del'; readonly key: string };
function mutateAt(root: unknown, segs: readonly (string | number)[], act: MutAction): unknown {
  if (act.op === 'set' && segs.length === 0) return act.val;
  const copy = cloneJson(root), limit = act.op === 'set' ? segs.length - 1 : segs.length;
  let cur: unknown = copy;
  for (let i = 0; i < limit; i += 1) {
    const seg = segs[i];
    if (Array.isArray(cur) && typeof seg === 'number') cur = cur[seg];
    else if (isRecord(cur) && typeof seg === 'string') cur = cur[seg];
  }
  if (act.op === 'del') { if (isRecord(cur)) delete cur[act.key]; return copy; }
  const last = segs[segs.length - 1];
  if (Array.isArray(cur) && typeof last === 'number') cur[last] = act.val;
  else if (isRecord(cur) && typeof last === 'string') cur[last] = act.val;
  return copy;
}

const fmtPtr = (segs: readonly (string | number)[]): string =>
  segs.length === 0 ? '/' : `/${segs.map((s) => String(s).replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`;
const slugPtr = (segs: readonly (string | number)[]): string => (segs.length === 0 ? 'root' : segs.map(String).join('.'));

/** Generate deterministic single-fault boundary and malformed validation test shapes for `schema`. */
export function sampleBoundaryCases(schema: JsonSchema, options: SchemaSampleOptions = {}): readonly BoundarySample[] {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const expectedStatuses = options.expectedRejectStatuses ?? DEFAULT_REJECT_STATUSES;
  const base = sampleValidFull(schema, { maxDepth }), samples: BoundarySample[] = [];
  const push = (segs: readonly (string | number)[], kind: BoundarySampleKind, sfx: string, desc: string, value: unknown): void => {
    samples.push({ id: `${slugPtr(segs)}:${kind}${sfx}`, kind, path: fmtPtr(segs), description: desc, value, expectedStatuses });
  };

  const walk = (rawNode: JsonSchema, segs: readonly (string | number)[], depth: number): void => {
    if (depth > maxDepth) return;
    const node = resolveSchema(rawNode), kind = primaryType(node), ptr = fmtPtr(segs);
    const set = (val: unknown): unknown => mutateAt(base, segs, { op: 'set', val });
    push(segs, 'wrong-type', '', `wrong type at ${ptr} (expected ${kind})`, set(WRONG_TYPE[kind]));
    if (kind === 'integer') push(segs, 'wrong-type', '-float', `non-integer float at ${ptr}`, set(sampleNumeric(node, true, 'minimal') + 0.5));
    if (node.const !== undefined || (node.enum !== undefined && node.enum.length > 0)) {
      const deny = node.const !== undefined ? [node.const] : (node.enum ?? []);
      const bad = deny.includes(INVALID_ENUM_SENTINEL) ? INVALID_ENUM_ALT : INVALID_ENUM_SENTINEL;
      push(segs, 'invalid-enum', '', `value outside enum/const at ${ptr}`, set(bad));
    }
    if (kind === 'integer' || kind === 'number') {
      const nonNeg = (node.minimum !== undefined && node.minimum >= 0) || (node.exclusiveMinimum !== undefined && node.exclusiveMinimum >= 0);
      if (nonNeg) push(segs, 'negative-number', '', `negative (-1) for non-negative ${kind} at ${ptr}`, set(-1));
      if (node.minimum !== undefined && node.minimum !== 0 && (!nonNeg || node.minimum - 1 !== -1)) {
        push(segs, 'below-minimum', '', `below minimum (${node.minimum}) at ${ptr}`, set(node.minimum - 1));
      }
      if (node.exclusiveMinimum !== undefined) push(segs, 'below-minimum', '-exclusive', `violates exclusiveMinimum at ${ptr}`, set(node.exclusiveMinimum));
      if (node.maximum !== undefined) push(segs, 'above-maximum', '', `exceeds maximum (${node.maximum}) at ${ptr}`, set(node.maximum + 1));
      if (node.exclusiveMaximum !== undefined) push(segs, 'above-maximum', '-exclusive', `violates exclusiveMaximum at ${ptr}`, set(node.exclusiveMaximum));
    }
    if (kind === 'string') {
      const maxLen = node.maxLength ?? options.defaultMaxStringLength;
      if (maxLen !== undefined) push(segs, 'oversized-string', '', `exceeds maxLength (${maxLen}) at ${ptr}`, set('x'.repeat(maxLen + 1)));
      if (node.minLength !== undefined && node.minLength > 0) {
        push(segs, 'undersized-string', '', `below minLength (${node.minLength}) at ${ptr}`, set('x'.repeat(node.minLength - 1)));
      }
    }
    if (kind === 'array') {
      const itemS = node.items ?? { type: 'string' };
      const mkItems = (n: number): unknown[] => Array.from({ length: n }, () => sampleValid(itemS, 'minimal', depth + 1, maxDepth));
      if (node.minItems !== undefined && node.minItems > 0) {
        push(segs, 'undersized-array', '', `below minItems (${node.minItems}) at ${ptr}`, set(mkItems(node.minItems - 1)));
      }
      if (node.maxItems !== undefined) push(segs, 'oversized-array', '', `exceeds maxItems (${node.maxItems}) at ${ptr}`, set(mkItems(node.maxItems + 1)));
      if (node.items !== undefined && depth < maxDepth) {
        const arr = sampleValid(node, 'full', depth, maxDepth);
        if (Array.isArray(arr) && arr.length > 0) walk(node.items, [...segs, 0], depth + 1);
      }
    }
    if (kind === 'object') {
      for (const reqKey of node.required ?? []) {
        push([...segs, reqKey], 'missing-required', '', `missing required "${reqKey}"`, mutateAt(base, segs, { op: 'del', key: reqKey }));
      }
      if (node.additionalProperties === false) {
        const extra = [...segs, '__crucible_extra__'];
        push(extra, 'extra-property', '', `unexpected property at ${ptr}`, mutateAt(base, extra, { op: 'set', val: 'unexpected' }));
      }
      if (depth < maxDepth) for (const [k, ps] of Object.entries(node.properties ?? {})) walk(ps, [...segs, k], depth + 1);
    }
  };
  walk(schema, [], 0);
  return samples;
}

export const generateSchemaSamples = (schema: JsonSchema, options: SchemaSampleOptions = {}): SchemaSampleBundle => ({
  minimal: sampleValidMinimal(schema, options), full: sampleValidFull(schema, options), invalid: sampleBoundaryCases(schema, options),
});
