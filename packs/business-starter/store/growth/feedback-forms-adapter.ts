// Reference OSS Adapter: `feedback-forms` (Formbricks AGPL-3.0 unmodified container service) with twin -> live switch.
// Capabilities: surveys.read, surveys.write. Emits: forms.response.submitted.
// Consumes: booking.appointment.booked, commerce.order.paid. Money: none (touchesMoney=false, ledgerSync=none).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../../../../packages/contract/contract.api.ts';

export type AdapterMode = 'twin' | 'live';
export type FeedbackCapability = 'surveys.read' | 'surveys.write';
export type SurveyStatus = 'draft' | 'inProgress' | 'completed';
export type TriggerTopic = 'booking.appointment.booked' | 'commerce.order.paid';
export type NpsBucket = 'promoter' | 'passive' | 'detractor';
export type FeedbackErrorCode =
  | 'DENIED'
  | 'NOT_FOUND'
  | 'BAD_INPUT'
  | 'INVALID_STATE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'UPSTREAM'
  | 'MISCONFIGURED';

export class FeedbackFormsError extends Error {
  readonly code: FeedbackErrorCode;
  constructor(code: FeedbackErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'FeedbackFormsError';
    this.code = code;
  }
}

export interface Survey {
  readonly id: string;
  readonly title: string;
  readonly status: SurveyStatus;
  readonly triggerTopic: TriggerTopic;
  readonly prompt: string;
  readonly createdAt: string;
}

export interface SurveyResponse {
  readonly id: string;
  readonly surveyId: string;
  readonly respondentRef: string;
  readonly npsRating: number;
  readonly comment: string;
  readonly triggerEventId: string | null;
  readonly createdAt: string;
}

export interface SurveyInvite {
  readonly id: string;
  readonly surveyId: string;
  readonly triggerTopic: TriggerTopic;
  readonly triggerEventId: string;
  readonly recipientRef: string;
  readonly queuedAt: string;
}

export interface NpsSummary {
  readonly surveyId: string;
  readonly total: number;
  readonly promoters: number;
  readonly passives: number;
  readonly detractors: number;
  readonly promoterPct: number;
  readonly passivePct: number;
  readonly detractorPct: number;
  readonly npsScore: number;
}

export interface FeedbackOutboxEvent {
  readonly topic: 'forms.response.submitted';
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, string | number | null>>;
}

export interface ActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface CreateSurveyInput {
  readonly title: string;
  readonly prompt: string;
  readonly triggerTopic: TriggerTopic;
  readonly status?: SurveyStatus;
}

export interface SubmitResponseInput {
  readonly surveyId: string;
  readonly respondentRef: string;
  readonly npsRating: number;
  readonly comment?: string;
  readonly triggerEventId?: string;
}

export interface TriggerEventInput {
  readonly topic: TriggerTopic;
  readonly eventId: string;
  readonly recipientRef: string;
}

export interface FeedbackFormsTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'feedback-forms';
  readonly syntheticOnly: true;
  readonly upstreamOss: 'formbricks/formbricks';
  readonly surveys: readonly Survey[];
  readonly responses: readonly SurveyResponse[];
}

export interface FeedbackFormsConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly fixture?: FeedbackFormsTwinFixture;
  readonly timeoutMs?: number;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: FeedbackOutboxEvent) => void;
}

export interface FeedbackFormsPort {
  listSurveys(actor: ActorContext): Promise<readonly Survey[]>;
  getSurvey(actor: ActorContext, surveyId: string): Promise<Survey>;
  createSurvey(actor: ActorContext, input: CreateSurveyInput, idempotencyKey: string): Promise<Survey>;
  submitResponse(actor: ActorContext, input: SubmitResponseInput, idempotencyKey: string): Promise<SurveyResponse>;
  listResponses(actor: ActorContext, surveyId: string): Promise<readonly SurveyResponse[]>;
  computeNpsSummary(actor: ActorContext, surveyId: string): Promise<NpsSummary>;
  ingestTriggerEvent(actor: ActorContext, event: TriggerEventInput): Promise<SurveyInvite>;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_CLOCK = (): string => '2026-12-10T14:00:00Z';
const MAX_KEY_CHARS = 80;
const SURVEY_STATUSES: readonly SurveyStatus[] = ['draft', 'inProgress', 'completed'];
const TRIGGER_TOPICS: readonly TriggerTopic[] = ['booking.appointment.booked', 'commerce.order.paid'];
const DEFAULT_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'feedback-forms', 'fixture.json',
);

