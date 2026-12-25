// Software Store Block #10: `staff-sso` (goauthentik/authentik MIT unmodified service) with twin -> live switch.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRecord, parseJson } from '../../../../packages/contract/contract.api.ts';
import type { ActorContext, AdapterMode } from '../index.ts';

export const STAFF_SSO_BLOCK_ID = 'staff-sso';
export const STAFF_SSO_UPSTREAM_OSS = 'goauthentik/authentik';
export const STAFF_SSO_DEFAULT_TIMEOUT_MS = 5_000;
export const STAFF_SSO_CAPABILITIES = ['seats.read', 'seats.provision', 'seats.revoke'] as const;
export const STAFF_SSO_DEFAULT_FIXTURE_PATH = resolve(import.meta.dirname, '../../../../twins/staff-sso/fixture.json');

export type StaffSsoCapability = (typeof STAFF_SSO_CAPABILITIES)[number];
export type StaffSsoErrorCode =
  | 'DENIED' | 'NOT_FOUND' | 'BAD_INPUT' | 'CONFLICT'
  | 'IDEMPOTENCY_CONFLICT' | 'UPSTREAM' | 'MISCONFIGURED' | 'INVALID_FIXTURE';
export type SsoSeatStatus = 'active' | 'revoked';
export type SsoSessionStatus = 'active' | 'revoked';
export type VerifySessionReason = 'active' | 'not_found' | 'session_revoked' | 'session_expired' | 'seat_missing' | 'seat_revoked';

export class StaffSsoAdapterError extends Error {
  readonly code: StaffSsoErrorCode;
  readonly status: number | null;
  constructor(code: StaffSsoErrorCode, message: string, status: number | null = null) {
    super(`${code}: ${message}`);
    this.name = 'StaffSsoAdapterError';
    this.code = code;
    this.status = status;
  }
}

export interface SsoSeat {
  readonly seatId: string; readonly email: string; readonly displayName: string; readonly role: string;
  readonly groups: readonly string[]; readonly status: SsoSeatStatus; readonly upstreamUserId: string;
  readonly createdAt: string; readonly updatedAt: string; readonly revokedAt: string | null; readonly revokedReason: string | null;
}

export interface SsoSession {
  readonly sessionId: string; readonly seatId: string; readonly status: SsoSessionStatus;
  readonly issuedAt: string; readonly expiresAt: string; readonly revokedAt: string | null;
}

export interface ProvisionSeatInput {
  readonly seatId: string; readonly email: string; readonly displayName: string; readonly role: string; readonly groups?: readonly string[];
}

export interface RevokeSeatResult { readonly seat: SsoSeat; readonly revokedSessionIds: readonly string[] }

export interface VerifySessionResult {
  readonly valid: boolean; readonly reason: VerifySessionReason; readonly session: SsoSession | null; readonly seat: SsoSeat | null;
}

export interface RbacGrantChangedEvent {
  readonly topic: 'rbac.grant.changed'; readonly idempotencyKey: string; readonly seatId: string;
  readonly role: string; readonly groups: readonly string[]; readonly reason?: string;
}

export interface RbacGrantApplyResult {
  readonly action: 'updated' | 'revoked' | 'unchanged'; readonly seat: SsoSeat; readonly revokedSessionIds: readonly string[];
}

