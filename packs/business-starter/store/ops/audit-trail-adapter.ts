// Native Bedrock Store Block: `audit-trail` — tamper-evident, hash-chained, append-only audit log (twin -> live).
// Zero external dependencies; reuses `packages/contract` JSON/SHA-256/secret-pattern primitives.
import { findSecrets, isRecord, parseJson, sha256 } from '../../../../packages/contract/contract.api.ts';

export type AdapterMode = 'twin' | 'live';
export type AuditCapability = 'audit.read' | 'audit.export';
export type AuditErrorCode =
  | 'DENIED'
  | 'BAD_INPUT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'CHAIN_BROKEN'
  | 'INTEGRITY'
  | 'TIMEOUT'
  | 'UPSTREAM'
  | 'MISCONFIGURED';

export const GENESIS_HASH = '0'.repeat(64);
export const REDACTED_VALUE = '[REDACTED]';
export const AUDIT_CAPABILITIES = ['audit.read', 'audit.export'] as const;
export const AUDIT_EMITTED_TOPICS = ['audit.chain.sealed'] as const;
export const AUDIT_CONSUMED_TOPICS = [
  'rbac.grant.changed',
  'approval.request.approved',
  'deploy.release.applied',
  'ledger.entry.posted',
] as const;

export const AUDIT_LIMITS = {
  keyMaxChars: 128,
  fieldMaxChars: 256,
  defaultQueryLimit: 100,
  maxQueryLimit: 500,
  defaultTimeoutMs: 5_000,
} as const;

export class AuditTrailError extends Error {
  readonly code: AuditErrorCode;
  constructor(code: AuditErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'AuditTrailError';
    this.code = code;
  }
}

export interface ActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface AuditRecord {
  readonly sequence: number;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly occurredAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly redactedFields: readonly string[];
  readonly prevHash: string;
  readonly entryHash: string;
}

export type AuditRecordBody = Omit<AuditRecord, 'entryHash'>;

export interface AppendAuditEventInput {
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly occurredAt?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface DomainEventEnvelope {
  readonly topic: string;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly actorId?: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly occurredAt?: string;
}

export interface AuditQuery {
  readonly actorId?: string;
  readonly action?: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly since?: string;
  readonly until?: string;
  readonly afterSequence?: number;
  readonly limit?: number;
}

export interface ChainVerificationResult {
  readonly ok: boolean;
  readonly checked: number;
  readonly brokenAtSequence?: number;
  readonly reason?: string;
}

export interface AuditNdjsonExport {
  readonly schema: 'siso.audit-export/1';
  readonly count: number;
  readonly digest: string;
  readonly genesisHash: string;
  readonly firstSequence: number | null;
  readonly lastSequence: number | null;
  readonly headHash: string;
  readonly ndjson: string;
}

export interface AuditOutboxEvent {
  readonly topic: (typeof AUDIT_EMITTED_TOPICS)[number];
  readonly idempotencyKey: string;
  readonly payload: Readonly<{
    sequence: number;
    auditRecordId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    prevHash: string;
    entryHash: string;
    redactedCount: number;
  }>;
}

export interface AuditTrailConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly requestTimeoutMs?: number;
  readonly seedRecords?: readonly AuditRecord[];
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: AuditOutboxEvent) => void;
}

export interface AuditTrailPort {
  appendEvent(input: AppendAuditEventInput): Promise<AuditRecord>;
  queryEvents(actor: ActorContext, query?: AuditQuery): Promise<readonly AuditRecord[]>;
  verifyChain(actor: ActorContext): Promise<ChainVerificationResult>;
  exportNdjson(actor: ActorContext, query?: Omit<AuditQuery, 'limit'>): Promise<AuditNdjsonExport>;
}

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const KEY_SEP_RE = /[-_\s]/g;
const SENSITIVE_KEY_RE = new RegExp([
  '^(?:authorization|proxyauthorization|cookie|setcookie|password|passwd|pwd|passphrase',
  '|secret|token|apikey|accesskey|privatekey|signingkey|encryptionkey|ssn|socialsecurity(?:number)?',
  '|cardnumber|cardno|creditcard|debitcard|cvv|cvc|ccv|pin|pan|iban|routingnumber|accountnumber',
  '|bankaccount|taxid|tin|ein|nationalid|passport(?:number)?|dob|dateofbirth)$',
  '|(?:password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|signingkey|encryptionkey|authorization)$',
].join(''));
const DEFAULT_TWIN_EPOCH_MS = Date.UTC(2026, 11, 10, 8, 0, 0);