export const DEFAULT_FEEDBACK_FIXTURE: FeedbackFormsTwinFixture = {
  schema: 'siso.twin-fixture/1',
  block: 'feedback-forms',
  syntheticOnly: true,
  upstreamOss: 'formbricks/formbricks',
  surveys: [
    {
      id: 'survey-post-booking',
      title: 'Post-Visit Satisfaction',
      status: 'inProgress',
      triggerTopic: 'booking.appointment.booked',
      prompt: 'How likely are you to recommend our service after your visit?',
      createdAt: '2026-12-10T09:00:00Z',
    },
    {
      id: 'survey-post-order',
      title: 'Post-Order NPS Check',
      status: 'inProgress',
      triggerTopic: 'commerce.order.paid',
      prompt: 'How likely are you to recommend us based on your recent order?',
      createdAt: '2026-12-10T09:05:00Z',
    },
  ],
  responses: [
    {
      id: 'resp-syn-101',
      surveyId: 'survey-post-booking',
      respondentRef: 'contact-syn-01',
      npsRating: 10,
      comment: 'Fast check-in and clear explanation.',
      triggerEventId: 'evt-booking-001',
      createdAt: '2026-12-10T11:00:00Z',
    },
    {
      id: 'resp-syn-102',
      surveyId: 'survey-post-booking',
      respondentRef: 'contact-syn-02',
      npsRating: 7,
      comment: 'Good overall, waiting room was warm.',
      triggerEventId: 'evt-booking-002',
      createdAt: '2026-12-10T12:15:00Z',
    },
    {
      id: 'resp-syn-103',
      surveyId: 'survey-post-order',
      respondentRef: 'contact-syn-03',
      npsRating: 4,
      comment: 'Package arrived later than expected.',
      triggerEventId: 'evt-order-001',
      createdAt: '2026-12-10T13:30:00Z',
    },
  ],
};

// ---- pure validators & exact integer NPS math ----

function requireCap(actor: ActorContext, cap: FeedbackCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new FeedbackFormsError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function requireText(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new FeedbackFormsError('BAD_INPUT', `${label} must be non-empty.`);
  }
  return trimmed;
}

function checkKey(key: string): string {
  const trimmed = requireText(key, 'idempotencyKey');
  if (trimmed.length > MAX_KEY_CHARS) {
    throw new FeedbackFormsError('BAD_INPUT', `idempotencyKey must be <= ${MAX_KEY_CHARS} characters.`);
  }
  return trimmed;
}

function checkStatus(value: unknown): SurveyStatus {
  const found = SURVEY_STATUSES.find((s) => s === value);
  if (found === undefined) {
    throw new FeedbackFormsError('BAD_INPUT', 'invalid survey status.');
  }
  return found;
}

function checkTopic(value: unknown): TriggerTopic {
  const found = TRIGGER_TOPICS.find((t) => t === value);
  if (found === undefined) {
    throw new FeedbackFormsError('BAD_INPUT', 'unsupported triggerTopic.');
  }
  return found;
}

export function classifyNpsRating(rating: number): NpsBucket {
  if (!Number.isInteger(rating) || rating < 0 || rating > 10) {
    throw new FeedbackFormsError('BAD_INPUT', `NPS rating must be an integer 0..10 (got ${rating}).`);
  }
  if (rating >= 9) return 'promoter';
  if (rating >= 7) return 'passive';
  return 'detractor';
}

function intPct(count: number, total: number): number {
  return total === 0 ? 0 : Number((BigInt(count) * 100n) / BigInt(total));
}

