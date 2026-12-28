// System-worded action proposal cards and strict operator-snapshot validation.
// Pure core (ADR-012 `parts/`): no wall clock, no randomness, no I/O, no external dependencies.
// Model tools ONLY supply an actionKind and typed params; card titles and summaries are ALWAYS rendered by system
// templates from validated, defanged snapshot values — never from model-authored title text.
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';
import { clean, cut } from './words.core.ts';

export const DEFAULT_TITLE_MAX = 80;
export const DEFAULT_SUMMARY_MAX = 240;
export const DEFAULT_SNAPSHOT_STRING_MAX = 160;
export const DEFAULT_TOOL_JSON_MAX_BYTES = 16 * 1024;
export const DEFAULT_TOOL_JSON_MAX_DEPTH = 8;

const BANNED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_MODEL_FIELDS = new Set(['title', 'summary', 'state', 'status', 'approved', 'confirmed', 'role', 'actorId', 'undoable']);
const BIDI_AND_INVISIBLE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;
const MARKDOWN_LINK = /!?\[([^\]]*)\]\([^)]*\)/g;
const ACTION_KIND_RX = /^[a-z][a-z0-9_.:-]{1,63}$/;

export type SnapshotScalar = string | number | boolean;
export type ValidatedSnapshot = Readonly<Record<string, SnapshotScalar>>;

export type SnapshotFieldSpec =
  | { readonly kind: 'string'; readonly maxLen?: number; readonly allowEmpty?: boolean; readonly required?: boolean }
  | { readonly kind: 'integer'; readonly min?: number; readonly max?: number; readonly required?: boolean }
  | { readonly kind: 'boolean'; readonly required?: boolean }
  | { readonly kind: 'enum'; readonly values: readonly string[]; readonly required?: boolean };

export type SnapshotSchema = Readonly<Record<string, SnapshotFieldSpec>>;

export interface ActionCardSpec {
  readonly actionKind: string;
  readonly snapshotSchema: SnapshotSchema;
  /** System-authored title renderer. Receives ONLY the validated, defanged operator snapshot. */
  readonly renderTitle: (snapshot: ValidatedSnapshot) => string;
  /** System-authored summary renderer. Receives ONLY the validated, defanged operator snapshot. */
  readonly renderSummary: (snapshot: ValidatedSnapshot) => string;
  /** Whether a completed action of this kind may be undone inside `undoWindowMs`. */
  readonly undoable: boolean;
  /** Default confirm window in milliseconds. */
  readonly confirmWindowMs: number;
  /** Default undo window in milliseconds (ignored if `undoable` is false). */
  readonly undoWindowMs: number;
}

export type ActionCatalog = Readonly<Record<string, ActionCardSpec>>;

export interface ParsedToolProposal {
  readonly actionKind: string;
  readonly snapshot: ValidatedSnapshot;
}

export interface ActionCard {
  readonly actionKind: string;
  readonly title: string;
  readonly summary: string;
  readonly snapshot: ValidatedSnapshot;
  readonly undoable: boolean;
}

/**
 * Defang untrusted or interpolated display text for operator card titles/summaries:
 * strips bidi overrides, zero-width/control characters, markdown links/images, HTML/tag/fence brackets, and backticks;
 * collapses to one line and caps length safely without cutting surrogate pairs.
 */
export function defangTitle(raw: string, maxLen: number = DEFAULT_TITLE_MAX): string {
  if (!Number.isSafeInteger(maxLen) || maxLen <= 0) return '';
  const stripped = raw
    .replace(BIDI_AND_INVISIBLE, '')
    .replace(MARKDOWN_LINK, (_full, label: string) => label);
  const cleaned = clean(stripped)
    .replace(/\n/g, ' ')
    .replace(/[⟦[]/g, '(')
    .replace(/[⟧\]]/g, ')')
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cut(cleaned, maxLen).trim();
}

function containsNulDeep(value: unknown, depth: number): boolean {
  if (depth > DEFAULT_TOOL_JSON_MAX_DEPTH) return true;
  if (typeof value === 'string') return value.includes('\0');
  if (Array.isArray(value)) return value.some((item) => containsNulDeep(item, depth + 1));
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes('\0') || containsNulDeep(v, depth + 1)) return true;
    }
  }
  return false;
}