function requireCap(actor: ActorContext, cap: AuditCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new AuditTrailError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function assertNonEmptyText(name: string, value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new AuditTrailError('BAD_INPUT', `${name} must be non-empty.`);
  if (trimmed.length > maxChars) throw new AuditTrailError('BAD_INPUT', `${name} exceeds ${maxChars} chars.`);
  return trimmed;
}

function assertIsoUtc(name: string, value: string): string {
  if (!ISO_UTC_RE.test(value) || Number.isNaN(Date.parse(value))) {
    throw new AuditTrailError('BAD_INPUT', `${name} must be a valid ISO-8601 UTC timestamp.`);
  }
  return value;
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll(KEY_SEP_RE, '');
  return SENSITIVE_KEY_RE.test(normalized);
}

function normalizeJsonValue(value: unknown, seen: Set<unknown>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new AuditTrailError('BAD_INPUT', 'non-finite number is not allowed in audit data.');
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new AuditTrailError('BAD_INPUT', 'circular reference is not allowed in audit data.');
    seen.add(value);
    const out = value.map((item) => (item === undefined ? null : normalizeJsonValue(item, seen)));
    seen.delete(value);
    return out;
  }
  if (isRecord(value)) {
    if (seen.has(value)) throw new AuditTrailError('BAD_INPUT', 'circular reference is not allowed in audit data.');
    seen.add(value);
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(value).toSorted()) {
      const prop = value[key];
      if (prop !== undefined) entries.push([key, normalizeJsonValue(prop, seen)]);
    }
    seen.delete(value);
    return Object.fromEntries(entries);
  }
  throw new AuditTrailError('BAD_INPUT', `unsupported audit value type "${typeof value}".`);
}

/** Deterministic sorted-key JSON serialization; rejects non-finite numbers, cycles, and non-JSON types. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeJsonValue(value, new Set<unknown>()));
}

function redactValue(value: unknown, path: string, redacted: Set<string>, seen: Set<unknown>): unknown {
  if (typeof value === 'string') {
    if (findSecrets(value).length > 0) {
      redacted.add(path || '<root>');
      return REDACTED_VALUE;
    }
    return value;
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new AuditTrailError('BAD_INPUT', `non-finite number at "${path}".`);
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new AuditTrailError('BAD_INPUT', `circular reference at "${path}".`);
    seen.add(value);
    const out = value.map((item, idx) => (item === undefined ? null : redactValue(item, `${path}[${idx}]`, redacted, seen)));
    seen.delete(value);
    return out;
  }
  if (isRecord(value)) {
    if (seen.has(value)) throw new AuditTrailError('BAD_INPUT', `circular reference at "${path}".`);
    seen.add(value);
    const entries: Array<[string, unknown]> = [];
    for (const key of Object.keys(value).toSorted()) {
      const prop = value[key];
      if (prop === undefined) continue;
      const childPath = path ? `${path}.${key}` : key;
      if (isSensitiveKey(key)) {
        redacted.add(childPath);
        entries.push([key, REDACTED_VALUE]);
      } else {
        entries.push([key, redactValue(prop, childPath, redacted, seen)]);
      }
    }
    seen.delete(value);
    return Object.fromEntries(entries);
  }
  throw new AuditTrailError('BAD_INPUT', `unsupported audit value type "${typeof value}" at "${path}".`);
}

/** Recursively redacts sensitive keys and credential-shaped strings before hashing, storing, or transmitting. */
export function redactPayload(payload: Readonly<Record<string, unknown>>): {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly redactedFields: readonly string[];
} {
  const redacted = new Set<string>();
  const cleaned = redactValue(payload, '', redacted, new Set<unknown>());
  if (!isRecord(cleaned)) throw new AuditTrailError('BAD_INPUT', 'audit payload must be a JSON object.');
  return { payload: cleaned, redactedFields: [...redacted].toSorted() };
}