export function summarizeNps(surveyId: string, responses: readonly SurveyResponse[]): NpsSummary {
  let promoters = 0;
  let passives = 0;
  let detractors = 0;
  for (const resp of responses) {
    const bucket = classifyNpsRating(resp.npsRating);
    if (bucket === 'promoter') promoters += 1;
    else if (bucket === 'passive') passives += 1;
    else detractors += 1;
  }
  const total = responses.length;
  const promoterPct = intPct(promoters, total);
  const passivePct = intPct(passives, total);
  const detractorPct = intPct(detractors, total);
  return {
    surveyId,
    total,
    promoters,
    passives,
    detractors,
    promoterPct,
    passivePct,
    detractorPct,
    npsScore: promoterPct - detractorPct,
  };
}

function digestParts(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function strField(rec: Readonly<Record<string, unknown>>, key: string): string {
  const val = rec[key];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new FeedbackFormsError('BAD_INPUT', `invalid field "${key}".`);
  }
  return val;
}

function decodeSurvey(raw: unknown): Survey {
  if (!isRecord(raw)) throw new FeedbackFormsError('BAD_INPUT', 'survey must be an object.');
  return {
    id: strField(raw, 'id'),
    title: strField(raw, 'title'),
    status: checkStatus(raw['status']),
    triggerTopic: checkTopic(raw['triggerTopic']),
    prompt: strField(raw, 'prompt'),
    createdAt: strField(raw, 'createdAt'),
  };
}

function decodeResponse(raw: unknown): SurveyResponse {
  if (!isRecord(raw)) throw new FeedbackFormsError('BAD_INPUT', 'survey_response must be an object.');
  const rating = raw['npsRating'];
  if (typeof rating !== 'number') throw new FeedbackFormsError('BAD_INPUT', 'npsRating must be a number.');
  classifyNpsRating(rating);
  const comment = raw['comment'];
  const triggerEventId = raw['triggerEventId'];
  if (comment !== undefined && typeof comment !== 'string') {
    throw new FeedbackFormsError('BAD_INPUT', 'comment must be a string.');
  }
  if (triggerEventId !== null && triggerEventId !== undefined && typeof triggerEventId !== 'string') {
    throw new FeedbackFormsError('BAD_INPUT', 'triggerEventId must be a string or null.');
  }
  return {
    id: strField(raw, 'id'),
    surveyId: strField(raw, 'surveyId'),
    respondentRef: strField(raw, 'respondentRef'),
    npsRating: rating,
    comment: comment ?? '',
    triggerEventId: triggerEventId ?? null,
    createdAt: strField(raw, 'createdAt'),
  };
}

export function loadFeedbackFormsTwinFixture(fixturePath = DEFAULT_FIXTURE_PATH): FeedbackFormsTwinFixture {
  const doc = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(doc)) throw new FeedbackFormsError('BAD_INPUT', 'fixture must be a JSON object.');
  if (doc['schema'] !== 'siso.twin-fixture/1' || doc['block'] !== 'feedback-forms') {
    throw new FeedbackFormsError('BAD_INPUT', 'fixture schema or block mismatch.');
  }
  if (doc['syntheticOnly'] !== true || doc['upstreamOss'] !== 'formbricks/formbricks') {
    throw new FeedbackFormsError('BAD_INPUT', 'fixture must be syntheticOnly for formbricks/formbricks.');
  }
  if (!Array.isArray(doc['surveys']) || !Array.isArray(doc['responses'])) {
    throw new FeedbackFormsError('BAD_INPUT', 'fixture must contain surveys and responses arrays.');
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'feedback-forms',
    syntheticOnly: true,
    upstreamOss: 'formbricks/formbricks',
    surveys: doc['surveys'].map(decodeSurvey),
    responses: doc['responses'].map(decodeResponse),
  };
}

interface IdempEntry<T> {
  readonly fingerprint: string;
  readonly value: T;
}

function lookupIdemp<T>(map: Map<string, IdempEntry<T>>, key: string, fingerprint: string, label: string): T | null {
  const prior = map.get(key);
  if (prior === undefined) return null;
  if (prior.fingerprint !== fingerprint) {
    throw new FeedbackFormsError('IDEMPOTENCY_CONFLICT', `${label} key "${key}" reused with different payload.`);
  }
  return prior.value;
}