/** Validate an untrusted parameter bag against a strict operator-snapshot schema. Never throws. */
export function validateOperatorSnapshot(raw: unknown, schema: SnapshotSchema): Parsed<ValidatedSnapshot> {
  if (!isRecord(raw)) return err('snapshot: expected plain object');
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (BANNED_KEYS.has(key)) return err(`snapshot: banned key "${key}"`);
    if (!Object.hasOwn(schema, key)) return err(`snapshot: unknown field "${defangTitle(key, 32)}"`);
  }

  const out: Record<string, SnapshotScalar> = {};
  for (const [fieldName, spec] of Object.entries(schema)) {
    const required = spec.required ?? true;
    if (!Object.hasOwn(raw, fieldName) || raw[fieldName] === undefined) {
      if (required) return err(`snapshot: missing required field "${fieldName}"`);
      continue;
    }
    const val = raw[fieldName];
    switch (spec.kind) {
      case 'string': {
        if (typeof val !== 'string') return err(`snapshot: field "${fieldName}" must be a string`);
        if (val.includes('\0')) return err(`snapshot: field "${fieldName}" contains NUL byte`);
        const maxLen = spec.maxLen ?? DEFAULT_SNAPSHOT_STRING_MAX;
        if (val.length > maxLen) return err(`snapshot: field "${fieldName}" exceeds max length ${maxLen}`);
        const safe = defangTitle(val, maxLen);
        if (safe === '' && !(spec.allowEmpty ?? false)) return err(`snapshot: field "${fieldName}" is empty after defanging`);
        out[fieldName] = safe;
        break;
      }
      case 'integer': {
        if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
          return err(`snapshot: field "${fieldName}" must be a safe integer`);
        }
        if (spec.min !== undefined && val < spec.min) return err(`snapshot: field "${fieldName}" below min ${spec.min}`);
        if (spec.max !== undefined && val > spec.max) return err(`snapshot: field "${fieldName}" above max ${spec.max}`);
        out[fieldName] = val;
        break;
      }
      case 'boolean': {
        if (typeof val !== 'boolean') return err(`snapshot: field "${fieldName}" must be a boolean`);
        out[fieldName] = val;
        break;
      }
      case 'enum': {
        if (typeof val !== 'string' || !spec.values.includes(val)) {
          return err(`snapshot: field "${fieldName}" must be one of the allowed enum values`);
        }
        out[fieldName] = val;
        break;
      }
      default: {
        const exhaustive: never = spec;
        return err(`snapshot: unsupported field spec ${String(exhaustive)}`);
      }
    }
  }
  return ok(Object.freeze(out));
}

/**
 * Parse a raw JSON string emitted by a model tool call into a validated proposal.
 * Rejects malformed JSON, duplicate keys, prototype keys, NUL bytes, unknown action kinds,
 * and model attempts to inject card titles, summaries, states, roles, or approvals.
 */
export function parseToolProposal(rawJson: unknown, catalog: ActionCatalog): Parsed<ParsedToolProposal> {
  if (typeof rawJson !== 'string') return err('proposal: tool payload must be a JSON string');
  if (rawJson.includes('\0')) return err('proposal: raw NUL byte refused');
  const parsed = parseStrictJson(rawJson, {
    maxBytes: DEFAULT_TOOL_JSON_MAX_BYTES,
    maxDepth: DEFAULT_TOOL_JSON_MAX_DEPTH,
  });
  if (!parsed.ok) return err(`proposal: malformed JSON (${parsed.error})`);
  if (containsNulDeep(parsed.value, 0)) return err('proposal: escaped NUL byte refused');
  if (!isRecord(parsed.value)) return err('proposal: root value must be a JSON object');

  const obj = parsed.value;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_MODEL_FIELDS.has(key)) {
      return err(`proposal: model may not supply field "${key}"`);
    }
    if (key !== 'actionKind' && key !== 'params') {
      return err(`proposal: unexpected field "${defangTitle(key, 32)}"`);
    }
  }

  const actionKind = obj['actionKind'];
  if (typeof actionKind !== 'string' || !ACTION_KIND_RX.test(actionKind)) {
    return err('proposal: invalid or missing actionKind');
  }
  if (!Object.hasOwn(catalog, actionKind)) {
    return err(`proposal: unknown actionKind "${defangTitle(actionKind, 48)}"`);
  }
  const spec = catalog[actionKind];
  if (spec === undefined) {
    return err(`proposal: unknown actionKind "${defangTitle(actionKind, 48)}"`);
  }

  const snapshot = validateOperatorSnapshot(obj['params'], spec.snapshotSchema);
  if (!snapshot.ok) return snapshot;
  return ok({ actionKind, snapshot: snapshot.value });
}

/**
 * Render an operator-facing confirmation card using strictly system-authored templates.
 * Any hostile characters surviving into interpolated values are defanged and bounded.
 */
export function buildActionCard(
  proposal: ParsedToolProposal,
  spec: ActionCardSpec,
  limits?: { readonly titleMax?: number; readonly summaryMax?: number },
): Parsed<ActionCard> {
  if (proposal.actionKind !== spec.actionKind) {
    return err(`card: actionKind mismatch (${proposal.actionKind} !== ${spec.actionKind})`);
  }
  const validated = validateOperatorSnapshot(proposal.snapshot, spec.snapshotSchema);
  if (!validated.ok) return validated;
  const titleMax = limits?.titleMax ?? DEFAULT_TITLE_MAX;
  const summaryMax = limits?.summaryMax ?? DEFAULT_SUMMARY_MAX;
  const title = defangTitle(spec.renderTitle(validated.value), titleMax);
  const summary = defangTitle(spec.renderSummary(validated.value), summaryMax);
  if (title === '') return err('card: system-rendered title cannot be empty');
  return ok(
    Object.freeze({
      actionKind: spec.actionKind,
      title,
      summary,
      snapshot: validated.value,
      undoable: spec.undoable,
    }),
  );
}
