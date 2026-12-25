// Reference OSS Adapter: `product-analytics` (PostHog/posthog MIT core, excluding ee/) with twin -> live switch.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSecrets, isRecord, parseJson, redact, sha256 } from '../contract/contract.api.ts';
import type { ActorContext, AdapterMode } from './support-inbox-adapter.ts';

export type ProductAnalyticsCapability = 'analytics.read' | 'analytics.write';
export type ProductAnalyticsErrorCode =
  | 'DENIED'
  | 'BAD_INPUT'
  | 'PII_DETECTED'
  | 'EE_EXCLUDED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'MISCONFIGURED'
  | 'UPSTREAM';

export type AnalyticsPropertyValue = string | number | boolean | null;
export type AnalyticsProperties = Readonly<Record<string, AnalyticsPropertyValue>>;

export interface CaptureEventInput {
  readonly idempotencyKey: string;
  readonly event: string;
  readonly distinctId: string;
  readonly sessionId?: string;
  readonly occurredAt: string;
  readonly properties?: AnalyticsProperties;
}

export interface OutboxDeliveredEnvelope {
  readonly topic: 'outbox.event.delivered';
  readonly idempotencyKey: string;
  readonly distinctId: string;
  readonly sessionId?: string;
  readonly occurredAt: string;
  readonly properties?: AnalyticsProperties;
}

export interface AnalyticsEvent {
  readonly idempotencyKey: string;
  readonly event: string;
  readonly distinctIdHash: string;
  readonly sessionId: string | null;
  readonly occurredAt: string;
  readonly properties: AnalyticsProperties;
}

export interface CaptureReceipt {
  readonly event: AnalyticsEvent;
  readonly deduplicated: boolean;
}

export interface FunnelStep {
  readonly event: string;
  readonly path?: string;
}

export interface FunnelQuery {
  readonly steps: readonly FunnelStep[];
  readonly fromUtc?: string;
  readonly toUtc?: string;
  readonly feature?: string;
}

export interface FunnelStepResult {
  readonly stepIndex: number;
  readonly event: string;
  readonly path: string | null;
  readonly count: number;
  readonly conversionFromPreviousBps: number;
  readonly overallConversionBps: number;
}

export interface FunnelResult {
  readonly steps: readonly FunnelStepResult[];
  readonly totalEntered: number;
  readonly totalCompleted: number;
  readonly overallConversionBps: number;
  readonly fromUtc: string | null;
  readonly toUtc: string | null;
}

export interface EventCountQuery {
  readonly event?: string;
  readonly fromUtc?: string;
  readonly toUtc?: string;
  readonly propertyKey?: string;
  readonly propertyValue?: AnalyticsPropertyValue;
  readonly feature?: string;
}

export interface EventCountRow {
  readonly event: string;
  readonly count: number;
  readonly uniqueVisitors: number;
}

export interface EventCountResult {
  readonly rows: readonly EventCountRow[];
  readonly totalEvents: number;
  readonly fromUtc: string | null;
  readonly toUtc: string | null;
}

export interface SessionPathsQuery {
  readonly fromUtc?: string;
  readonly toUtc?: string;
  readonly limit?: number;
  readonly feature?: string;
}

export interface SessionPathRow {
  readonly path: readonly string[];
  readonly sessions: number;
  readonly shareBps: number;
}

export interface SessionPathsResult {
  readonly paths: readonly SessionPathRow[];
  readonly totalSessions: number;
  readonly fromUtc: string | null;
  readonly toUtc: string | null;
}

export interface ProductAnalyticsTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'product-analytics';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly upstream: 'PostHog/posthog';
  readonly excludedPaths: readonly string[];
  readonly projectId: string;
  readonly events: readonly CaptureEventInput[];
}

export interface ProductAnalyticsConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly projectId?: string;
  readonly apiTokenEnv?: string;
  readonly fixturePath?: string;
  readonly requestTimeoutMs?: number;
  readonly enabledFeatures?: readonly string[];
  readonly fetchImpl?: typeof fetch;
}

export interface ProductAnalyticsPort {
  captureEvent(actor: ActorContext, input: CaptureEventInput): Promise<CaptureReceipt>;
  consumeOutboxEvent(actor: ActorContext, envelope: OutboxDeliveredEnvelope): Promise<CaptureReceipt>;
  queryFunnel(actor: ActorContext, query: FunnelQuery): Promise<FunnelResult>;
  queryEventCounts(actor: ActorContext, query?: EventCountQuery): Promise<EventCountResult>;
  getSessionPaths(actor: ActorContext, query?: SessionPathsQuery): Promise<SessionPathsResult>;
}

