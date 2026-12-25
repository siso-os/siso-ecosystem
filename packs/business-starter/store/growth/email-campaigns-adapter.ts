// Software Store adapter: `email-campaigns` (unmodified `knadh/listmonk` REST service) with twin -> live switch.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../../../../packages/contract/contract.api.ts';

export const EMAIL_CAMPAIGNS_BLOCK_ID = 'email-campaigns';
export const EMAIL_CAMPAIGNS_CAPABILITIES = ['campaigns.read', 'campaigns.send', 'subscribers.write'] as const;

export type EmailCampaignsMode = 'twin' | 'live';
export type EmailCampaignsCapability = (typeof EMAIL_CAMPAIGNS_CAPABILITIES)[number];
export type EmailCampaignsErrorCode =
  | 'DENIED' | 'NOT_FOUND' | 'BAD_INPUT' | 'CONFLICT' | 'IDEMPOTENCY_CONFLICT' | 'UPSTREAM' | 'MISCONFIGURED';
export type SubscriberStatus = 'enabled' | 'unsubscribed' | 'blocklisted';
export type SubscriberListType = 'public' | 'private';
export type SubscriberOptIn = 'single' | 'double';
export type CampaignStatus = 'draft' | 'sent';
export type CampaignContentType = 'plain' | 'html';

export class EmailCampaignsAdapterError extends Error {
  readonly code: EmailCampaignsErrorCode;
  readonly status: number | null;
  constructor(code: EmailCampaignsErrorCode, message: string, status: number | null = null) {
    super(`${code}: ${message}`);
    this.name = 'EmailCampaignsAdapterError';
    this.code = code;
    this.status = status;
  }
}

export interface SubscriberList {
  readonly id: string;
  readonly name: string;
  readonly type: SubscriberListType;
  readonly optIn: SubscriberOptIn;
}

export interface SubscriberRecord {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly status: SubscriberStatus;
  readonly listIds: readonly string[];
}

export interface CampaignRecord {
  readonly id: string;
  readonly name: string;
  readonly subject: string;
  readonly body: string;
  readonly contentType: CampaignContentType;
  readonly listIds: readonly string[];
  readonly status: CampaignStatus;
  readonly recipientCount: number;
  readonly sentAt: string | null;
}

export interface EmailCampaignsOutboxEvent {
  readonly topic: 'marketing.campaign.sent';
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, string | number | readonly string[]>>;
}

export interface EmailCampaignsActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface CreateCampaignInput {
  readonly name: string;
  readonly subject: string;
  readonly body: string;
  readonly contentType?: CampaignContentType;
  readonly listIds: readonly string[];
}

export interface UpsertSubscriberInput {
  readonly email: string;
  readonly name: string;
  readonly listIds: readonly string[];
  readonly status?: SubscriberStatus;
}

export interface CrmContactCreatedEvent {
  readonly idempotencyKey: string;
  readonly email: string;
  readonly name: string;
  readonly optedIn: boolean;
  readonly listId?: string;
}

export interface CrmContactIngestResult {
  readonly enrolled: boolean;
  readonly reason: 'enrolled' | 'not_opted_in' | 'suppressed' | 'already_enrolled';
  readonly subscriber: SubscriberRecord | null;
}

export interface EmailCampaignsTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'email-campaigns';
  readonly upstreamOss: 'knadh/listmonk';
  readonly syntheticOnly: true;
  readonly defaultListId: string;
  readonly lists: readonly SubscriberList[];
  readonly subscribers: readonly SubscriberRecord[];
  readonly campaigns: readonly CampaignRecord[];
}

export interface EmailCampaignsConfig {
  readonly mode: EmailCampaignsMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly defaultListId?: string;
  readonly fixture?: EmailCampaignsTwinFixture;
  readonly fixturePath?: string;
  readonly now?: () => string;
  readonly requestTimeoutMs?: number;
  readonly onOutboxEvent?: (ev: EmailCampaignsOutboxEvent) => void;
}