export interface StaffSsoOutboxEvent {
  readonly topic: 'auth.seat.provisioned' | 'auth.seat.revoked';
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface StaffSsoTwinFixture {
  readonly schema: 'siso.twin-fixture/1'; readonly block: 'staff-sso'; readonly syntheticOnly: true;
  readonly upstreamOss: 'goauthentik/authentik'; readonly generatedAt: string;
  readonly seats: readonly SsoSeat[]; readonly sessions: readonly SsoSession[];
}

export interface StaffSsoConfig {
  readonly mode: AdapterMode; readonly liveBaseUrl?: string; readonly apiTokenEnv?: string; readonly timeoutMs?: number;
  readonly fixture?: StaffSsoTwinFixture; readonly fixturePath?: string; readonly now?: () => number;
  readonly onOutboxEvent?: (ev: StaffSsoOutboxEvent) => void;
}

export interface StaffSsoPort {
  listSeats(actor: ActorContext): Promise<readonly SsoSeat[]>;
  getSeat(actor: ActorContext, seatId: string): Promise<SsoSeat>;
  provisionSeat(actor: ActorContext, input: ProvisionSeatInput, idempotencyKey: string): Promise<SsoSeat>;
  revokeSeat(actor: ActorContext, seatId: string, reason: string, idempotencyKey: string): Promise<RevokeSeatResult>;
  listSessions(actor: ActorContext, seatId?: string): Promise<readonly SsoSession[]>;
  verifySession(actor: ActorContext, sessionId: string): Promise<VerifySessionResult>;
  ingestRbacGrantChanged(actor: ActorContext, event: RbacGrantChangedEvent): Promise<RbacGrantApplyResult>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_RE = /^[A-Za-z0-9._:-]+$/;
const nowIso = (clock: () => number): string => new Date(clock()).toISOString();
const hashPayload = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function requireCap(actor: ActorContext, cap: StaffSsoCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new StaffSsoAdapterError('DENIED', `seat "${actor.seatId}" lacks "${cap}".`);
  }
}

function requireText(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === '') throw new StaffSsoAdapterError('BAD_INPUT', `${label} must be non-empty.`);
  return trimmed;
}

function requireId(value: string, label: string): string {
  const trimmed = requireText(value, label);
  if (!ID_RE.test(trimmed)) throw new StaffSsoAdapterError('BAD_INPUT', `${label} contains invalid characters.`);
  return trimmed;
}

function normalizeGroups(groups: readonly string[] | undefined): readonly string[] {
  if (groups === undefined) return [];
  const cleaned = groups.map((g) => requireText(g, 'group'));
  return [...new Set(cleaned)].toSorted((a, b) => a.localeCompare(b));
}

function requireEmail(email: string): string {
  const trimmed = requireText(email, 'email').toLowerCase();
  if (!EMAIL_RE.test(trimmed)) throw new StaffSsoAdapterError('BAD_INPUT', `invalid email "${email}".`);
  return trimmed;
}

function sameGroups(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function cloneSeat(seat: SsoSeat): SsoSeat {
  return { ...seat, groups: [...seat.groups] };
}

function cloneSession(session: SsoSession): SsoSession {
  return { ...session };
}

interface LedgerEntry {
  readonly fingerprint: string;
  readonly value: unknown;
}

function createLedger() {
  const seen = new Map<string, LedgerEntry>();
  return async <T>(key: string, fingerprint: string, run: () => Promise<T>): Promise<T> => {
    const prior = seen.get(key);
    if (prior !== undefined) {
      if (prior.fingerprint !== fingerprint) {
        throw new StaffSsoAdapterError('IDEMPOTENCY_CONFLICT', `key "${key}" was already used with a different payload.`);
      }
      return prior.value as T;
    }
    const value = await run();
    seen.set(key, { fingerprint, value });
    return value;
  };
}

function evaluateSession(session: SsoSession, seat: SsoSeat | null, nowMs: number): VerifySessionResult {
  if (session.status === 'revoked') return { valid: false, reason: 'session_revoked', session, seat };
  if (Date.parse(session.expiresAt) <= nowMs) return { valid: false, reason: 'session_expired', session, seat };
  if (seat === null) return { valid: false, reason: 'seat_missing', session, seat: null };
  if (seat.status === 'revoked') return { valid: false, reason: 'seat_revoked', session, seat };
  return { valid: true, reason: 'active', session, seat };
}

function reqStr(rec: Record<string, unknown>, key: string, ctx: string): string {
  const val = rec[key];
  if (typeof val !== 'string' || val.trim() === '') throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx}.${key} must be a non-empty string.`);
  return val;
}

function optNullStr(rec: Record<string, unknown>, key: string, ctx: string): string | null {
  const val = rec[key];
  if (val === null) return null;
  if (typeof val !== 'string' || val.trim() === '') throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx}.${key} must be a non-empty string or null.`);
  return val;
}