export class ProductAnalyticsAdapterError extends Error {
  readonly code: ProductAnalyticsErrorCode;
  constructor(code: ProductAnalyticsErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ProductAnalyticsAdapterError';
    this.code = code;
  }
}

const DEFAULT_PRODUCT_ANALYTICS_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', 'twins', 'product-analytics', 'fixture.json',
);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_PATHS_LIMIT = 10;
const MAX_PATHS_LIMIT = 50;
const MAX_FUNNEL_STEPS = 10;
const MAX_PROPERTIES = 32;
const MAX_PROPERTY_STRING_LEN = 512;
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EVENT_NAME_RE = /^\$?[a-z][a-z0-9_.:-]{0,63}$/;
const PROP_KEY_RE = /^\$?[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_RE = /(?:^|[^A-Za-z0-9_-])(?:\+[1-9]\d{6,14}|\(\d{3}\)[\s.-]?\d{3}[\s.-]?\d{4}|\d{3}[\s.-]\d{3}[\s.-]\d{4})(?:$|[^A-Za-z0-9_-])/;
const BANNED_PROP_KEY_RE = /^(?:email|phone|phone[_-]?number|mobile|ssn|full[_-]?name|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password)$/i;
const EXCLUDED_EE_FEATURES = new Set(['group_analytics', 'sso', 'saml', 'audit_logs', 'ee_rbac']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

interface StoredEvent {
  readonly event: AnalyticsEvent;
  readonly ms: number;
  readonly seq: number;
}

interface DateBounds {
  readonly fromUtc: string | null;
  readonly toUtc: string | null;
  readonly fromMs: number | null;
  readonly toMs: number | null;
}

export function hashDistinctId(distinctId: string): string {
  return sha256(distinctId);
}

/** Exact integer basis-point conversion rate (0..10000) with half-up rounding and zero floating-point drift. */
export function computeRateBps(numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || numerator < 0 || denominator < 0) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'rate inputs must be non-negative safe integers.');
  }
  if (denominator === 0) return 0;
  const clamped = numerator > denominator ? denominator : numerator;
  const scaled = BigInt(clamped) * 10_000n;
  const denom = BigInt(denominator);
  return Number((scaled + denom / 2n) / denom);
}

export function assertOssAllowed(value: string, label: string): void {
  const normalized = value.trim().toLowerCase();
  if (normalized.startsWith('ee/') || normalized.includes('/ee/') || EXCLUDED_EE_FEATURES.has(normalized)) {
    throw new ProductAnalyticsAdapterError('EE_EXCLUDED', `${label} "${value}" requires excluded PostHog ee/ functionality.`);
  }
}

function requireCap(actor: ActorContext, cap: ProductAnalyticsCapability): void {
  if (typeof actor.seatId !== 'string' || actor.seatId.trim().length === 0) {
    throw new ProductAnalyticsAdapterError('DENIED', 'actor seatId must be a non-empty string.');
  }
  if (!actor.capabilities.includes(cap)) {
    throw new ProductAnalyticsAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function requireId(value: unknown, label: string): string {
  const text = requireText(value, label);
  if (!ID_RE.test(text)) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} must be 1..128 chars of [A-Za-z0-9._:-].`);
  }
  return text;
}

function checkNoPiiOrSecret(value: string, label: string): void {
  if (EMAIL_RE.test(value)) {
    throw new ProductAnalyticsAdapterError('PII_DETECTED', `${label} contains an email address.`);
  }
  if (PHONE_RE.test(value)) {
    throw new ProductAnalyticsAdapterError('PII_DETECTED', `${label} contains a phone number.`);
  }
  if (findSecrets(value).length > 0) {
    throw new ProductAnalyticsAdapterError('PII_DETECTED', `${label} contains a secret-shaped credential.`);
  }
}

function sanitizeErrorText(text: string, secretToScrub: string): string {
  let out = secretToScrub === '' ? text : text.replaceAll(secretToScrub, redact(secretToScrub));
  for (const hit of findSecrets(out)) {
    out = out.replaceAll(hit.match, redact(hit.match));
  }
  return out.length > 240 ? `${out.slice(0, 240)}...` : out;
}

function parseEventName(value: unknown, label: string): string {
  const name = requireText(value, label);
  assertOssAllowed(name, label);
  if (!EVENT_NAME_RE.test(name)) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} "${name}" is not a valid event name.`);
  }
  return name;
}