/** Computes the SHA-256 chain hash over canonical sorted JSON of an audit record body. */
export function computeEntryHash(body: AuditRecordBody): string {
  return sha256(canonicalJson({
    sequence: body.sequence,
    id: body.id,
    idempotencyKey: body.idempotencyKey,
    actorId: body.actorId,
    action: body.action,
    resourceType: body.resourceType,
    resourceId: body.resourceId,
    occurredAt: body.occurredAt,
    payload: body.payload,
    redactedFields: body.redactedFields,
    prevHash: body.prevHash,
  }));
}

function cloneRecord(record: AuditRecord): AuditRecord {
  const payload = normalizeJsonValue(record.payload, new Set<unknown>());
  if (!isRecord(payload)) throw new AuditTrailError('INTEGRITY', 'stored audit payload is not an object.');
  return { ...record, payload, redactedFields: [...record.redactedFields] };
}

function toAuditOutboxEvent(record: AuditRecord): AuditOutboxEvent {
  return {
    topic: 'audit.chain.sealed',
    idempotencyKey: record.idempotencyKey,
    payload: {
      sequence: record.sequence,
      auditRecordId: record.id,
      action: record.action,
      resourceType: record.resourceType,
      resourceId: record.resourceId,
      prevHash: record.prevHash,
      entryHash: record.entryHash,
      redactedCount: record.redactedFields.length,
    },
  };
}

/** Verifies monotonic sequence, genesis anchor, previous-hash linkage, and recomputed SHA-256 entry hashes. */
export function verifyAuditChain(records: readonly AuditRecord[]): ChainVerificationResult {
  let expectedSeq = 1;
  let expectedPrevHash = GENESIS_HASH;
  let checked = 0;

  for (const record of records) {
    checked += 1;
    if (record.sequence !== expectedSeq) {
      return {
        ok: false,
        checked,
        brokenAtSequence: record.sequence,
        reason: `expected sequence ${expectedSeq}, found ${record.sequence}`,
      };
    }
    if (record.prevHash !== expectedPrevHash) {
      return {
        ok: false,
        checked,
        brokenAtSequence: record.sequence,
        reason: `prevHash mismatch at sequence ${record.sequence}`,
      };
    }
    if (!SHA256_HEX_RE.test(record.entryHash)) {
      return {
        ok: false,
        checked,
        brokenAtSequence: record.sequence,
        reason: `entryHash is not a 64-char lowercase hex SHA-256 digest at sequence ${record.sequence}`,
      };
    }
    let expectedHash: string;
    try {
      expectedHash = computeEntryHash(record);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'hash computation failed';
      return { ok: false, checked, brokenAtSequence: record.sequence, reason: msg };
    }
    if (record.entryHash !== expectedHash) {
      return {
        ok: false,
        checked,
        brokenAtSequence: record.sequence,
        reason: `entryHash mismatch at sequence ${record.sequence}`,
      };
    }
    expectedSeq += 1;
    expectedPrevHash = record.entryHash;
  }
  return { ok: true, checked };
}