function emitResponseSubmitted(
  onOutboxEvent: FeedbackFormsConfig['onOutboxEvent'],
  idempotencyKey: string,
  response: SurveyResponse,
): void {
  const bucket = classifyNpsRating(response.npsRating);
  onOutboxEvent?.({
    topic: 'forms.response.submitted',
    idempotencyKey,
    payload: {
      responseId: response.id,
      surveyId: response.surveyId,
      npsRating: response.npsRating,
      bucket,
      respondentRef: response.respondentRef,
      triggerEventId: response.triggerEventId,
    },
  });
}

function queueInvite(
  invites: Map<string, IdempEntry<SurveyInvite>>,
  surveys: readonly Survey[],
  event: TriggerEventInput,
  now: () => string,
): SurveyInvite {
  const topic = checkTopic(event.topic);
  const eventId = requireText(event.eventId, 'eventId');
  const recipientRef = requireText(event.recipientRef, 'recipientRef');
  const dedupeKey = `${topic}:${eventId}`;
  const fp = digestParts([topic, eventId, recipientRef]);
  const replay = lookupIdemp(invites, dedupeKey, fp, 'trigger');
  if (replay !== null) return replay;
  const survey = surveys.find((s) => s.status === 'inProgress' && s.triggerTopic === topic);
  if (survey === undefined) {
    throw new FeedbackFormsError('NOT_FOUND', `no active survey for trigger "${topic}".`);
  }
  const invite: SurveyInvite = {
    id: `invite-${eventId}`,
    surveyId: survey.id,
    triggerTopic: topic,
    triggerEventId: eventId,
    recipientRef,
    queuedAt: now(),
  };
  invites.set(dedupeKey, { fingerprint: fp, value: invite });
  return invite;
}

// ---- deterministic offline twin ----

export function createFeedbackFormsTwin(cfg: Omit<FeedbackFormsConfig, 'mode'> = {}): FeedbackFormsPort {
  const fixture = cfg.fixture ?? DEFAULT_FEEDBACK_FIXTURE;
  const now = cfg.now ?? DEFAULT_CLOCK;
  const surveys = new Map<string, Survey>(fixture.surveys.map((s) => [s.id, s]));
  const responses: SurveyResponse[] = [...fixture.responses];
  const seenSurveys = new Map<string, IdempEntry<Survey>>();
  const seenResponses = new Map<string, IdempEntry<SurveyResponse>>();
  const seenInvites = new Map<string, IdempEntry<SurveyInvite>>();

  return {
    async listSurveys(actor) {
      requireCap(actor, 'surveys.read');
      return [...surveys.values()];
    },
    async getSurvey(actor, surveyId) {
      requireCap(actor, 'surveys.read');
      const survey = surveys.get(surveyId);
      if (survey === undefined) throw new FeedbackFormsError('NOT_FOUND', `survey "${surveyId}" not found.`);
      return survey;
    },
    async createSurvey(actor, input, idempotencyKey) {
      requireCap(actor, 'surveys.write');
      const key = checkKey(idempotencyKey);
      const title = requireText(input.title, 'title');
      const prompt = requireText(input.prompt, 'prompt');
      const triggerTopic = checkTopic(input.triggerTopic);
      const status = checkStatus(input.status ?? 'inProgress');
      const fp = digestParts([title, prompt, triggerTopic, status]);
      const replay = lookupIdemp(seenSurveys, key, fp, 'survey');
      if (replay !== null) return replay;
      const survey: Survey = {
        id: `survey-${surveys.size + 1}`,
        title,
        status,
        triggerTopic,
        prompt,
        createdAt: now(),
      };
      surveys.set(survey.id, survey);
      seenSurveys.set(key, { fingerprint: fp, value: survey });
      return survey;
    },
    async submitResponse(actor, input, idempotencyKey) {
      requireCap(actor, 'surveys.write');
      const key = checkKey(idempotencyKey);
      const surveyId = requireText(input.surveyId, 'surveyId');
      const respondentRef = requireText(input.respondentRef, 'respondentRef');
      classifyNpsRating(input.npsRating);
      const comment = input.comment ?? '';
      const triggerEventId = input.triggerEventId ?? null;
      const fp = digestParts([surveyId, respondentRef, String(input.npsRating), comment, triggerEventId ?? '']);
      const replay = lookupIdemp(seenResponses, key, fp, 'response');
      if (replay !== null) return replay;
      const survey = surveys.get(surveyId);
      if (survey === undefined) throw new FeedbackFormsError('NOT_FOUND', `survey "${surveyId}" not found.`);
      if (survey.status !== 'inProgress') {
        throw new FeedbackFormsError('INVALID_STATE', `survey "${surveyId}" is "${survey.status}" and rejects responses.`);
      }
      const response: SurveyResponse = {
        id: `resp-${responses.length + 1}`,
        surveyId,
        respondentRef,
        npsRating: input.npsRating,
        comment,
        triggerEventId,
        createdAt: now(),
      };
      responses.push(response);
      seenResponses.set(key, { fingerprint: fp, value: response });
      emitResponseSubmitted(cfg.onOutboxEvent, key, response);
      return response;
    },
    async listResponses(actor, surveyId) {
      requireCap(actor, 'surveys.read');
      if (!surveys.has(surveyId)) throw new FeedbackFormsError('NOT_FOUND', `survey "${surveyId}" not found.`);
      return responses.filter((r) => r.surveyId === surveyId);
    },
    async computeNpsSummary(actor, surveyId) {
      requireCap(actor, 'surveys.read');
      if (!surveys.has(surveyId)) throw new FeedbackFormsError('NOT_FOUND', `survey "${surveyId}" not found.`);
      return summarizeNps(surveyId, responses.filter((r) => r.surveyId === surveyId));
    },
    async ingestTriggerEvent(actor, event) {
      requireCap(actor, 'surveys.write');
      return queueInvite(seenInvites, [...surveys.values()], event, now);
    },
  };
}