function parseUtcMs(value: unknown, label: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== 'string') {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} must be a UTC ISO-8601 string.`);
  }
  const match = UTC_ISO_RE.exec(value);
  if (match === null) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} must match YYYY-MM-DDTHH:MM:SS(.sss)?Z.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const milli = match[7] === undefined ? 0 : Number(match[7]);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, milli);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() + 1 !== month
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
    || check.getUTCMilliseconds() !== milli
  ) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} is not a valid calendar UTC timestamp.`);
  }
  return { iso: value, ms };
}

function parseDateBounds(fromUtc: string | undefined, toUtc: string | undefined): DateBounds {
  const from = fromUtc === undefined ? null : parseUtcMs(fromUtc, 'fromUtc');
  const to = toUtc === undefined ? null : parseUtcMs(toUtc, 'toUtc');
  if (from !== null && to !== null && from.ms > to.ms) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'toUtc must be on or after fromUtc.');
  }
  return {
    fromUtc: from === null ? null : from.iso,
    toUtc: to === null ? null : to.iso,
    fromMs: from === null ? null : from.ms,
    toMs: to === null ? null : to.ms,
  };
}

function parsePropertyValue(value: unknown, label: string): AnalyticsPropertyValue {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} must be a finite number.`);
    }
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_PROPERTY_STRING_LEN) {
      throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} exceeds max length ${MAX_PROPERTY_STRING_LEN}.`);
    }
    checkNoPiiOrSecret(value, label);
    return value;
  }
  throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} must be string, number, boolean, or null.`);
}

function parseProperties(value: unknown, label: string): AnalyticsProperties {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} must be a record.`);
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_PROPERTIES) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} exceeds max ${MAX_PROPERTIES} keys.`);
  }
  const out: Record<string, AnalyticsPropertyValue> = {};
  for (const [key, raw] of entries) {
    if (!PROP_KEY_RE.test(key)) {
      throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label}.${key} is not a valid property key.`);
    }
    if (BANNED_PROP_KEY_RE.test(key)) {
      throw new ProductAnalyticsAdapterError('PII_DETECTED', `${label}.${key} is a disallowed PII or secret property key.`);
    }
    out[key] = parsePropertyValue(raw, `${label}.${key}`);
  }
  return out;
}

function normalizeCaptureInput(raw: CaptureEventInput): { readonly event: AnalyticsEvent; readonly ms: number; readonly fingerprint: string } {
  const idempotencyKey = requireId(raw.idempotencyKey, 'idempotencyKey');
  const event = parseEventName(raw.event, 'event');
  const distinctId = requireText(raw.distinctId, 'distinctId');
  if (distinctId.length > 128) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'distinctId exceeds max length 128.');
  }
  checkNoPiiOrSecret(distinctId, 'distinctId');
  const sessionId = raw.sessionId === undefined ? null : requireId(raw.sessionId, 'sessionId');
  const ts = parseUtcMs(raw.occurredAt, 'occurredAt');
  const properties = parseProperties(raw.properties, 'properties');
  const distinctIdHash = hashDistinctId(distinctId);
  const sortedProps = Object.fromEntries(Object.entries(properties).toSorted(([a], [b]) => a.localeCompare(b)));
  const fingerprint = JSON.stringify([event, distinctIdHash, sessionId, ts.iso, sortedProps]);
  return {
    event: { idempotencyKey, event, distinctIdHash, sessionId, occurredAt: ts.iso, properties: sortedProps },
    ms: ts.ms,
    fingerprint,
  };
}

function decodeFixtureEvent(raw: unknown, label: string): CaptureEventInput {
  if (!isRecord(raw)) throw new ProductAnalyticsAdapterError('BAD_INPUT', `${label} must be an object.`);
  const idempotencyKey = requireId(raw['idempotencyKey'], `${label}.idempotencyKey`);
  const event = parseEventName(raw['event'], `${label}.event`);
  const distinctId = requireText(raw['distinctId'], `${label}.distinctId`);
  checkNoPiiOrSecret(distinctId, `${label}.distinctId`);
  const rawSession = raw['sessionId'];
  const sessionId = rawSession === undefined ? undefined : requireId(rawSession, `${label}.sessionId`);
  const occurredAt = parseUtcMs(raw['occurredAt'], `${label}.occurredAt`).iso;
  const properties = parseProperties(raw['properties'], `${label}.properties`);
  return {
    idempotencyKey,
    event,
    distinctId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    occurredAt,
    properties,
  };
}