export interface EmailCampaignsPort {
  listLists(actor: EmailCampaignsActorContext): Promise<readonly SubscriberList[]>;
  listCampaigns(actor: EmailCampaignsActorContext): Promise<readonly CampaignRecord[]>;
  createCampaign(actor: EmailCampaignsActorContext, input: CreateCampaignInput, idempotencyKey: string): Promise<CampaignRecord>;
  sendCampaign(actor: EmailCampaignsActorContext, campaignId: string, idempotencyKey: string): Promise<CampaignRecord>;
  upsertSubscriber(actor: EmailCampaignsActorContext, input: UpsertSubscriberInput, idempotencyKey: string): Promise<SubscriberRecord>;
  unsubscribe(actor: EmailCampaignsActorContext, email: string): Promise<SubscriberRecord>;
  ingestCrmContactCreated(actor: EmailCampaignsActorContext, event: CrmContactCreatedEvent): Promise<CrmContactIngestResult>;
}

const DEFAULT_FIXTURE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'email-campaigns', 'fixture.json');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{4,80}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const SUB_STATUSES: readonly SubscriberStatus[] = ['enabled', 'unsubscribed', 'blocklisted'];
const LIST_TYPES: readonly SubscriberListType[] = ['public', 'private'];
const OPT_INS: readonly SubscriberOptIn[] = ['single', 'double'];
const CONTENT_TYPES: readonly CampaignContentType[] = ['plain', 'html'];
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const idStr = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const fingerprint = (parts: readonly unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function requireCap(actor: EmailCampaignsActorContext, cap: EmailCampaignsCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new EmailCampaignsAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function requireText(raw: string, field: string): string {
  const value = raw.trim();
  if (value.length === 0) throw new EmailCampaignsAdapterError('BAD_INPUT', `${field} must be non-empty.`);
  return value;
}

function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new EmailCampaignsAdapterError('BAD_INPUT', `invalid email "${raw}".`);
  return email;
}

function requireKey(key: string): string {
  if (!IDEM_KEY_RE.test(key)) throw new EmailCampaignsAdapterError('BAD_INPUT', 'idempotencyKey must be 4..80 of [A-Za-z0-9._:-].');
  return key;
}

function requireListIds(listIds: readonly string[]): string[] {
  const unique = [...new Set(listIds.map((id) => requireText(id, 'listId')))];
  if (unique.length === 0) throw new EmailCampaignsAdapterError('BAD_INPUT', 'listIds must include at least one list.');
  return unique;
}

function pickEnum<T extends string>(raw: unknown, allowed: readonly T[], field: string): T {
  const match = allowed.find((item) => item === raw);
  if (match === undefined) throw new EmailCampaignsAdapterError('BAD_INPUT', `invalid ${field}.`);
  return match;
}

function decodeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new EmailCampaignsAdapterError('BAD_INPUT', 'listIds must be an array.');
  return requireListIds(raw.map((item) => {
    const id = isRecord(item) ? idStr(item['id']) : idStr(item);
    return id;
  }));
}

function decodeList(raw: unknown): SubscriberList {
  if (!isRecord(raw)) throw new EmailCampaignsAdapterError('BAD_INPUT', 'invalid subscriber list.');
  const optInRaw = raw['optIn'] ?? raw['optin'];
  return {
    id: requireText(idStr(raw['id']), 'list.id'),
    name: requireText(str(raw['name']), 'list.name'),
    type: pickEnum(raw['type'], LIST_TYPES, 'list.type'),
    optIn: pickEnum(optInRaw, OPT_INS, 'list.optIn'),
  };
}

function decodeSubscriber(raw: unknown, syntheticOnly = false): SubscriberRecord {
  if (!isRecord(raw)) throw new EmailCampaignsAdapterError('BAD_INPUT', 'invalid subscriber.');
  const email = normalizeEmail(str(raw['email']));
  if (syntheticOnly && !email.endsWith('@example.com')) {
    throw new EmailCampaignsAdapterError('BAD_INPUT', `fixture subscriber "${email}" must use @example.com.`);
  }
  const listRaw = raw['listIds'] ?? raw['lists'];
  return {
    id: requireText(idStr(raw['id']), 'subscriber.id'),
    email,
    name: requireText(str(raw['name']), 'subscriber.name'),
    status: pickEnum(raw['status'], SUB_STATUSES, 'subscriber.status'),
    listIds: decodeIdList(listRaw),
  };
}