function decodeFixtureGroups(raw: unknown, ctx: string): readonly string[] {
  if (!Array.isArray(raw)) throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx}.groups must be an array.`);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx}.groups entries must be non-empty strings.`);
    out.push(item);
  }
  return [...new Set(out)].toSorted((a, b) => a.localeCompare(b));
}

const emitProvisioned = (onOutbox: StaffSsoConfig['onOutboxEvent'], idempotencyKey: string, seat: SsoSeat): void => {
  onOutbox?.({
    topic: 'auth.seat.provisioned',
    idempotencyKey,
    payload: { seatId: seat.seatId, email: seat.email, role: seat.role, groups: [...seat.groups] },
  });
};

const emitRevoked = (
  onOutbox: StaffSsoConfig['onOutboxEvent'],
  idempotencyKey: string,
  seatId: string,
  reason: string,
  revokedSessionIds: readonly string[],
): void => {
  onOutbox?.({ topic: 'auth.seat.revoked', idempotencyKey, payload: { seatId, reason, revokedSessionIds } });
};

function decodeFixtureSeat(raw: unknown, idx: number): SsoSeat {
  const ctx = `seats[${idx}]`;
  if (!isRecord(raw)) throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx} must be an object.`);
  const email = reqStr(raw, 'email', ctx).toLowerCase();
  if (!EMAIL_RE.test(email) || !email.endsWith('@example.com')) {
    throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx}.email must be a synthetic @example.com address.`);
  }
  const status = raw['status'];
  if (status !== 'active' && status !== 'revoked') throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx}.status must be "active" or "revoked".`);
  return {
    seatId: reqStr(raw, 'seatId', ctx), email, displayName: reqStr(raw, 'displayName', ctx), role: reqStr(raw, 'role', ctx),
    groups: decodeFixtureGroups(raw['groups'], ctx), status, upstreamUserId: reqStr(raw, 'upstreamUserId', ctx),
    createdAt: reqStr(raw, 'createdAt', ctx), updatedAt: reqStr(raw, 'updatedAt', ctx),
    revokedAt: optNullStr(raw, 'revokedAt', ctx), revokedReason: optNullStr(raw, 'revokedReason', ctx),
  };
}

function decodeFixtureSession(raw: unknown, idx: number, seatIds: ReadonlySet<string>): SsoSession {
  const ctx = `sessions[${idx}]`;
  if (!isRecord(raw)) throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx} must be an object.`);
  const seatId = reqStr(raw, 'seatId', ctx);
  if (!seatIds.has(seatId)) throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx}.seatId "${seatId}" does not match any fixture seat.`);
  const status = raw['status'];
  if (status !== 'active' && status !== 'revoked') throw new StaffSsoAdapterError('INVALID_FIXTURE', `${ctx}.status must be "active" or "revoked".`);
  return {
    sessionId: reqStr(raw, 'sessionId', ctx), seatId, status,
    issuedAt: reqStr(raw, 'issuedAt', ctx), expiresAt: reqStr(raw, 'expiresAt', ctx), revokedAt: optNullStr(raw, 'revokedAt', ctx),
  };
}

export function loadStaffSsoTwinFixture(fixturePath: string = STAFF_SSO_DEFAULT_FIXTURE_PATH): StaffSsoTwinFixture {
  const doc = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(doc)) throw new StaffSsoAdapterError('INVALID_FIXTURE', 'fixture must be a JSON object.');
  if (doc['schema'] !== 'siso.twin-fixture/1') throw new StaffSsoAdapterError('INVALID_FIXTURE', 'schema must be "siso.twin-fixture/1".');
  if (doc['block'] !== STAFF_SSO_BLOCK_ID) throw new StaffSsoAdapterError('INVALID_FIXTURE', `block must be "${STAFF_SSO_BLOCK_ID}".`);
  if (doc['syntheticOnly'] !== true) throw new StaffSsoAdapterError('INVALID_FIXTURE', 'syntheticOnly must be true.');
  if (doc['upstreamOss'] !== STAFF_SSO_UPSTREAM_OSS) throw new StaffSsoAdapterError('INVALID_FIXTURE', `upstreamOss must be "${STAFF_SSO_UPSTREAM_OSS}".`);
  const rawSeats = doc['seats'];
  const rawSessions = doc['sessions'];
  if (!Array.isArray(rawSeats) || rawSeats.length === 0) throw new StaffSsoAdapterError('INVALID_FIXTURE', 'seats must be a non-empty array.');
  if (!Array.isArray(rawSessions)) throw new StaffSsoAdapterError('INVALID_FIXTURE', 'sessions must be an array.');
  const seatIds = new Set<string>();
  const seats = rawSeats.map((raw, idx) => {
    const seat = decodeFixtureSeat(raw, idx);
    if (seatIds.has(seat.seatId)) throw new StaffSsoAdapterError('INVALID_FIXTURE', `duplicate seatId "${seat.seatId}".`);
    seatIds.add(seat.seatId);
    return seat;
  });
  const sessionIds = new Set<string>();
  const sessions = rawSessions.map((raw, idx) => {
    const session = decodeFixtureSession(raw, idx, seatIds);
    if (sessionIds.has(session.sessionId)) throw new StaffSsoAdapterError('INVALID_FIXTURE', `duplicate sessionId "${session.sessionId}".`);
    sessionIds.add(session.sessionId);
    return session;
  });
  return {
    schema: 'siso.twin-fixture/1', block: STAFF_SSO_BLOCK_ID, syntheticOnly: true,
    upstreamOss: STAFF_SSO_UPSTREAM_OSS, generatedAt: reqStr(doc, 'generatedAt', 'fixture'), seats, sessions,
  };
}

function buildProvisionPayload(input: ProvisionSeatInput) {
  const seatId = requireId(input.seatId, 'seatId');
  const email = requireEmail(input.email);
  const displayName = requireText(input.displayName, 'displayName');
  const role = requireText(input.role, 'role');
  const groups = normalizeGroups(input.groups);
  return { seatId, email, displayName, role, groups };
}

function validateGrantEvent(event: RbacGrantChangedEvent) {
  const topic: string = event.topic;
  if (topic !== 'rbac.grant.changed') throw new StaffSsoAdapterError('BAD_INPUT', `unexpected topic "${topic}".`);
  const idempotencyKey = requireId(event.idempotencyKey, 'idempotencyKey');
  const seatId = requireId(event.seatId, 'seatId');
  const role = requireText(event.role, 'role');
  const groups = normalizeGroups(event.groups);
  const reason = event.reason === undefined ? 'rbac_grants_cleared' : requireText(event.reason, 'reason');
  return { idempotencyKey, seatId, role, groups, reason };
}

export function createStaffSsoTwin(cfg: Omit<StaffSsoConfig, 'mode'> = {}): StaffSsoPort {
  const fixture = cfg.fixture ?? loadStaffSsoTwinFixture(cfg.fixturePath);
  const clock = cfg.now ?? Date.now;
  const ledger = createLedger();
  const seats = new Map<string, SsoSeat>(fixture.seats.map((s) => [s.seatId, cloneSeat(s)]));
  const sessions = new Map<string, SsoSession>(fixture.sessions.map((s) => [s.sessionId, cloneSession(s)]));
  let nextUserSeq = fixture.seats.length + 101;

  const revokeSeatAndSessions = (seat: SsoSeat, reason: string, key: string): RevokeSeatResult => {
    const ts = nowIso(clock);
    const revoked: SsoSeat = { ...seat, groups: [], status: 'revoked', updatedAt: ts, revokedAt: ts, revokedReason: reason };
    seats.set(seat.seatId, revoked);
    const revokedSessionIds: string[] = [];
    for (const [id, sess] of sessions) {
      if (sess.seatId === seat.seatId && sess.status === 'active') {
        sessions.set(id, { ...sess, status: 'revoked', revokedAt: ts });
        revokedSessionIds.push(id);
      }
    }
    const sortedIds = revokedSessionIds.toSorted((a, b) => a.localeCompare(b));
    emitRevoked(cfg.onOutboxEvent, key, seat.seatId, reason, sortedIds);
    return { seat: cloneSeat(revoked), revokedSessionIds: sortedIds };
  };

  return {
    async listSeats(actor) {
      requireCap(actor, 'seats.read');
      return [...seats.values()].map(cloneSeat).toSorted((a, b) => a.seatId.localeCompare(b.seatId));
    },
    async getSeat(actor, seatId) {
      requireCap(actor, 'seats.read');
      const seat = seats.get(requireId(seatId, 'seatId'));
      if (seat === undefined) throw new StaffSsoAdapterError('NOT_FOUND', `seat "${seatId}" not found.`);
      return cloneSeat(seat);
    },
    async provisionSeat(actor, input, idempotencyKey) {
      requireCap(actor, 'seats.provision');
      const key = requireId(idempotencyKey, 'idempotencyKey');
      const p = buildProvisionPayload(input);
      return ledger(key, hashPayload({ op: 'provisionSeat', ...p }), async () => {
        if (seats.has(p.seatId)) throw new StaffSsoAdapterError('CONFLICT', `seat "${p.seatId}" already exists.`);
        const ts = nowIso(clock);
        const seat: SsoSeat = {
          seatId: p.seatId, email: p.email, displayName: p.displayName, role: p.role, groups: p.groups,
          status: 'active', upstreamUserId: String(nextUserSeq++), createdAt: ts, updatedAt: ts,
          revokedAt: null, revokedReason: null,
        };
        seats.set(seat.seatId, seat);
        emitProvisioned(cfg.onOutboxEvent, key, seat);
        return cloneSeat(seat);
      });
    },
    async revokeSeat(actor, seatId, reason, idempotencyKey) {
      requireCap(actor, 'seats.revoke');
      const id = requireId(seatId, 'seatId');
      const cleanReason = requireText(reason, 'reason');
      const key = requireId(idempotencyKey, 'idempotencyKey');
      return ledger(key, hashPayload({ op: 'revokeSeat', seatId: id, reason: cleanReason }), async () => {
        const seat = seats.get(id);
        if (seat === undefined) throw new StaffSsoAdapterError('NOT_FOUND', `seat "${id}" not found.`);
        return revokeSeatAndSessions(seat, cleanReason, key);
      });
    },
    async listSessions(actor, seatId) {
      requireCap(actor, 'seats.read');
      const filter = seatId === undefined ? null : requireId(seatId, 'seatId');
      return [...sessions.values()]
        .filter((s) => filter === null || s.seatId === filter)
        .map(cloneSession)
        .toSorted((a, b) => a.sessionId.localeCompare(b.sessionId));
    },
    async verifySession(actor, sessionId) {
      requireCap(actor, 'seats.read');
      const sess = sessions.get(requireId(sessionId, 'sessionId'));
      if (sess === undefined) return { valid: false, reason: 'not_found', session: null, seat: null };
      const seat = seats.get(sess.seatId) ?? null;
      return evaluateSession(cloneSession(sess), seat === null ? null : cloneSeat(seat), clock());
    },
    async ingestRbacGrantChanged(actor, event) {
      const e = validateGrantEvent(event);
      requireCap(actor, e.groups.length === 0 ? 'seats.revoke' : 'seats.provision');
      return ledger(e.idempotencyKey, hashPayload({ op: 'rbac.grant.changed', ...e }), async () => {
        const seat = seats.get(e.seatId);
        if (seat === undefined) throw new StaffSsoAdapterError('NOT_FOUND', `seat "${e.seatId}" not found.`);
        if (e.groups.length === 0) {
          if (seat.status === 'revoked') return { action: 'unchanged', seat: cloneSeat(seat), revokedSessionIds: [] };
          const res = revokeSeatAndSessions(seat, e.reason, e.idempotencyKey);
          return { action: 'revoked', seat: res.seat, revokedSessionIds: res.revokedSessionIds };
        }
        if (seat.status === 'active' && seat.role === e.role && sameGroups(seat.groups, e.groups)) {
          return { action: 'unchanged', seat: cloneSeat(seat), revokedSessionIds: [] };
        }
        const next: SsoSeat = {
          ...seat, role: e.role, groups: e.groups, status: 'active',
          updatedAt: nowIso(clock), revokedAt: null, revokedReason: null,
        };
        seats.set(next.seatId, next);
        emitProvisioned(cfg.onOutboxEvent, e.idempotencyKey, next);
        return { action: 'updated', seat: cloneSeat(next), revokedSessionIds: [] };
      });
    },
  };
}

function validateLiveBaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') throw new StaffSsoAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new StaffSsoAdapterError('MISCONFIGURED', `invalid liveBaseUrl "${raw}".`);
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new StaffSsoAdapterError('MISCONFIGURED', 'liveBaseUrl must use HTTPS (HTTP allowed only for localhost/127.0.0.1).');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

async function failHttp(res: Response, what: string): Promise<never> {
  await res.body?.cancel();
  const s = res.status;
  if (s >= 300 && s < 400) throw new StaffSsoAdapterError('UPSTREAM', `${what}: redirect HTTP ${s} refused`, s);
  if (s === 401 || s === 403) throw new StaffSsoAdapterError('DENIED', `${what}: HTTP ${s}`, s);
  if (s === 404) throw new StaffSsoAdapterError('NOT_FOUND', `${what}: HTTP 404`, s);
  if (s === 409) throw new StaffSsoAdapterError('CONFLICT', `${what}: HTTP 409`, s);
  if (s === 422) throw new StaffSsoAdapterError('BAD_INPUT', `${what}: HTTP 422`, s);
  throw new StaffSsoAdapterError('UPSTREAM', `${what}: HTTP ${s}`, s);
}

const wireStr = (rec: Record<string, unknown>, key: string): string => (typeof rec[key] === 'string' ? rec[key] : '');
const wireGroups = (raw: unknown): readonly string[] => (
  Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string'))].toSorted((a, b) => a.localeCompare(b)) : []
);

function decodeWireSeat(raw: unknown): SsoSeat {
  if (!isRecord(raw)) throw new StaffSsoAdapterError('UPSTREAM', 'upstream user payload must be an object.');
  const seatId = wireStr(raw, 'username');
  if (seatId === '') throw new StaffSsoAdapterError('UPSTREAM', 'upstream user missing username.');
  const attrs = isRecord(raw['attributes']) ? raw['attributes'] : {};
  const pk = typeof raw['pk'] === 'number' ? String(raw['pk']) : wireStr(raw, 'pk');
  const revokedAt = typeof attrs['revokedAt'] === 'string' ? attrs['revokedAt'] : null;
  const revokedReason = typeof attrs['revokedReason'] === 'string' ? attrs['revokedReason'] : null;
  return {
    seatId, email: wireStr(raw, 'email').toLowerCase(), displayName: wireStr(raw, 'name'),
    role: wireStr(attrs, 'role'), groups: wireGroups(raw['groups']), status: raw['is_active'] === true ? 'active' : 'revoked',
    upstreamUserId: pk, createdAt: wireStr(raw, 'date_joined'), updatedAt: wireStr(raw, 'last_updated'), revokedAt, revokedReason,
  };
}

function decodeWireSession(raw: unknown): SsoSession {
  if (!isRecord(raw)) throw new StaffSsoAdapterError('UPSTREAM', 'upstream session payload must be an object.');
  const sessionId = wireStr(raw, 'uuid');
  if (sessionId === '') throw new StaffSsoAdapterError('UPSTREAM', 'upstream session missing uuid.');
  return {
    sessionId, seatId: wireStr(raw, 'user'), status: raw['is_active'] === true ? 'active' : 'revoked',
    issuedAt: wireStr(raw, 'created'), expiresAt: wireStr(raw, 'expires'),
    revokedAt: typeof raw['revoked_at'] === 'string' ? raw['revoked_at'] : null,
  };
}

function decodeWireList<T>(raw: unknown, decode: (item: unknown) => T): T[] {
  if (!isRecord(raw) || !Array.isArray(raw['results'])) {
    throw new StaffSsoAdapterError('UPSTREAM', 'upstream list payload missing results array.');
  }
  return raw['results'].map(decode);
}

export function createStaffSsoAdapter(cfg: StaffSsoConfig): StaffSsoPort {
  if (cfg.mode === 'twin') return createStaffSsoTwin(cfg);
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const envName = cfg.apiTokenEnv;
  if (envName === undefined || envName.trim() === '') {
    throw new StaffSsoAdapterError('MISCONFIGURED', 'live mode requires apiTokenEnv.');
  }
  const token = process.env[envName] ?? '';
  if (token.trim() === '') {
    throw new StaffSsoAdapterError('MISCONFIGURED', `env var "${envName}" is empty or unset.`);
  }
  const timeoutMs = cfg.timeoutMs ?? STAFF_SSO_DEFAULT_TIMEOUT_MS;
  const clock = cfg.now ?? Date.now;
  const ledger = createLedger();
  const baseHeaders = (): Record<string, string> => ({
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  });

  const requestJson = async (
    path: string,
    opts: { readonly method: string; readonly headers?: Record<string, string>; readonly body?: string },
    what: string,
  ): Promise<unknown> => {
    const res = await fetch(`${base}${path}`, {
      method: opts.method,
      headers: { ...baseHeaders(), ...opts.headers },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return failHttp(res, what);
    return parseJson(await res.text());
  };

  const requestNoContent = async (path: string, what: string): Promise<void> => {
    const res = await fetch(`${base}${path}`, {
      method: 'DELETE',
      headers: baseHeaders(),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) await failHttp(res, what);
    await res.body?.cancel();
  };

  const fetchSeat = async (seatId: string): Promise<SsoSeat> => (
    decodeWireSeat(await requestJson(`/api/v3/core/users/${encodeURIComponent(seatId)}/`, { method: 'GET' }, `get seat ${seatId}`))
  );

  const fetchSessions = async (seatId?: string): Promise<SsoSession[]> => {
    const qs = seatId === undefined ? '' : `?user=${encodeURIComponent(seatId)}`;
    return decodeWireList(
      await requestJson(`/api/v3/core/authenticated_sessions/${qs}`, { method: 'GET' }, 'list sessions'),
      decodeWireSession,
    );
  };

  const revokeLiveSeat = async (current: SsoSeat, reason: string, key: string): Promise<RevokeSeatResult> => {
    const ts = nowIso(clock);
    const updated = decodeWireSeat(await requestJson(
      `/api/v3/core/users/${encodeURIComponent(current.seatId)}/`,
      {
        method: 'PATCH',
        headers: { 'idempotency-key': key },
        body: JSON.stringify({
          is_active: false,
          groups: [],
          attributes: { seatId: current.seatId, role: current.role, revokedAt: ts, revokedReason: reason },
        }),
      },
      `revoke seat ${current.seatId}`,
    ));
    const sessions = await fetchSessions(current.seatId);
    const revokedSessionIds: string[] = [];
    for (const sess of sessions) {
      if (sess.status === 'active') {
        await requestNoContent(`/api/v3/core/authenticated_sessions/${encodeURIComponent(sess.sessionId)}/`, `revoke session ${sess.sessionId}`);
        revokedSessionIds.push(sess.sessionId);
      }
    }
    const sortedIds = revokedSessionIds.toSorted((a, b) => a.localeCompare(b));
    emitRevoked(cfg.onOutboxEvent, key, updated.seatId, reason, sortedIds);
    return { seat: updated, revokedSessionIds: sortedIds };
  };

  return {
    async listSeats(actor) {
      requireCap(actor, 'seats.read');
      return decodeWireList(await requestJson('/api/v3/core/users/', { method: 'GET' }, 'list seats'), decodeWireSeat);
    },
    async getSeat(actor, seatId) {
      requireCap(actor, 'seats.read');
      return fetchSeat(requireId(seatId, 'seatId'));
    },
    async provisionSeat(actor, input, idempotencyKey) {
      requireCap(actor, 'seats.provision');
      const key = requireId(idempotencyKey, 'idempotencyKey');
      const p = buildProvisionPayload(input);
      return ledger(key, hashPayload({ op: 'provisionSeat', ...p }), async () => {
        const seat = decodeWireSeat(await requestJson(
          '/api/v3/core/users/',
          {
            method: 'POST',
            headers: { 'idempotency-key': key },
            body: JSON.stringify({
              username: p.seatId,
              email: p.email,
              name: p.displayName,
              is_active: true,
              groups: [...p.groups],
              attributes: { seatId: p.seatId, role: p.role },
            }),
          },
          `provision seat ${p.seatId}`,
        ));
        emitProvisioned(cfg.onOutboxEvent, key, seat);
        return seat;
      });
    },
    async revokeSeat(actor, seatId, reason, idempotencyKey) {
      requireCap(actor, 'seats.revoke');
      const id = requireId(seatId, 'seatId');
      const cleanReason = requireText(reason, 'reason');
      const key = requireId(idempotencyKey, 'idempotencyKey');
      return ledger(key, hashPayload({ op: 'revokeSeat', seatId: id, reason: cleanReason }), async () => (
        revokeLiveSeat(await fetchSeat(id), cleanReason, key)
      ));
    },
    async listSessions(actor, seatId) {
      requireCap(actor, 'seats.read');
      return fetchSessions(seatId === undefined ? undefined : requireId(seatId, 'seatId'));
    },
    async verifySession(actor, sessionId) {
      requireCap(actor, 'seats.read');
      const id = requireId(sessionId, 'sessionId');
      let session: SsoSession;
      try {
        session = decodeWireSession(await requestJson(
          `/api/v3/core/authenticated_sessions/${encodeURIComponent(id)}/`,
          { method: 'GET' },
          `verify session ${id}`,
        ));
      } catch (err) {
        if (err instanceof StaffSsoAdapterError && err.code === 'NOT_FOUND') {
          return { valid: false, reason: 'not_found', session: null, seat: null };
        }
        throw err;
      }
      let seat: SsoSeat | null;
      try {
        seat = await fetchSeat(session.seatId);
      } catch (err) {
        if (err instanceof StaffSsoAdapterError && err.code === 'NOT_FOUND') seat = null;
        else throw err;
      }
      return evaluateSession(session, seat, clock());
    },
    async ingestRbacGrantChanged(actor, event) {
      const e = validateGrantEvent(event);
      requireCap(actor, e.groups.length === 0 ? 'seats.revoke' : 'seats.provision');
      return ledger(e.idempotencyKey, hashPayload({ op: 'rbac.grant.changed', ...e }), async () => {
        if (e.groups.length === 0) {
          const current = await fetchSeat(e.seatId);
          if (current.status === 'revoked') return { action: 'unchanged', seat: current, revokedSessionIds: [] };
          const res = await revokeLiveSeat(current, e.reason, e.idempotencyKey);
          return { action: 'revoked', seat: res.seat, revokedSessionIds: res.revokedSessionIds };
        }
        const current = await fetchSeat(e.seatId);
        if (current.status === 'active' && current.role === e.role && sameGroups(current.groups, e.groups)) {
          return { action: 'unchanged', seat: current, revokedSessionIds: [] };
        }
        const updated = decodeWireSeat(await requestJson(
          `/api/v3/core/users/${encodeURIComponent(e.seatId)}/`,
          {
            method: 'PATCH',
            headers: { 'idempotency-key': e.idempotencyKey },
            body: JSON.stringify({
              is_active: true,
              groups: [...e.groups],
              attributes: { seatId: e.seatId, role: e.role, revokedAt: null, revokedReason: null },
            }),
          },
          `sync seat ${e.seatId}`,
        ));
        emitProvisioned(cfg.onOutboxEvent, e.idempotencyKey, updated);
        return { action: 'updated', seat: updated, revokedSessionIds: [] };
      });
    },
  };
}