// ---- live Formbricks REST HTTP adapter ----

function validateLiveBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FeedbackFormsError('MISCONFIGURED', `invalid liveBaseUrl "${raw}".`);
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new FeedbackFormsError('MISCONFIGURED', 'liveBaseUrl must use HTTPS (plain HTTP allowed only for loopback).');
  }
  return raw.replace(/\/+$/, '');
}

function statusError(status: number, what: string): FeedbackFormsError {
  const msg = `${what} (HTTP ${status})`;
  switch (status) {
    case 401:
    case 403:
      return new FeedbackFormsError('DENIED', msg);
    case 404:
      return new FeedbackFormsError('NOT_FOUND', msg);
    case 409:
      return new FeedbackFormsError('IDEMPOTENCY_CONFLICT', msg);
    case 422:
      return new FeedbackFormsError('BAD_INPUT', msg);
    default:
      return new FeedbackFormsError('UPSTREAM', msg);
  }
}

function unwrapData(raw: unknown): unknown {
  return isRecord(raw) && 'data' in raw ? raw['data'] : raw;
}

function resolveApiToken(apiTokenEnv: string | undefined): string {
  if (apiTokenEnv === undefined) return '';
  const value = process.env[apiTokenEnv];
  if (value === undefined || value === '') {
    throw new FeedbackFormsError('MISCONFIGURED', `environment variable "${apiTokenEnv}" is unset or empty.`);
  }
  return value;
}