function validateQuery(query?: AuditQuery): {
  readonly actorId?: string;
  readonly action?: string;
  readonly resourceType?: string;
  readonly resourceId?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly since?: string;
  readonly until?: string;
  readonly afterSequence?: number;
  readonly limit: number;
} {
  const limit = query?.limit ?? AUDIT_LIMITS.defaultQueryLimit;
  if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_LIMITS.maxQueryLimit) {
    throw new AuditTrailError('BAD_INPUT', `limit must be an integer between 1 and ${AUDIT_LIMITS.maxQueryLimit}.`);
  }
  const since = query?.since !== undefined ? assertIsoUtc('since', query.since) : undefined;
  const until = query?.until !== undefined ? assertIsoUtc('until', query.until) : undefined;
  const sinceMs = since !== undefined ? Date.parse(since) : undefined;
  const untilMs = until !== undefined ? Date.parse(until) : undefined;
  if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
    throw new AuditTrailError('BAD_INPUT', 'since must not be after until.');
  }
  const afterSequence = query?.afterSequence;
  if (afterSequence !== undefined && (!Number.isInteger(afterSequence) || afterSequence < 0)) {
    throw new AuditTrailError('BAD_INPUT', 'afterSequence must be a non-negative integer.');
  }
  return {
    ...(query?.actorId !== undefined ? { actorId: assertNonEmptyText('actorId', query.actorId, AUDIT_LIMITS.fieldMaxChars) } : {}),
    ...(query?.action !== undefined ? { action: assertNonEmptyText('action', query.action, AUDIT_LIMITS.fieldMaxChars) } : {}),
    ...(query?.resourceType !== undefined
      ? { resourceType: assertNonEmptyText('resourceType', query.resourceType, AUDIT_LIMITS.fieldMaxChars) }
      : {}),
    ...(query?.resourceId !== undefined
      ? { resourceId: assertNonEmptyText('resourceId', query.resourceId, AUDIT_LIMITS.fieldMaxChars) }
      : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(afterSequence !== undefined ? { afterSequence } : {}),
    limit,
  };
}

function buildExport(records: readonly AuditRecord[]): AuditNdjsonExport {
  const ordered = records.toSorted((a, b) => a.sequence - b.sequence);
  const body = ordered.map((record) => `${canonicalJson(record)}\n`).join('');
  const digest = sha256(body);
  const firstSequence = ordered[0]?.sequence ?? null;
  const last = ordered.at(-1);
  const lastSequence = last?.sequence ?? null;
  const headHash = last?.entryHash ?? GENESIS_HASH;
  const header = canonicalJson({
    schema: 'siso.audit-export/1',
    count: ordered.length,
    digest,
    genesisHash: GENESIS_HASH,
    firstSequence,
    lastSequence,
    headHash,
  });
  return {
    schema: 'siso.audit-export/1',
    count: ordered.length,
    digest,
    genesisHash: GENESIS_HASH,
    firstSequence,
    lastSequence,
    headHash,
    ndjson: `${header}\n${body}`,
  };
}

function sanitizeInput(input: AppendAuditEventInput): {
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly occurredAt?: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly redactedFields: readonly string[];
  readonly fingerprint: string;
} {
  const idempotencyKey = assertNonEmptyText('idempotencyKey', input.idempotencyKey, AUDIT_LIMITS.keyMaxChars);
  const actorId = assertNonEmptyText('actorId', input.actorId, AUDIT_LIMITS.fieldMaxChars);
  const action = assertNonEmptyText('action', input.action, AUDIT_LIMITS.fieldMaxChars);
  const resourceType = assertNonEmptyText('resourceType', input.resourceType, AUDIT_LIMITS.fieldMaxChars);
  const resourceId = assertNonEmptyText('resourceId', input.resourceId, AUDIT_LIMITS.fieldMaxChars);
  const occurredAt = input.occurredAt !== undefined ? assertIsoUtc('occurredAt', input.occurredAt) : undefined;
  const rawPayload = input.payload ?? {};
  if (!isRecord(rawPayload)) throw new AuditTrailError('BAD_INPUT', 'payload must be a plain JSON object.');
  const { payload, redactedFields } = redactPayload(rawPayload);
  const fingerprint = sha256(canonicalJson({
    actorId,
    action,
    resourceType,
    resourceId,
    payload,
    redactedFields,
    ...(occurredAt !== undefined ? { occurredAt } : {}),
  }));
  return {
    idempotencyKey,
    actorId,
    action,
    resourceType,
    resourceId,
    ...(occurredAt !== undefined ? { occurredAt } : {}),
    payload,
    redactedFields,
    fingerprint,
  };
}