function decodeCampaign(raw: unknown): CampaignRecord {
  if (!isRecord(raw)) throw new EmailCampaignsAdapterError('BAD_INPUT', 'invalid campaign.');
  const statusRaw = raw['status'];
  const status: CampaignStatus = statusRaw === 'sent' || statusRaw === 'finished' || statusRaw === 'running'
    ? 'sent'
    : pickEnum(statusRaw, ['draft'] as const, 'campaign.status');
  const contentTypeRaw = raw['contentType'] ?? raw['content_type'];
  const listRaw = raw['listIds'] ?? raw['lists'];
  const countRaw = raw['recipientCount'] ?? raw['sent'];
  const recipientCount = typeof countRaw === 'number' && Number.isInteger(countRaw) && countRaw >= 0 ? countRaw : 0;
  const sentAtRaw = raw['sentAt'] ?? raw['send_at'];
  const sentAt = typeof sentAtRaw === 'string' && sentAtRaw.trim().length > 0 ? sentAtRaw : null;
  return {
    id: requireText(idStr(raw['id']), 'campaign.id'),
    name: requireText(str(raw['name']), 'campaign.name'),
    subject: requireText(str(raw['subject']), 'campaign.subject'),
    body: requireText(str(raw['body']), 'campaign.body'),
    contentType: pickEnum(contentTypeRaw, CONTENT_TYPES, 'campaign.contentType'),
    listIds: decodeIdList(listRaw),
    status,
    recipientCount,
    sentAt,
  };
}

function assertUnique(items: readonly string[], label: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item)) throw new EmailCampaignsAdapterError('BAD_INPUT', `duplicate ${label} "${item}".`);
    seen.add(item);
  }
}

/** Loads and validates the synthetic-only `siso.twin-fixture/1` fixture for `email-campaigns`. */
export function loadEmailCampaignsTwinFixture(fixturePath = DEFAULT_FIXTURE_PATH): EmailCampaignsTwinFixture {
  const raw = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(raw)) throw new EmailCampaignsAdapterError('BAD_INPUT', 'twin fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1') throw new EmailCampaignsAdapterError('BAD_INPUT', 'bad fixture schema.');
  if (raw['block'] !== EMAIL_CAMPAIGNS_BLOCK_ID) throw new EmailCampaignsAdapterError('BAD_INPUT', 'bad fixture block.');
  if (raw['upstreamOss'] !== 'knadh/listmonk') throw new EmailCampaignsAdapterError('BAD_INPUT', 'bad fixture upstreamOss.');
  if (raw['syntheticOnly'] !== true) throw new EmailCampaignsAdapterError('BAD_INPUT', 'fixture must set syntheticOnly=true.');
  if (!Array.isArray(raw['lists']) || !Array.isArray(raw['subscribers']) || !Array.isArray(raw['campaigns'])) {
    throw new EmailCampaignsAdapterError('BAD_INPUT', 'fixture requires lists, subscribers, and campaigns arrays.');
  }
  const lists = raw['lists'].map((item) => decodeList(item));
  const subscribers = raw['subscribers'].map((item) => decodeSubscriber(item, true));
  const campaigns = raw['campaigns'].map((item) => decodeCampaign(item));
  const defaultListId = requireText(str(raw['defaultListId']), 'defaultListId');
  assertUnique(lists.map((l) => l.id), 'list id');
  assertUnique(subscribers.map((s) => s.id), 'subscriber id');
  assertUnique(subscribers.map((s) => s.email), 'subscriber email');
  assertUnique(campaigns.map((c) => c.id), 'campaign id');
  if (!lists.some((l) => l.id === defaultListId)) {
    throw new EmailCampaignsAdapterError('BAD_INPUT', `defaultListId "${defaultListId}" is missing from lists.`);
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: EMAIL_CAMPAIGNS_BLOCK_ID,
    upstreamOss: 'knadh/listmonk',
    syntheticOnly: true,
    defaultListId,
    lists,
    subscribers,
    campaigns,
  };
}

function createIdemRunner<T>(): (key: string, fp: string, run: () => Promise<T>) => Promise<T> {
  const seen = new Map<string, { readonly fp: string; readonly value: T }>();
  return async (key, fp, run) => {
    const prior = seen.get(key);
    if (prior !== undefined) {
      if (prior.fp !== fp) {
        throw new EmailCampaignsAdapterError('IDEMPOTENCY_CONFLICT', `key "${key}" was already used with a different payload.`);
      }
      return prior.value;
    }
    const value = await run();
    seen.set(key, { fp, value });
    return value;
  };
}