export function loadProductAnalyticsTwinFixture(fixturePath = DEFAULT_PRODUCT_ANALYTICS_FIXTURE_PATH): ProductAnalyticsTwinFixture {
  const parsed = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(parsed)) throw new ProductAnalyticsAdapterError('BAD_INPUT', 'twin fixture must be a JSON object.');
  if (parsed['schema'] !== 'siso.twin-fixture/1') {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'twin fixture schema must be "siso.twin-fixture/1".');
  }
  if (parsed['block'] !== 'product-analytics') {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'twin fixture block must be "product-analytics".');
  }
  if (parsed['syntheticOnly'] !== true) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'twin fixture must set syntheticOnly to true.');
  }
  if (parsed['upstream'] !== 'PostHog/posthog') {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'twin fixture upstream must be "PostHog/posthog".');
  }
  const excludedPaths = parsed['excludedPaths'];
  if (!Array.isArray(excludedPaths) || !excludedPaths.every((p): p is string => typeof p === 'string') || !excludedPaths.includes('ee/')) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'twin fixture excludedPaths must include "ee/".');
  }
  const eventsRaw = parsed['events'];
  if (!Array.isArray(eventsRaw) || eventsRaw.length === 0) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'twin fixture events must be a non-empty array.');
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'product-analytics',
    version: requireText(parsed['version'], 'fixture.version'),
    syntheticOnly: true,
    upstream: 'PostHog/posthog',
    excludedPaths,
    projectId: requireId(parsed['projectId'], 'fixture.projectId'),
    events: eventsRaw.map((item, i) => decodeFixtureEvent(item, `fixture.events[${i}]`)),
  };
}

function validateFeature(feature: string | undefined): void {
  if (feature !== undefined) assertOssAllowed(feature, 'feature');
}

function validateLiveBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ProductAnalyticsAdapterError('MISCONFIGURED', 'liveBaseUrl must be a valid URL.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ProductAnalyticsAdapterError('MISCONFIGURED', 'liveBaseUrl must not embed credentials.');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new ProductAnalyticsAdapterError('MISCONFIGURED', 'liveBaseUrl must use https: (http: allowed only for localhost/127.0.0.1).');
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path}`;
}

function filterByBounds(events: readonly StoredEvent[], bounds: DateBounds): StoredEvent[] {
  return events.filter((item) => {
    if (bounds.fromMs !== null && item.ms < bounds.fromMs) return false;
    if (bounds.toMs !== null && item.ms > bounds.toMs) return false;
    return true;
  });
}

function eventPathOf(ev: AnalyticsEvent): string | null {
  const path = ev.properties['path'];
  if (typeof path === 'string' && path.length > 0) return path;
  const pathname = ev.properties['$pathname'];
  if (typeof pathname === 'string' && pathname.length > 0) return pathname;
  return null;
}

function sortStored(events: readonly StoredEvent[]): StoredEvent[] {
  return events.toSorted((a, b) => a.ms - b.ms || a.seq - b.seq);
}

function validateFunnelSteps(steps: readonly FunnelStep[]): FunnelStep[] {
  if (steps.length < 2 || steps.length > MAX_FUNNEL_STEPS) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `funnel steps must contain 2..${MAX_FUNNEL_STEPS} steps.`);
  }
  return steps.map((step, i) => ({
    event: parseEventName(step.event, `steps[${i}].event`),
    ...(step.path !== undefined ? { path: requireText(step.path, `steps[${i}].path`) } : {}),
  }));
}

function buildFunnelResult(steps: readonly FunnelStep[], counts: readonly number[], bounds: DateBounds): FunnelResult {
  const totalEntered = counts[0] ?? 0;
  const totalCompleted = counts[steps.length - 1] ?? 0;
  const stepResults: FunnelStepResult[] = steps.map((step, i) => {
    const count = counts[i] ?? 0;
    const prevCount = i === 0 ? count : (counts[i - 1] ?? 0);
    return {
      stepIndex: i,
      event: step.event,
      path: step.path ?? null,
      count,
      conversionFromPreviousBps: i === 0 ? (count > 0 ? 10_000 : 0) : computeRateBps(count, prevCount),
      overallConversionBps: i === 0 ? (count > 0 ? 10_000 : 0) : computeRateBps(count, totalEntered),
    };
  });
  return {
    steps: stepResults,
    totalEntered,
    totalCompleted,
    overallConversionBps: computeRateBps(totalCompleted, totalEntered),
    fromUtc: bounds.fromUtc,
    toUtc: bounds.toUtc,
  };
}

function computeFunnel(events: readonly StoredEvent[], query: FunnelQuery): FunnelResult {
  validateFeature(query.feature);
  const steps = validateFunnelSteps(query.steps);
  const bounds = parseDateBounds(query.fromUtc, query.toUtc);
  const byVisitor = new Map<string, StoredEvent[]>();
  for (const item of filterByBounds(events, bounds)) {
    const bucket = byVisitor.get(item.event.distinctIdHash) ?? [];
    bucket.push(item);
    byVisitor.set(item.event.distinctIdHash, bucket);
  }
  const counts = steps.map(() => 0);
  for (const visitorEvents of byVisitor.values()) {
    const ordered = sortStored(visitorEvents);
    let cursor = 0;
    for (let s = 0; s < steps.length; s++) {
      const step = steps[s];
      if (step === undefined) break;
      let matchedAt = -1;
      for (let i = cursor; i < ordered.length; i++) {
        const candidate = ordered[i];
        if (candidate === undefined || candidate.event.event !== step.event) continue;
        if (step.path !== undefined && eventPathOf(candidate.event) !== step.path) continue;
        matchedAt = i;
        break;
      }
      if (matchedAt === -1) break;
      counts[s] = (counts[s] ?? 0) + 1;
      cursor = matchedAt + 1;
    }
  }
  return buildFunnelResult(steps, counts, bounds);
}

function validateEventCountQuery(query: EventCountQuery): {
  readonly event: string | null;
  readonly bounds: DateBounds;
  readonly propertyKey: string | null;
  readonly propertyValue: AnalyticsPropertyValue | undefined;
} {
  validateFeature(query.feature);
  const event = query.event === undefined ? null : parseEventName(query.event, 'event');
  const bounds = parseDateBounds(query.fromUtc, query.toUtc);
  const hasKey = query.propertyKey !== undefined;
  const hasValue = query.propertyValue !== undefined;
  if (hasKey !== hasValue) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'propertyKey and propertyValue must be provided together.');
  }
  const propertyKey = hasKey ? requireText(query.propertyKey, 'propertyKey') : null;
  const propertyValue = hasValue ? parsePropertyValue(query.propertyValue, 'propertyValue') : undefined;
  return { event, bounds, propertyKey, propertyValue };
}

function computeEventCounts(events: readonly StoredEvent[], query: EventCountQuery): EventCountResult {
  const validated = validateEventCountQuery(query);
  const buckets = new Map<string, { count: number; visitors: Set<string> }>();
  let totalEvents = 0;
  for (const item of filterByBounds(events, validated.bounds)) {
    if (validated.event !== null && item.event.event !== validated.event) continue;
    if (validated.propertyKey !== null && item.event.properties[validated.propertyKey] !== validated.propertyValue) continue;
    const entry = buckets.get(item.event.event) ?? { count: 0, visitors: new Set<string>() };
    entry.count += 1;
    entry.visitors.add(item.event.distinctIdHash);
    buckets.set(item.event.event, entry);
    totalEvents += 1;
  }
  const rows: EventCountRow[] = [...buckets.entries()]
    .map(([event, entry]) => ({ event, count: entry.count, uniqueVisitors: entry.visitors.size }))
    .toSorted((a, b) => b.count - a.count || a.event.localeCompare(b.event));
  return { rows, totalEvents, fromUtc: validated.bounds.fromUtc, toUtc: validated.bounds.toUtc };
}

function validateSessionPathsQuery(query: SessionPathsQuery): { readonly bounds: DateBounds; readonly limit: number } {
  validateFeature(query.feature);
  const bounds = parseDateBounds(query.fromUtc, query.toUtc);
  const limit = query.limit ?? DEFAULT_PATHS_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PATHS_LIMIT) {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', `limit must be an integer in 1..${MAX_PATHS_LIMIT}.`);
  }
  return { bounds, limit };
}

function computeSessionPaths(events: readonly StoredEvent[], query: SessionPathsQuery): SessionPathsResult {
  const { bounds, limit } = validateSessionPathsQuery(query);
  const bySession = new Map<string, StoredEvent[]>();
  for (const item of filterByBounds(events, bounds)) {
    if (item.event.event !== '$pageview') continue;
    const path = eventPathOf(item.event);
    if (path === null) continue;
    const key = item.event.sessionId ?? item.event.distinctIdHash;
    const list = bySession.get(key) ?? [];
    list.push(item);
    bySession.set(key, list);
  }
  const journeyCounts = new Map<string, { readonly path: readonly string[]; sessions: number }>();
  let totalSessions = 0;
  for (const list of bySession.values()) {
    const collapsed: string[] = [];
    for (const item of sortStored(list)) {
      const path = eventPathOf(item.event);
      if (path === null) continue;
      if (collapsed.at(-1) !== path) collapsed.push(path);
    }
    if (collapsed.length === 0) continue;
    totalSessions += 1;
    const joinKey = collapsed.join('\u0000');
    const existing = journeyCounts.get(joinKey);
    if (existing === undefined) {
      journeyCounts.set(joinKey, { path: collapsed, sessions: 1 });
    } else {
      existing.sessions += 1;
    }
  }
  const paths: SessionPathRow[] = [...journeyCounts.entries()]
    .toSorted(([keyA, a], [keyB, b]) => b.sessions - a.sessions || keyA.localeCompare(keyB))
    .slice(0, limit)
    .map(([, row]) => ({
      path: row.path,
      sessions: row.sessions,
      shareBps: computeRateBps(row.sessions, totalSessions),
    }));
  return { paths, totalSessions, fromUtc: bounds.fromUtc, toUtc: bounds.toUtc };
}

function decodeUpstreamEvent(raw: unknown, seq: number): StoredEvent {
  if (!isRecord(raw)) throw new ProductAnalyticsAdapterError('UPSTREAM', `events[${seq}] must be an object.`);
  const event = requireText(raw['event'], `events[${seq}].event`);
  const distinctRaw = requireText(raw['distinct_id'], `events[${seq}].distinct_id`);
  const ts = parseUtcMs(raw['timestamp'], `events[${seq}].timestamp`);
  const rawProps = isRecord(raw['properties']) ? raw['properties'] : {};
  const properties: Record<string, AnalyticsPropertyValue> = {};
  for (const [key, value] of Object.entries(rawProps)) {
    if (typeof value === 'string' || typeof value === 'boolean' || value === null || (typeof value === 'number' && Number.isFinite(value))) {
      properties[key] = value;
    }
  }
  const sessionRaw = properties['$session_id'];
  const sessionId = typeof sessionRaw === 'string' && sessionRaw.trim().length > 0 ? sessionRaw.trim() : null;
  const idKeyRaw = properties['idempotency_key'];
  const idempotencyKey = typeof idKeyRaw === 'string' && idKeyRaw.trim().length > 0 ? idKeyRaw.trim() : `upstream-${seq}`;
  return {
    event: {
      idempotencyKey,
      event,
      distinctIdHash: hashDistinctId(distinctRaw),
      sessionId,
      occurredAt: ts.iso,
      properties,
    },
    ms: ts.ms,
    seq,
  };
}

function createIdempotencyStore(): {
  lookup(key: string, fingerprint: string): CaptureReceipt | null;
  save(key: string, fingerprint: string, event: AnalyticsEvent): CaptureReceipt;
} {
  const seen = new Map<string, { readonly fingerprint: string; readonly event: AnalyticsEvent }>();
  return {
    lookup(key, fingerprint) {
      const prior = seen.get(key);
      if (prior === undefined) return null;
      if (prior.fingerprint !== fingerprint) {
        throw new ProductAnalyticsAdapterError('IDEMPOTENCY_CONFLICT', `idempotencyKey "${key}" was already used for a different event.`);
      }
      return { event: prior.event, deduplicated: true };
    },
    save(key, fingerprint, event) {
      seen.set(key, { fingerprint, event });
      return { event, deduplicated: false };
    },
  };
}

function envelopeToCaptureInput(envelope: OutboxDeliveredEnvelope): CaptureEventInput {
  if (envelope.topic !== 'outbox.event.delivered') {
    throw new ProductAnalyticsAdapterError('BAD_INPUT', 'envelope topic must be "outbox.event.delivered".');
  }
  return {
    idempotencyKey: envelope.idempotencyKey,
    event: 'outbox.event.delivered',
    distinctId: envelope.distinctId,
    ...(envelope.sessionId !== undefined ? { sessionId: envelope.sessionId } : {}),
    occurredAt: envelope.occurredAt,
    ...(envelope.properties !== undefined ? { properties: envelope.properties } : {}),
  };
}

function checkEnabledFeatures(features: readonly string[] | undefined): void {
  if (features === undefined) return;
  for (const feature of features) assertOssAllowed(feature, 'enabledFeatures');
}

/** Deterministic offline twin backed by `twins/product-analytics/fixture.json`. */
export function createProductAnalyticsTwin(
  cfg: Pick<ProductAnalyticsConfig, 'fixturePath' | 'enabledFeatures'> = {},
): ProductAnalyticsPort {
  checkEnabledFeatures(cfg.enabledFeatures);
  const fixture = loadProductAnalyticsTwinFixture(cfg.fixturePath);
  const ledger = createIdempotencyStore();
  const events: StoredEvent[] = [];
  let seq = 0;

  const record = (input: CaptureEventInput): CaptureReceipt => {
    const normalized = normalizeCaptureInput(input);
    const dup = ledger.lookup(normalized.event.idempotencyKey, normalized.fingerprint);
    if (dup !== null) return dup;
    events.push({ event: normalized.event, ms: normalized.ms, seq: seq++ });
    return ledger.save(normalized.event.idempotencyKey, normalized.fingerprint, normalized.event);
  };

  for (const seed of fixture.events) record(seed);

  return {
    async captureEvent(actor, input) {
      requireCap(actor, 'analytics.write');
      return record(input);
    },
    async consumeOutboxEvent(actor, envelope) {
      requireCap(actor, 'analytics.write');
      return record(envelopeToCaptureInput(envelope));
    },
    async queryFunnel(actor, query) {
      requireCap(actor, 'analytics.read');
      return computeFunnel(events, query);
    },
    async queryEventCounts(actor, query = {}) {
      requireCap(actor, 'analytics.read');
      return computeEventCounts(events, query);
    },
    async getSessionPaths(actor, query = {}) {
      requireCap(actor, 'analytics.read');
      return computeSessionPaths(events, query);
    },
  };
}

/** Unified adapter factory: switches seamlessly from twin -> live PostHog OSS HTTP endpoints. */
export function createProductAnalyticsAdapter(cfg: ProductAnalyticsConfig): ProductAnalyticsPort {
  if (cfg.mode === 'twin') return createProductAnalyticsTwin(cfg);
  checkEnabledFeatures(cfg.enabledFeatures);
  if (cfg.liveBaseUrl === undefined || cfg.liveBaseUrl.trim() === '') {
    throw new ProductAnalyticsAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  }
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const projectId = requireId(cfg.projectId, 'projectId');
  const timeoutMs = cfg.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ProductAnalyticsAdapterError('MISCONFIGURED', 'requestTimeoutMs must be a positive safe integer.');
  }
  if (cfg.apiTokenEnv === undefined || cfg.apiTokenEnv.trim() === '') {
    throw new ProductAnalyticsAdapterError('MISCONFIGURED', 'live mode requires apiTokenEnv.');
  }
  const token = process.env[cfg.apiTokenEnv] ?? '';
  if (token === '') {
    throw new ProductAnalyticsAdapterError('MISCONFIGURED', `environment variable "${cfg.apiTokenEnv}" is missing or empty.`);
  }
  const httpFetch = cfg.fetchImpl ?? fetch;
  const ledger = createIdempotencyStore();

  const requestJson = async (
    url: string,
    init: { readonly method: 'GET' | 'POST'; readonly headers: Record<string, string>; readonly body?: string },
    what: string,
  ): Promise<unknown> => {
    let res: Response;
    try {
      res = await httpFetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'network failure';
      throw new ProductAnalyticsAdapterError('UPSTREAM', `${what}: ${sanitizeErrorText(msg, token)}`);
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = sanitizeErrorText(await res.text(), token);
      } catch {
        detail = '';
      }
      const message = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
      if (res.status === 401 || res.status === 403) throw new ProductAnalyticsAdapterError('DENIED', message);
      if (res.status === 400 || res.status === 422) throw new ProductAnalyticsAdapterError('BAD_INPUT', message);
      throw new ProductAnalyticsAdapterError('UPSTREAM', message);
    }
    try {
      return parseJson(await res.text());
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'invalid JSON';
      throw new ProductAnalyticsAdapterError('UPSTREAM', `${what}: ${sanitizeErrorText(msg, token)}`);
    }
  };

  const apiHeaders = (): Record<string, string> => ({
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  });

  const liveCapture = async (input: CaptureEventInput): Promise<CaptureReceipt> => {
    const normalized = normalizeCaptureInput(input);
    const dup = ledger.lookup(normalized.event.idempotencyKey, normalized.fingerprint);
    if (dup !== null) return dup;
    const payload = {
      api_key: token,
      event: normalized.event.event,
      distinct_id: normalized.event.distinctIdHash,
      timestamp: normalized.event.occurredAt,
      properties: {
        ...normalized.event.properties,
        ...(normalized.event.sessionId !== null ? { $session_id: normalized.event.sessionId } : {}),
        $lib: 'siso-product-analytics',
        idempotency_key: normalized.event.idempotencyKey,
      },
    };
    await requestJson(
      `${base}/capture/`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': normalized.event.idempotencyKey },
        body: JSON.stringify(payload),
      },
      'failed capturing analytics event',
    );
    return ledger.save(normalized.event.idempotencyKey, normalized.fingerprint, normalized.event);
  };

  const fetchEvents = async (event: string | null, bounds: DateBounds): Promise<StoredEvent[]> => {
    const params = new URLSearchParams();
    if (event !== null) params.set('event', event);
    if (bounds.fromUtc !== null) params.set('after', bounds.fromUtc);
    if (bounds.toUtc !== null) params.set('before', bounds.toUtc);
    const qs = params.toString();
    const url = `${base}/api/projects/${encodeURIComponent(projectId)}/events/${qs === '' ? '' : `?${qs}`}`;
    const data = await requestJson(url, { method: 'GET', headers: apiHeaders() }, 'failed listing analytics events');
    if (!isRecord(data) || !Array.isArray(data['results'])) {
      throw new ProductAnalyticsAdapterError('UPSTREAM', 'events response missing results array.');
    }
    return data['results'].map((item, i) => decodeUpstreamEvent(item, i));
  };

  return {
    async captureEvent(actor, input) {
      requireCap(actor, 'analytics.write');
      return liveCapture(input);
    },
    async consumeOutboxEvent(actor, envelope) {
      requireCap(actor, 'analytics.write');
      return liveCapture(envelopeToCaptureInput(envelope));
    },
    async queryFunnel(actor, query) {
      requireCap(actor, 'analytics.read');
      validateFeature(query.feature);
      const steps = validateFunnelSteps(query.steps);
      const bounds = parseDateBounds(query.fromUtc, query.toUtc);
      const body = {
        events: steps.map((step, order) => ({
          id: step.event,
          name: step.event,
          order,
          type: 'events',
          ...(step.path !== undefined
            ? { properties: [{ key: 'path', value: step.path, operator: 'exact', type: 'event' }] }
            : {}),
        })),
        ...(bounds.fromUtc !== null ? { date_from: bounds.fromUtc } : {}),
        ...(bounds.toUtc !== null ? { date_to: bounds.toUtc } : {}),
      };
      const url = `${base}/api/projects/${encodeURIComponent(projectId)}/insights/funnel/`;
      const data = await requestJson(
        url,
        { method: 'POST', headers: apiHeaders(), body: JSON.stringify(body) },
        'failed querying funnel insight',
      );
      if (!isRecord(data) || !Array.isArray(data['result'])) {
        throw new ProductAnalyticsAdapterError('UPSTREAM', 'funnel response missing result array.');
      }
      const rawResults = data['result'];
      if (rawResults.length !== steps.length) {
        throw new ProductAnalyticsAdapterError('UPSTREAM', 'funnel response step count mismatch.');
      }
      const counts = rawResults.map((row, i) => {
        if (!isRecord(row) || typeof row['count'] !== 'number' || !Number.isSafeInteger(row['count']) || row['count'] < 0) {
          throw new ProductAnalyticsAdapterError('UPSTREAM', `funnel result[${i}].count must be a non-negative integer.`);
        }
        return row['count'];
      });
      return buildFunnelResult(steps, counts, bounds);
    },
    async queryEventCounts(actor, query = {}) {
      requireCap(actor, 'analytics.read');
      const validated = validateEventCountQuery(query);
      const events = await fetchEvents(validated.event, validated.bounds);
      return computeEventCounts(events, query);
    },
    async getSessionPaths(actor, query = {}) {
      requireCap(actor, 'analytics.read');
      const validated = validateSessionPathsQuery(query);
      const events = await fetchEvents('$pageview', validated.bounds);
      return computeSessionPaths(events, query);
    },
  };
}