/** Deterministic offline twin for `audit-trail` (100% synthetic, zero network calls). */
export function createAuditTrailTwin(
  options: Pick<AuditTrailConfig, 'seedRecords' | 'now' | 'onOutboxEvent'> = {},
): AuditTrailPort {
  const records: AuditRecord[] = (options.seedRecords ?? []).map(cloneRecord);
  const seen = new Map<string, { readonly record: AuditRecord; readonly fingerprint: string }>();

  for (const record of records) {
    const fingerprint = sha256(canonicalJson({
      actorId: record.actorId,
      action: record.action,
      resourceType: record.resourceType,
      resourceId: record.resourceId,
      payload: record.payload,
      redactedFields: record.redactedFields,
      occurredAt: record.occurredAt,
    }));
    seen.set(record.idempotencyKey, { record, fingerprint });
  }

  return {
    async appendEvent(input) {
      const clean = sanitizeInput(input);
      const existing = seen.get(clean.idempotencyKey);
      if (existing) {
        const compareFingerprint = clean.occurredAt === undefined
          ? sha256(canonicalJson({
            actorId: existing.record.actorId,
            action: existing.record.action,
            resourceType: existing.record.resourceType,
            resourceId: existing.record.resourceId,
            payload: existing.record.payload,
            redactedFields: existing.record.redactedFields,
          }))
          : existing.fingerprint;
        if (compareFingerprint !== clean.fingerprint) {
          throw new AuditTrailError('IDEMPOTENCY_CONFLICT', `key "${clean.idempotencyKey}" already used with different payload.`);
        }
        return cloneRecord(existing.record);
      }

      const integrity = verifyAuditChain(records);
      if (!integrity.ok) {
        throw new AuditTrailError('CHAIN_BROKEN', integrity.reason ?? 'cannot append to a corrupted audit chain.');
      }

      const sequence = records.length + 1;
      const prevHash = records.at(-1)?.entryHash ?? GENESIS_HASH;
      const occurredAt = clean.occurredAt
        ?? (options.now ? assertIsoUtc('now', options.now()) : new Date(DEFAULT_TWIN_EPOCH_MS + sequence * 1_000).toISOString());
      const body: AuditRecordBody = {
        sequence,
        id: `aud-${String(sequence).padStart(6, '0')}`,
        idempotencyKey: clean.idempotencyKey,
        actorId: clean.actorId,
        action: clean.action,
        resourceType: clean.resourceType,
        resourceId: clean.resourceId,
        occurredAt,
        payload: clean.payload,
        redactedFields: clean.redactedFields,
        prevHash,
      };
      const record: AuditRecord = { ...body, entryHash: computeEntryHash(body) };
      records.push(record);
      const storedFingerprint = sha256(canonicalJson({
        actorId: record.actorId,
        action: record.action,
        resourceType: record.resourceType,
        resourceId: record.resourceId,
        payload: record.payload,
        redactedFields: record.redactedFields,
        occurredAt: record.occurredAt,
      }));
      seen.set(record.idempotencyKey, { record, fingerprint: storedFingerprint });
      options.onOutboxEvent?.(toAuditOutboxEvent(record));
      return cloneRecord(record);
    },

    async queryEvents(actor, query) {
      requireCap(actor, 'audit.read');
      const filter = validateQuery(query);
      const out: AuditRecord[] = [];
      for (const record of records) {
        if (filter.afterSequence !== undefined && record.sequence <= filter.afterSequence) continue;
        if (filter.actorId !== undefined && record.actorId !== filter.actorId) continue;
        if (filter.action !== undefined && record.action !== filter.action) continue;
        if (filter.resourceType !== undefined && record.resourceType !== filter.resourceType) continue;
        if (filter.resourceId !== undefined && record.resourceId !== filter.resourceId) continue;
        const ts = Date.parse(record.occurredAt);
        if (filter.sinceMs !== undefined && ts < filter.sinceMs) continue;
        if (filter.untilMs !== undefined && ts > filter.untilMs) continue;
        out.push(cloneRecord(record));
        if (out.length >= filter.limit) break;
      }
      return out;
    },

    async verifyChain(actor) {
      requireCap(actor, 'audit.read');
      return verifyAuditChain(records);
    },

    async exportNdjson(actor, query) {
      requireCap(actor, 'audit.export');
      const filter = validateQuery(query);
      const matched: AuditRecord[] = [];
      for (const record of records) {
        if (filter.afterSequence !== undefined && record.sequence <= filter.afterSequence) continue;
        if (filter.actorId !== undefined && record.actorId !== filter.actorId) continue;
        if (filter.action !== undefined && record.action !== filter.action) continue;
        if (filter.resourceType !== undefined && record.resourceType !== filter.resourceType) continue;
        if (filter.resourceId !== undefined && record.resourceId !== filter.resourceId) continue;
        const ts = Date.parse(record.occurredAt);
        if (filter.sinceMs !== undefined && ts < filter.sinceMs) continue;
        if (filter.untilMs !== undefined && ts > filter.untilMs) continue;
        matched.push(cloneRecord(record));
      }
      return buildExport(matched);
    },
  };
}