function countEligibleRecipients(subscribers: readonly SubscriberRecord[], listIds: readonly string[]): number {
  const target = new Set(listIds);
  const emails = new Set<string>();
  for (const sub of subscribers) {
    if (sub.status === 'enabled' && sub.listIds.some((id) => target.has(id))) emails.add(sub.email);
  }
  return emails.size;
}

function sentOutboxEvent(campaign: CampaignRecord, idempotencyKey: string): EmailCampaignsOutboxEvent {
  return {
    topic: 'marketing.campaign.sent',
    idempotencyKey,
    payload: {
      campaignId: campaign.id,
      subject: campaign.subject,
      listIds: [...campaign.listIds],
      recipientCount: campaign.recipientCount,
    },
  };
}

function validateCampaignInput(input: CreateCampaignInput): {
  readonly name: string; readonly subject: string; readonly body: string;
  readonly contentType: CampaignContentType; readonly listIds: readonly string[];
} {
  return {
    name: requireText(input.name, 'name'),
    subject: requireText(input.subject, 'subject'),
    body: requireText(input.body, 'body'),
    contentType: pickEnum(input.contentType ?? 'plain', CONTENT_TYPES, 'contentType'),
    listIds: requireListIds(input.listIds),
  };
}

function validateSubscriberInput(input: UpsertSubscriberInput): {
  readonly email: string; readonly name: string; readonly listIds: readonly string[]; readonly status: SubscriberStatus;
} {
  return {
    email: normalizeEmail(input.email),
    name: requireText(input.name, 'name'),
    listIds: requireListIds(input.listIds),
    status: pickEnum(input.status ?? 'enabled', SUB_STATUSES, 'status'),
  };
}

function mergeListIds(existing: readonly string[], incoming: readonly string[]): string[] {
  return [...new Set([...existing, ...incoming])];
}

function resolveUpsertStatus(existing: SubscriberRecord | undefined, requested: SubscriberStatus): SubscriberStatus {
  if (existing !== undefined && existing.status !== 'enabled') return existing.status;
  return requested;
}

function makeIngest(
  defaultListId: string,
  findByEmail: (email: string) => Promise<SubscriberRecord | undefined>,
  save: (input: UpsertSubscriberInput, key: string) => Promise<SubscriberRecord>,
): (actor: EmailCampaignsActorContext, event: CrmContactCreatedEvent) => Promise<CrmContactIngestResult> {
  const idem = createIdemRunner<CrmContactIngestResult>();
  return async (actor, event) => {
    requireCap(actor, 'subscribers.write');
    const key = requireKey(event.idempotencyKey);
    const email = normalizeEmail(event.email);
    const name = requireText(event.name, 'name');
    const targetListId = requireText(event.listId ?? defaultListId, 'listId');
    return idem(key, fingerprint([email, name, event.optedIn, targetListId]), async () => {
      if (!event.optedIn) return { enrolled: false, reason: 'not_opted_in', subscriber: null };
      const existing = await findByEmail(email);
      if (existing !== undefined && existing.status !== 'enabled') {
        return { enrolled: false, reason: 'suppressed', subscriber: existing };
      }
      if (existing !== undefined && existing.listIds.includes(targetListId)) {
        return { enrolled: false, reason: 'already_enrolled', subscriber: existing };
      }
      const listIds = existing === undefined ? [targetListId] : mergeListIds(existing.listIds, [targetListId]);
      const subscriber = await save({ email, name, listIds, status: 'enabled' }, `crm:${key}`);
      return { enrolled: true, reason: 'enrolled', subscriber };
    });
  };
}

function validateLiveBaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim().length === 0) {
    throw new EmailCampaignsAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new EmailCampaignsAdapterError('MISCONFIGURED', `invalid liveBaseUrl "${raw}".`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new EmailCampaignsAdapterError('MISCONFIGURED', 'liveBaseUrl must use HTTPS (except localhost/127.0.0.1/[::1]).');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function mapHttpError(status: number, what: string): EmailCampaignsAdapterError {
  if (status === 401 || status === 403) return new EmailCampaignsAdapterError('DENIED', `${what} (HTTP ${status})`, status);
  if (status === 404) return new EmailCampaignsAdapterError('NOT_FOUND', `${what} (HTTP 404)`, status);
  if (status === 409) return new EmailCampaignsAdapterError('CONFLICT', `${what} (HTTP 409)`, status);
  if (status === 422) return new EmailCampaignsAdapterError('BAD_INPUT', `${what} (HTTP 422)`, status);
  if (status >= 300 && status < 400) return new EmailCampaignsAdapterError('UPSTREAM', `${what} redirected (HTTP ${status})`, status);
  return new EmailCampaignsAdapterError('UPSTREAM', `${what} (HTTP ${status})`, status);
}

function unwrapData(payload: unknown): unknown {
  return isRecord(payload) && 'data' in payload ? payload['data'] : payload;
}

function unwrapResults(payload: unknown): readonly unknown[] {
  const data = unwrapData(payload);
  if (Array.isArray(data)) return data;
  if (isRecord(data) && Array.isArray(data['results'])) return data['results'];
  throw new EmailCampaignsAdapterError('UPSTREAM', 'expected results array from listmonk API.');
}

/** Deterministic offline twin fixture adapter for `email-campaigns` (100% synthetic `@example.com` data). */
export function createEmailCampaignsTwin(
  cfg: Omit<EmailCampaignsConfig, 'mode' | 'liveBaseUrl' | 'apiTokenEnv' | 'requestTimeoutMs'> = {},
): EmailCampaignsPort {
  const fixture = cfg.fixture ?? loadEmailCampaignsTwinFixture(cfg.fixturePath);
  const defaultListId = cfg.defaultListId ?? fixture.defaultListId;
  const now = cfg.now ?? ((): string => new Date().toISOString());
  const lists = new Map<string, SubscriberList>(fixture.lists.map((l) => [l.id, l]));
  const subscribers = new Map<string, SubscriberRecord>(fixture.subscribers.map((s) => [s.email, s]));
  const campaigns = new Map<string, CampaignRecord>(fixture.campaigns.map((c) => [c.id, c]));
  const createIdem = createIdemRunner<CampaignRecord>();
  const sendIdem = createIdemRunner<CampaignRecord>();
  const subIdem = createIdemRunner<SubscriberRecord>();
  let nextCampSeq = campaigns.size + 1;
  let nextSubSeq = subscribers.size + 1;

  const ensureListsExist = (listIds: readonly string[]): void => {
    for (const id of listIds) {
      if (!lists.has(id)) throw new EmailCampaignsAdapterError('NOT_FOUND', `unknown subscriber list "${id}".`);
    }
  };

  const writeSubscriber = async (input: UpsertSubscriberInput, key: string): Promise<SubscriberRecord> => {
    const clean = validateSubscriberInput(input);
    return subIdem(key, fingerprint([clean.email, clean.name, clean.listIds, clean.status]), async () => {
      ensureListsExist(clean.listIds);
      const existing = subscribers.get(clean.email);
      const record: SubscriberRecord = existing === undefined
        ? { id: `sub-${nextSubSeq++}`, email: clean.email, name: clean.name, status: clean.status, listIds: clean.listIds }
        : {
          ...existing,
          name: clean.name,
          status: resolveUpsertStatus(existing, clean.status),
          listIds: mergeListIds(existing.listIds, clean.listIds),
        };
      subscribers.set(record.email, record);
      return record;
    });
  };

  return {
    async listLists(actor) {
      requireCap(actor, 'campaigns.read');
      return [...lists.values()];
    },
    async listCampaigns(actor) {
      requireCap(actor, 'campaigns.read');
      return [...campaigns.values()];
    },
    async createCampaign(actor, input, idempotencyKey) {
      requireCap(actor, 'campaigns.send');
      const key = requireKey(idempotencyKey);
      const clean = validateCampaignInput(input);
      return createIdem(key, fingerprint([clean.name, clean.subject, clean.body, clean.contentType, clean.listIds]), async () => {
        ensureListsExist(clean.listIds);
        const record: CampaignRecord = {
          id: `camp-${nextCampSeq++}`,
          name: clean.name,
          subject: clean.subject,
          body: clean.body,
          contentType: clean.contentType,
          listIds: clean.listIds,
          status: 'draft',
          recipientCount: 0,
          sentAt: null,
        };
        campaigns.set(record.id, record);
        return record;
      });
    },
    async sendCampaign(actor, campaignId, idempotencyKey) {
      requireCap(actor, 'campaigns.send');
      const id = requireText(campaignId, 'campaignId');
      const key = requireKey(idempotencyKey);
      return sendIdem(key, fingerprint([id]), async () => {
        const campaign = campaigns.get(id);
        if (campaign === undefined) throw new EmailCampaignsAdapterError('NOT_FOUND', `unknown campaign "${id}".`);
        if (campaign.status !== 'draft') throw new EmailCampaignsAdapterError('CONFLICT', `campaign "${id}" is already ${campaign.status}.`);
        const recipientCount = countEligibleRecipients([...subscribers.values()], campaign.listIds);
        if (recipientCount === 0) throw new EmailCampaignsAdapterError('CONFLICT', `campaign "${id}" has zero enabled subscribers.`);
        const sent: CampaignRecord = { ...campaign, status: 'sent', recipientCount, sentAt: now() };
        campaigns.set(id, sent);
        cfg.onOutboxEvent?.(sentOutboxEvent(sent, key));
        return sent;
      });
    },
    async upsertSubscriber(actor, input, idempotencyKey) {
      requireCap(actor, 'subscribers.write');
      return writeSubscriber(input, requireKey(idempotencyKey));
    },
    async unsubscribe(actor, email) {
      requireCap(actor, 'subscribers.write');
      const normalized = normalizeEmail(email);
      const existing = subscribers.get(normalized);
      if (existing === undefined) throw new EmailCampaignsAdapterError('NOT_FOUND', `unknown subscriber "${normalized}".`);
      const next: SubscriberRecord = { ...existing, status: 'unsubscribed' };
      subscribers.set(normalized, next);
      return next;
    },
    ingestCrmContactCreated: makeIngest(
      defaultListId,
      async (email) => subscribers.get(email),
      writeSubscriber,
    ),
  };
}

/** Unified adapter factory: flips seamlessly between offline twin and unmodified Listmonk HTTP API. */
export function createEmailCampaignsAdapter(cfg: EmailCampaignsConfig): EmailCampaignsPort {
  if (cfg.mode === 'twin') return createEmailCampaignsTwin(cfg);
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const defaultListId = cfg.defaultListId ?? 'list-newsletter';
  const timeoutMs = cfg.requestTimeoutMs ?? 5_000;
  const now = cfg.now ?? ((): string => new Date().toISOString());
  const token = cfg.apiTokenEnv === undefined ? '' : (process.env[cfg.apiTokenEnv] ?? '');
  const createIdem = createIdemRunner<CampaignRecord>();
  const sendIdem = createIdemRunner<CampaignRecord>();
  const subIdem = createIdemRunner<SubscriberRecord>();

  const headers = (): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token.length === 0 ? {} : { authorization: `token ${token}` }),
  });

  const requestJson = async (path: string, init: RequestInit, what: string): Promise<unknown> => {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: headers(),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw mapHttpError(res.status, what);
    }
    return parseJson(await res.text());
  };

  const findSubscriberByEmail = async (email: string): Promise<SubscriberRecord | undefined> => {
    const q = encodeURIComponent(`subscribers.email = '${email.replaceAll("'", "''")}'`);
    const payload = await requestJson(`/api/subscribers?query=${q}`, { method: 'GET' }, 'lookup subscriber failed');
    return unwrapResults(payload).map((item) => decodeSubscriber(item)).find((s) => s.email === email);
  };

  const writeSubscriber = async (input: UpsertSubscriberInput, key: string): Promise<SubscriberRecord> => {
    const clean = validateSubscriberInput(input);
    return subIdem(key, fingerprint([clean.email, clean.name, clean.listIds, clean.status]), async () => {
      const existing = await findSubscriberByEmail(clean.email);
      const status = resolveUpsertStatus(existing, clean.status);
      const listIds = existing === undefined ? clean.listIds : mergeListIds(existing.listIds, clean.listIds);
      const path = existing === undefined ? '/api/subscribers' : `/api/subscribers/${encodeURIComponent(existing.id)}`;
      const method = existing === undefined ? 'POST' : 'PUT';
      const payload = await requestJson(
        path,
        { method, body: JSON.stringify({ email: clean.email, name: clean.name, status, lists: listIds }) },
        'upsert subscriber failed',
      );
      return decodeSubscriber(unwrapData(payload));
    });
  };

  return {
    async listLists(actor) {
      requireCap(actor, 'campaigns.read');
      const payload = await requestJson('/api/lists', { method: 'GET' }, 'list subscriber lists failed');
      return unwrapResults(payload).map((item) => decodeList(item));
    },
    async listCampaigns(actor) {
      requireCap(actor, 'campaigns.read');
      const payload = await requestJson('/api/campaigns', { method: 'GET' }, 'list campaigns failed');
      return unwrapResults(payload).map((item) => decodeCampaign(item));
    },
    async createCampaign(actor, input, idempotencyKey) {
      requireCap(actor, 'campaigns.send');
      const key = requireKey(idempotencyKey);
      const clean = validateCampaignInput(input);
      return createIdem(key, fingerprint([clean.name, clean.subject, clean.body, clean.contentType, clean.listIds]), async () => {
        const body = JSON.stringify({
          name: clean.name,
          subject: clean.subject,
          lists: clean.listIds,
          type: 'regular',
          content_type: clean.contentType,
          body: clean.body,
        });
        const payload = await requestJson('/api/campaigns', { method: 'POST', body }, 'create campaign failed');
        return decodeCampaign(unwrapData(payload));
      });
    },
    async sendCampaign(actor, campaignId, idempotencyKey) {
      requireCap(actor, 'campaigns.send');
      const id = requireText(campaignId, 'campaignId');
      const key = requireKey(idempotencyKey);
      return sendIdem(key, fingerprint([id]), async () => {
        const campPayload = await requestJson(`/api/campaigns/${encodeURIComponent(id)}`, { method: 'GET' }, 'get campaign failed');
        const campaign = decodeCampaign(unwrapData(campPayload));
        if (campaign.status !== 'draft') throw new EmailCampaignsAdapterError('CONFLICT', `campaign "${id}" is already ${campaign.status}.`);
        const subsPayload = await requestJson('/api/subscribers?per_page=all', { method: 'GET' }, 'list subscribers failed');
        const recipientCount = countEligibleRecipients(unwrapResults(subsPayload).map((item) => decodeSubscriber(item)), campaign.listIds);
        if (recipientCount === 0) throw new EmailCampaignsAdapterError('CONFLICT', `campaign "${id}" has zero enabled subscribers.`);
        const statusPayload = await requestJson(
          `/api/campaigns/${encodeURIComponent(id)}/status`,
          { method: 'PUT', body: JSON.stringify({ status: 'running' }) },
          'send campaign failed',
        );
        const updated = decodeCampaign(unwrapData(statusPayload));
        const sent: CampaignRecord = { ...updated, status: 'sent', recipientCount, sentAt: updated.sentAt ?? now() };
        cfg.onOutboxEvent?.(sentOutboxEvent(sent, key));
        return sent;
      });
    },
    async upsertSubscriber(actor, input, idempotencyKey) {
      requireCap(actor, 'subscribers.write');
      return writeSubscriber(input, requireKey(idempotencyKey));
    },
    async unsubscribe(actor, email) {
      requireCap(actor, 'subscribers.write');
      const normalized = normalizeEmail(email);
      const existing = await findSubscriberByEmail(normalized);
      if (existing === undefined) throw new EmailCampaignsAdapterError('NOT_FOUND', `unknown subscriber "${normalized}".`);
      const payload = await requestJson(
        `/api/subscribers/${encodeURIComponent(existing.id)}`,
        {
          method: 'PUT',
          body: JSON.stringify({ email: existing.email, name: existing.name, status: 'blocklisted', lists: existing.listIds }),
        },
        'unsubscribe subscriber failed',
      );
      return decodeSubscriber(unwrapData(payload));
    },
    ingestCrmContactCreated: makeIngest(defaultListId, findSubscriberByEmail, writeSubscriber),
  };
}