export function createFeedbackFormsAdapter(cfg: FeedbackFormsConfig): FeedbackFormsPort {
  if (cfg.mode === 'twin') return createFeedbackFormsTwin(cfg);
  if (cfg.liveBaseUrl === undefined) {
    throw new FeedbackFormsError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  }
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const token = resolveApiToken(cfg.apiTokenEnv);
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = cfg.now ?? DEFAULT_CLOCK;
  const seenSurveys = new Map<string, IdempEntry<Survey>>();
  const seenResponses = new Map<string, IdempEntry<SurveyResponse>>();
  const seenInvites = new Map<string, IdempEntry<SurveyInvite>>();

  const headers = (extra?: Readonly<Record<string, string>>): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token === '' ? {} : { 'x-api-key': token }),
    ...extra,
  });

  const readData = async (res: Response, what: string): Promise<unknown> => {
    if (!res.ok) {
      await res.body?.cancel();
      throw statusError(res.status, what);
    }
    return unwrapData(parseJson(await res.text()));
  };

  const fetchSurveyList = async (): Promise<readonly Survey[]> => {
    const res = await fetch(`${base}/api/v1/management/surveys`, {
      headers: headers(),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await readData(res, 'failed listing surveys');
    if (!Array.isArray(data)) throw new FeedbackFormsError('UPSTREAM', 'expected surveys array.');
    return data.map(decodeSurvey);
  };

  const fetchSurveyById = async (surveyId: string): Promise<Survey> => {
    const res = await fetch(`${base}/api/v1/management/surveys/${encodeURIComponent(surveyId)}`, {
      headers: headers(),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return decodeSurvey(await readData(res, `failed fetching survey "${surveyId}"`));
  };

  const fetchResponseList = async (surveyId: string): Promise<readonly SurveyResponse[]> => {
    const res = await fetch(`${base}/api/v1/management/responses?surveyId=${encodeURIComponent(surveyId)}`, {
      headers: headers(),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await readData(res, `failed listing responses for "${surveyId}"`);
    if (!Array.isArray(data)) throw new FeedbackFormsError('UPSTREAM', 'expected responses array.');
    return data.map(decodeResponse);
  };

  return {
    async listSurveys(actor) {
      requireCap(actor, 'surveys.read');
      return fetchSurveyList();
    },
    async getSurvey(actor, surveyId) {
      requireCap(actor, 'surveys.read');
      return fetchSurveyById(surveyId);
    },
    async createSurvey(actor, input, idempotencyKey) {
      requireCap(actor, 'surveys.write');
      const key = checkKey(idempotencyKey);
      const title = requireText(input.title, 'title');
      const prompt = requireText(input.prompt, 'prompt');
      const triggerTopic = checkTopic(input.triggerTopic);
      const status = checkStatus(input.status ?? 'inProgress');
      const fp = digestParts([title, prompt, triggerTopic, status]);
      const replay = lookupIdemp(seenSurveys, key, fp, 'survey');
      if (replay !== null) return replay;
      const res = await fetch(`${base}/api/v1/management/surveys`, {
        method: 'POST',
        headers: headers({ 'idempotency-key': key }),
        body: JSON.stringify({ title, prompt, triggerTopic, status }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const survey = decodeSurvey(await readData(res, 'failed creating survey'));
      seenSurveys.set(key, { fingerprint: fp, value: survey });
      return survey;
    },
    async submitResponse(actor, input, idempotencyKey) {
      requireCap(actor, 'surveys.write');
      const key = checkKey(idempotencyKey);
      const surveyId = requireText(input.surveyId, 'surveyId');
      const respondentRef = requireText(input.respondentRef, 'respondentRef');
      classifyNpsRating(input.npsRating);
      const comment = input.comment ?? '';
      const triggerEventId = input.triggerEventId ?? null;
      const fp = digestParts([surveyId, respondentRef, String(input.npsRating), comment, triggerEventId ?? '']);
      const replay = lookupIdemp(seenResponses, key, fp, 'response');
      if (replay !== null) return replay;
      const survey = await fetchSurveyById(surveyId);
      if (survey.status !== 'inProgress') {
        throw new FeedbackFormsError('INVALID_STATE', `survey "${surveyId}" is "${survey.status}" and rejects responses.`);
      }
      const res = await fetch(`${base}/api/v1/management/responses`, {
        method: 'POST',
        headers: headers({ 'idempotency-key': key }),
        body: JSON.stringify({ surveyId, respondentRef, npsRating: input.npsRating, comment, triggerEventId }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const response = decodeResponse(await readData(res, 'failed submitting response'));
      seenResponses.set(key, { fingerprint: fp, value: response });
      emitResponseSubmitted(cfg.onOutboxEvent, key, response);
      return response;
    },
    async listResponses(actor, surveyId) {
      requireCap(actor, 'surveys.read');
      return fetchResponseList(surveyId);
    },
    async computeNpsSummary(actor, surveyId) {
      requireCap(actor, 'surveys.read');
      return summarizeNps(surveyId, await fetchResponseList(surveyId));
    },
    async ingestTriggerEvent(actor, event) {
      requireCap(actor, 'surveys.write');
      return queueInvite(seenInvites, await fetchSurveyList(), event, now);
    },
  };
}