function readStrField(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0 ? val : undefined;
}

/** Converts an arbitrary domain event (including `AUDIT_CONSUMED_TOPICS`) into an appendable audit event. */
export function ingestDomainEvent(port: AuditTrailPort, event: DomainEventEnvelope): Promise<AuditRecord> {
  const action = assertNonEmptyText('topic', event.topic, AUDIT_LIMITS.fieldMaxChars);
  const actorId = event.actorId ?? readStrField(event.payload, 'actorId') ?? readStrField(event.payload, 'seatId') ?? 'system';
  const resourceType = event.resourceType ?? action.split('.')[0] ?? 'event';
  const resourceId = event.resourceId
    ?? readStrField(event.payload, 'resourceId')
    ?? readStrField(event.payload, 'id')
    ?? readStrField(event.payload, 'grantId')
    ?? readStrField(event.payload, 'requestId')
    ?? readStrField(event.payload, 'releaseId')
    ?? readStrField(event.payload, 'entryId')
    ?? event.idempotencyKey;
  return port.appendEvent({
    idempotencyKey: event.idempotencyKey,
    actorId,
    action,
    resourceType,
    resourceId,
    ...(event.occurredAt !== undefined ? { occurredAt: event.occurredAt } : {}),
    payload: event.payload,
  });
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseAuditRecord(raw: unknown): AuditRecord {
  if (!isRecord(raw)) throw new AuditTrailError('UPSTREAM', 'audit record must be an object.');
  const { sequence, id, idempotencyKey, actorId, action, resourceType, resourceId, occurredAt, payload, redactedFields, prevHash, entryHash } = raw;
  if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 1) {
    throw new AuditTrailError('UPSTREAM', 'audit record sequence must be a positive integer.');
  }
  if (
    typeof id !== 'string' || typeof idempotencyKey !== 'string' || typeof actorId !== 'string'
    || typeof action !== 'string' || typeof resourceType !== 'string' || typeof resourceId !== 'string'
    || typeof occurredAt !== 'string' || !isRecord(payload) || !isStringArray(redactedFields)
    || typeof prevHash !== 'string' || typeof entryHash !== 'string'
  ) {
    throw new AuditTrailError('UPSTREAM', 'audit record is missing required fields.');
  }
  return { sequence, id, idempotencyKey, actorId, action, resourceType, resourceId, occurredAt, payload, redactedFields, prevHash, entryHash };
}

function parseVerification(raw: unknown): ChainVerificationResult {
  if (!isRecord(raw) || typeof raw['ok'] !== 'boolean' || typeof raw['checked'] !== 'number' || !Number.isInteger(raw['checked'])) {
    throw new AuditTrailError('UPSTREAM', 'verifyChain response must contain boolean ok and integer checked.');
  }
  const brokenAtSequence = raw['brokenAtSequence'];
  const reason = raw['reason'];
  if (brokenAtSequence !== undefined && (typeof brokenAtSequence !== 'number' || !Number.isInteger(brokenAtSequence))) {
    throw new AuditTrailError('UPSTREAM', 'brokenAtSequence must be an integer.');
  }
  if (reason !== undefined && typeof reason !== 'string') {
    throw new AuditTrailError('UPSTREAM', 'reason must be a string.');
  }
  return {
    ok: raw['ok'],
    checked: raw['checked'],
    ...(brokenAtSequence !== undefined ? { brokenAtSequence } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

function parseNdjsonExport(rawText: string): AuditNdjsonExport {
  const firstNl = rawText.indexOf('\n');
  if (firstNl < 0) throw new AuditTrailError('INTEGRITY', 'NDJSON export is missing header line.');
  const headerRaw = parseJson(rawText.slice(0, firstNl));
  const body = rawText.slice(firstNl + 1);
  if (!isRecord(headerRaw) || headerRaw['schema'] !== 'siso.audit-export/1') {
    throw new AuditTrailError('INTEGRITY', 'NDJSON export header schema mismatch.');
  }
  const { count, digest, genesisHash, firstSequence, lastSequence, headHash } = headerRaw;
  if (
    typeof count !== 'number' || !Number.isInteger(count) || count < 0
    || typeof digest !== 'string' || !SHA256_HEX_RE.test(digest)
    || typeof genesisHash !== 'string' || typeof headHash !== 'string'
    || (firstSequence !== null && (typeof firstSequence !== 'number' || !Number.isInteger(firstSequence)))
    || (lastSequence !== null && (typeof lastSequence !== 'number' || !Number.isInteger(lastSequence)))
  ) {
    throw new AuditTrailError('INTEGRITY', 'NDJSON export header fields are invalid.');
  }
  const actualDigest = sha256(body);
  if (actualDigest !== digest) {
    throw new AuditTrailError('INTEGRITY', `NDJSON export digest mismatch (expected ${digest}, got ${actualDigest}).`);
  }
  return { schema: 'siso.audit-export/1', count, digest, genesisHash, firstSequence, lastSequence, headHash, ndjson: rawText };
}

function buildQueryParams(query?: AuditQuery): string {
  const params = new URLSearchParams();
  if (!query) return '';
  if (query.actorId !== undefined) params.set('actorId', query.actorId);
  if (query.action !== undefined) params.set('action', query.action);
  if (query.resourceType !== undefined) params.set('resourceType', query.resourceType);
  if (query.resourceId !== undefined) params.set('resourceId', query.resourceId);
  if (query.since !== undefined) params.set('since', query.since);
  if (query.until !== undefined) params.set('until', query.until);
  if (query.afterSequence !== undefined) params.set('afterSequence', String(query.afterSequence));
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function validateLiveBaseUrl(rawBase: string | undefined): string {
  const trimmed = rawBase?.replace(/\/+$/, '');
  if (!trimmed) throw new AuditTrailError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AuditTrailError('MISCONFIGURED', `invalid liveBaseUrl "${trimmed}".`);
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new AuditTrailError('MISCONFIGURED', 'liveBaseUrl must use https:// (or http:// on loopback only).');
  }
  return trimmed;
}

function rethrowFetchError(err: unknown, op: string): never {
  if (err instanceof AuditTrailError) throw err;
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    throw new AuditTrailError('TIMEOUT', `request timed out during ${op}.`);
  }
  throw new AuditTrailError('UPSTREAM', err instanceof Error ? `${op}: ${err.message}` : `${op}: request failed.`);
}

/** Unified adapter factory: switches seamlessly between offline deterministic twin and live append-only HTTP endpoint. */
export function createAuditTrailAdapter(cfg: AuditTrailConfig): AuditTrailPort {
  if (cfg.mode === 'twin') {
    return createAuditTrailTwin({
      ...(cfg.seedRecords !== undefined ? { seedRecords: cfg.seedRecords } : {}),
      ...(cfg.now !== undefined ? { now: cfg.now } : {}),
      ...(cfg.onOutboxEvent !== undefined ? { onOutboxEvent: cfg.onOutboxEvent } : {}),
    });
  }

  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = cfg.requestTimeoutMs ?? AUDIT_LIMITS.defaultTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new AuditTrailError('MISCONFIGURED', 'requestTimeoutMs must be a positive integer.');
  }
  const token = cfg.apiTokenEnv ? (process.env[cfg.apiTokenEnv] ?? '') : '';
  const headers = (extra?: Record<string, string>): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  });

  return {
    async appendEvent(input) {
      const clean = sanitizeInput(input);
      let res: Response;
      try {
        res = await fetch(`${base}/api/v1/audit/events`, {
          method: 'POST',
          headers: headers({ 'idempotency-key': clean.idempotencyKey }),
          body: canonicalJson({
            idempotencyKey: clean.idempotencyKey,
            actorId: clean.actorId,
            action: clean.action,
            resourceType: clean.resourceType,
            resourceId: clean.resourceId,
            ...(clean.occurredAt !== undefined ? { occurredAt: clean.occurredAt } : {}),
            payload: clean.payload,
            redactedFields: clean.redactedFields,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        rethrowFetchError(err, 'appendEvent');
      }
      if (!res.ok) {
        await res.body?.cancel();
        if (res.status === 409) throw new AuditTrailError('IDEMPOTENCY_CONFLICT', 'upstream reported idempotency conflict.');
        throw new AuditTrailError('UPSTREAM', `HTTP ${res.status} appending audit event.`);
      }
      const record = parseAuditRecord(parseJson(await res.text()));
      if (res.status === 201) cfg.onOutboxEvent?.(toAuditOutboxEvent(record));
      return record;
    },

    async queryEvents(actor, query) {
      requireCap(actor, 'audit.read');
      const filter = validateQuery(query);
      const qs = buildQueryParams({
        ...(filter.actorId !== undefined ? { actorId: filter.actorId } : {}),
        ...(filter.action !== undefined ? { action: filter.action } : {}),
        ...(filter.resourceType !== undefined ? { resourceType: filter.resourceType } : {}),
        ...(filter.resourceId !== undefined ? { resourceId: filter.resourceId } : {}),
        ...(filter.since !== undefined ? { since: filter.since } : {}),
        ...(filter.until !== undefined ? { until: filter.until } : {}),
        ...(filter.afterSequence !== undefined ? { afterSequence: filter.afterSequence } : {}),
        limit: filter.limit,
      });
      let res: Response;
      try {
        res = await fetch(`${base}/api/v1/audit/events${qs}`, {
          headers: headers(),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        rethrowFetchError(err, 'queryEvents');
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new AuditTrailError('UPSTREAM', `HTTP ${res.status} querying audit events.`);
      }
      const data = parseJson(await res.text());
      if (!isRecord(data) || !Array.isArray(data['events'])) {
        throw new AuditTrailError('UPSTREAM', 'queryEvents response must contain an events array.');
      }
      return data['events'].map(parseAuditRecord);
    },

    async verifyChain(actor) {
      requireCap(actor, 'audit.read');
      let res: Response;
      try {
        res = await fetch(`${base}/api/v1/audit/verify`, {
          headers: headers(),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        rethrowFetchError(err, 'verifyChain');
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new AuditTrailError('UPSTREAM', `HTTP ${res.status} verifying audit chain.`);
      }
      return parseVerification(parseJson(await res.text()));
    },

    async exportNdjson(actor, query) {
      requireCap(actor, 'audit.export');
      const filter = validateQuery(query);
      const qs = buildQueryParams({
        ...(filter.actorId !== undefined ? { actorId: filter.actorId } : {}),
        ...(filter.action !== undefined ? { action: filter.action } : {}),
        ...(filter.resourceType !== undefined ? { resourceType: filter.resourceType } : {}),
        ...(filter.resourceId !== undefined ? { resourceId: filter.resourceId } : {}),
        ...(filter.since !== undefined ? { since: filter.since } : {}),
        ...(filter.until !== undefined ? { until: filter.until } : {}),
        ...(filter.afterSequence !== undefined ? { afterSequence: filter.afterSequence } : {}),
      });
      let res: Response;
      try {
        res = await fetch(`${base}/api/v1/audit/export${qs}`, {
          headers: headers({ accept: 'application/x-ndjson' }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        rethrowFetchError(err, 'exportNdjson');
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new AuditTrailError('UPSTREAM', `HTTP ${res.status} exporting audit NDJSON.`);
      }
      return parseNdjsonExport(await res.text());
    },
  };
}
