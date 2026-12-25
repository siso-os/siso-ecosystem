// Reference OSS Adapter: `stream-relay` (bluenviron/mediamtx MIT static binary) with twin -> live Control API v3 switch.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSecrets, isRecord, parseJson, sha256 } from '../../../../packages/contract/contract.api.ts';
import type { ActorContext, AdapterMode } from '../index.ts';

export type StreamProtocol = 'rtmp' | 'srt' | 'webrtc';
export type StreamRelayCapability = 'streams.read' | 'streams.publish';
export type StreamRelayErrorCode =
  | 'DENIED' | 'NOT_FOUND' | 'CONFLICT' | 'BAD_INPUT' | 'IDEMPOTENCY_CONFLICT' | 'SECRET_LEAK' | 'MISCONFIGURED' | 'UPSTREAM';
export type StreamRelayOutboxTopic = 'stream.publish.started' | 'stream.publish.stopped';

export interface ActivePublisher {
  readonly publisherId: string;
  readonly protocol: StreamProtocol;
  readonly startedAt: string;
  readonly idempotencyKey: string;
}

export interface RestreamTarget {
  readonly id: string;
  readonly protocol: StreamProtocol;
  readonly endpoint: string;
  readonly hasCredentials: boolean;
}

export interface StreamPath {
  readonly name: string;
  readonly sourceProtocol: StreamProtocol;
  readonly ready: boolean;
  readonly publisher: ActivePublisher | null;
  readonly restreamTargets: readonly RestreamTarget[];
  readonly maxReaders: number;
  readonly tracks: readonly string[];
}

export interface CreateStreamPathInput {
  readonly name: string;
  readonly sourceProtocol?: StreamProtocol;
  readonly maxReaders?: number;
}

export interface StartPublishInput {
  readonly path: string;
  readonly publisherId: string;
  readonly protocol: StreamProtocol;
  readonly idempotencyKey: string;
  readonly streamKey?: string;
  readonly srtPassphrase?: string;
}

export interface StopPublishInput {
  readonly path: string;
  readonly publisherId: string;
  readonly idempotencyKey: string;
}

export interface AddRestreamTargetInput {
  readonly path: string;
  readonly id: string;
  readonly protocol: StreamProtocol;
  readonly endpoint: string;
  readonly streamKey?: string;
  readonly srtPassphrase?: string;
}

export interface RemoveRestreamTargetInput {
  readonly path: string;
  readonly targetId: string;
}

export interface StreamRelayOutboxEvent {
  readonly topic: StreamRelayOutboxTopic;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface StreamRelayTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'stream-relay';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly upstream: string;
  readonly paths: readonly StreamPath[];
}

export interface StreamRelayConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly fixturePath?: string;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: StreamRelayOutboxEvent) => void;
}

export interface StreamRelayPort {
  listPaths(actor: ActorContext): Promise<readonly StreamPath[]>;
  getPath(actor: ActorContext, name: string): Promise<StreamPath>;
  createPath(actor: ActorContext, input: CreateStreamPathInput): Promise<StreamPath>;
  deletePath(actor: ActorContext, name: string): Promise<void>;
  startPublish(actor: ActorContext, input: StartPublishInput): Promise<StreamPath>;
  stopPublish(actor: ActorContext, input: StopPublishInput): Promise<StreamPath>;
  addRestreamTarget(actor: ActorContext, input: AddRestreamTargetInput): Promise<StreamPath>;
  removeRestreamTarget(actor: ActorContext, input: RemoveRestreamTargetInput): Promise<StreamPath>;
}

export class StreamRelayAdapterError extends Error {
  readonly code: StreamRelayErrorCode;
  constructor(code: StreamRelayErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'StreamRelayAdapterError';
    this.code = code;
  }
}

export const DEFAULT_STREAM_RELAY_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'stream-relay', 'fixture.json',
);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_READERS = 100;
const DEFAULT_TWIN_NOW = '2026-12-25T09:00:00Z';
const PATH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const INLINE_SECRET_RE = /(passphrase|stream_?key|token|secret|password)=([^&\s"']+)/gi;
const SENSITIVE_QUERY_KEYS = new Set(['passphrase', 'streamkey', 'stream_key', 'key', 'token', 'secret', 'password', 'auth']);
const REDACTED = '[REDACTED]';

function requireCap(actor: ActorContext, cap: StreamRelayCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new StreamRelayAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function assertCleanText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StreamRelayAdapterError('BAD_INPUT', `${label} must be a non-empty string.`);
  }
  return value.trim();
}

export function validateStreamPathName(name: unknown): string {
  if (typeof name !== 'string' || !PATH_NAME_RE.test(name) || name.includes('..')) {
    throw new StreamRelayAdapterError('BAD_INPUT', 'stream path name must be 1..64 safe characters with no traversal or whitespace.');
  }
  return name;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new StreamRelayAdapterError('BAD_INPUT', `${label} must be 1..128 chars of [A-Za-z0-9._:-].`);
  }
  return value;
}

function requireProtocol(value: unknown, label: string): StreamProtocol {
  if (value !== 'rtmp' && value !== 'srt' && value !== 'webrtc') {
    throw new StreamRelayAdapterError('BAD_INPUT', `${label} must be "rtmp", "srt", or "webrtc".`);
  }
  return value;
}

function requireMaxReaders(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new StreamRelayAdapterError('BAD_INPUT', `${label} must be a positive safe integer.`);
  }
  return value;
}

function requireUtcIso(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UTC_ISO_RE.test(value) || Number.isNaN(Date.parse(value))) {
    throw new StreamRelayAdapterError('BAD_INPUT', `${label} must be a valid UTC ISO-8601 timestamp.`);
  }
  return value;
}

function hasSpaceOrControl(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateOptionalSecret(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0 || hasSpaceOrControl(value)) {
    throw new StreamRelayAdapterError('BAD_INPUT', `${label} must be non-empty with no whitespace or control characters.`);
  }
  return value;
}

function redactText(text: string, extraSecrets: readonly string[]): string {
  let out = text;
  for (const s of extraSecrets) {
    if (s.length > 0) out = out.replaceAll(s, REDACTED);
  }
  out = out.replace(INLINE_SECRET_RE, `$1=${REDACTED}`);
  for (const hit of findSecrets(out)) {
    out = out.replaceAll(hit.match, REDACTED);
  }
  return out;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function validateLiveBaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === '') {
    throw new StreamRelayAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new StreamRelayAdapterError('MISCONFIGURED', 'liveBaseUrl must be a valid URL.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new StreamRelayAdapterError('SECRET_LEAK', 'liveBaseUrl must not embed credentials.');
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new StreamRelayAdapterError('MISCONFIGURED', 'liveBaseUrl must use https: (http: is allowed only for localhost or 127.0.0.1).');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new StreamRelayAdapterError('MISCONFIGURED', 'liveBaseUrl must not include query parameters or fragments.');
  }
  return parsed.href.replace(/\/+$/, '');
}

function validateRestreamEndpoint(raw: unknown, protocol: StreamProtocol): string {
  if (typeof raw !== 'string' || raw.length === 0 || hasSpaceOrControl(raw)) {
    throw new StreamRelayAdapterError('BAD_INPUT', 'restream endpoint must be a valid URL without whitespace.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new StreamRelayAdapterError('BAD_INPUT', 'restream endpoint must be a valid URL.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new StreamRelayAdapterError('SECRET_LEAK', 'restream endpoint must not embed credentials; pass streamKey or srtPassphrase separately.');
  }
  if (findSecrets(raw).length > 0) {
    throw new StreamRelayAdapterError('SECRET_LEAK', 'restream endpoint contains a credential-shaped value.');
  }
  for (const key of parsed.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      throw new StreamRelayAdapterError('SECRET_LEAK', 'restream endpoint must not carry secret query parameters.');
    }
  }
  if (protocol === 'rtmp' && parsed.protocol !== 'rtmp:' && parsed.protocol !== 'rtmps:') {
    throw new StreamRelayAdapterError('BAD_INPUT', 'rtmp restream endpoint must use rtmp: or rtmps:.');
  }
  if (protocol === 'srt' && parsed.protocol !== 'srt:') {
    throw new StreamRelayAdapterError('BAD_INPUT', 'srt restream endpoint must use srt:.');
  }
  if (protocol === 'webrtc' && parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new StreamRelayAdapterError('BAD_INPUT', 'webrtc restream endpoint must use https: (http: is allowed only for localhost or 127.0.0.1).');
  }
  return raw;
}

function decodePublisher(v: unknown, label: string): ActivePublisher | null {
  if (v === null) return null;
  if (!isRecord(v)) throw new StreamRelayAdapterError('UPSTREAM', `${label} must be an object or null.`);
  return {
    publisherId: requireId(v['publisherId'], `${label}.publisherId`),
    protocol: requireProtocol(v['protocol'], `${label}.protocol`),
    startedAt: requireUtcIso(v['startedAt'], `${label}.startedAt`),
    idempotencyKey: requireId(v['idempotencyKey'], `${label}.idempotencyKey`),
  };
}

function decodeRestreamTarget(v: unknown, label: string): RestreamTarget {
  if (!isRecord(v)) throw new StreamRelayAdapterError('UPSTREAM', `${label} must be an object.`);
  const protocol = requireProtocol(v['protocol'], `${label}.protocol`);
  if (typeof v['hasCredentials'] !== 'boolean') {
    throw new StreamRelayAdapterError('UPSTREAM', `${label}.hasCredentials must be a boolean.`);
  }
  return {
    id: requireId(v['id'], `${label}.id`),
    protocol,
    endpoint: validateRestreamEndpoint(v['endpoint'], protocol),
    hasCredentials: v['hasCredentials'],
  };
}

function decodeTracks(v: unknown, label: string): readonly string[] {
  if (!Array.isArray(v)) throw new StreamRelayAdapterError('UPSTREAM', `${label} must be an array.`);
  return v.map((item, i) => assertCleanText(item, `${label}[${i}]`));
}

function decodeStreamPath(v: unknown, label: string): StreamPath {
  if (!isRecord(v)) throw new StreamRelayAdapterError('UPSTREAM', `${label} must be an object.`);
  if (typeof v['ready'] !== 'boolean') throw new StreamRelayAdapterError('UPSTREAM', `${label}.ready must be a boolean.`);
  if (!Array.isArray(v['restreamTargets'])) {
    throw new StreamRelayAdapterError('UPSTREAM', `${label}.restreamTargets must be an array.`);
  }
  return {
    name: validateStreamPathName(v['name']),
    sourceProtocol: requireProtocol(v['sourceProtocol'], `${label}.sourceProtocol`),
    ready: v['ready'],
    publisher: decodePublisher(v['publisher'], `${label}.publisher`),
    restreamTargets: v['restreamTargets'].map((item, i) => decodeRestreamTarget(item, `${label}.restreamTargets[${i}]`)),
    maxReaders: requireMaxReaders(v['maxReaders'], `${label}.maxReaders`),
    tracks: decodeTracks(v['tracks'], `${label}.tracks`),
  };
}

/** Loads and strictly validates a synthetic-only stream-relay twin fixture from disk. */
export function loadStreamRelayTwinFixture(fixturePath = DEFAULT_STREAM_RELAY_FIXTURE_PATH): StreamRelayTwinFixture {
  const rawText = readFileSync(fixturePath, 'utf8');
  if (findSecrets(rawText).length > 0) {
    throw new StreamRelayAdapterError('SECRET_LEAK', 'stream-relay twin fixture contains a credential-shaped value.');
  }
  const raw = parseJson(rawText);
  if (!isRecord(raw)) throw new StreamRelayAdapterError('BAD_INPUT', 'stream-relay fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1' || raw['block'] !== 'stream-relay') {
    throw new StreamRelayAdapterError('BAD_INPUT', 'unexpected stream-relay twin fixture schema or block id.');
  }
  if (raw['syntheticOnly'] !== true) {
    throw new StreamRelayAdapterError('BAD_INPUT', 'stream-relay twin fixture must declare syntheticOnly=true.');
  }
  if (!Array.isArray(raw['paths'])) {
    throw new StreamRelayAdapterError('BAD_INPUT', 'stream-relay fixture requires paths array.');
  }
  const paths = raw['paths'].map((item, i) => decodeStreamPath(item, `paths[${i}]`));
  const seen = new Set<string>();
  for (const p of paths) {
    if (seen.has(p.name)) throw new StreamRelayAdapterError('BAD_INPUT', `duplicate stream path "${p.name}" in fixture.`);
    seen.add(p.name);
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'stream-relay',
    version: assertCleanText(raw['version'], 'fixture.version'),
    syntheticOnly: true,
    upstream: assertCleanText(raw['upstream'], 'fixture.upstream'),
    paths,
  };
}

function startFingerprint(path: string, publisherId: string, protocol: StreamProtocol, streamKey?: string, srtPassphrase?: string): string {
  return sha256(JSON.stringify([path, publisherId, protocol, streamKey ?? '', srtPassphrase ?? '']));
}

function stopFingerprint(path: string, publisherId: string): string {
  return sha256(JSON.stringify([path, publisherId]));
}

function startedEvent(path: StreamPath, publisher: ActivePublisher, hasCredentials: boolean): StreamRelayOutboxEvent {
  return {
    topic: 'stream.publish.started',
    idempotencyKey: publisher.idempotencyKey,
    payload: { path: path.name, publisherId: publisher.publisherId, protocol: publisher.protocol, hasCredentials },
  };
}

function stoppedEvent(path: string, publisher: ActivePublisher, idempotencyKey: string): StreamRelayOutboxEvent {
  return {
    topic: 'stream.publish.stopped',
    idempotencyKey,
    payload: { path, publisherId: publisher.publisherId, protocol: publisher.protocol },
  };
}

/** Deterministic offline twin fixture (100% synthetic, zero real credentials or network). */
export function createStreamRelayTwin(
  opts: Pick<StreamRelayConfig, 'fixturePath' | 'now' | 'onOutboxEvent'> = {},
): StreamRelayPort {
  const fixture = loadStreamRelayTwinFixture(opts.fixturePath);
  const now = opts.now ?? ((): string => DEFAULT_TWIN_NOW);
  const paths = new Map<string, StreamPath>(fixture.paths.map((p) => [p.name, p]));
  const publishKeys = new Map<string, { readonly fp: string; readonly value: StreamPath }>();

  const requireExisting = (name: string): StreamPath => {
    const existing = paths.get(name);
    if (existing === undefined) throw new StreamRelayAdapterError('NOT_FOUND', `stream path "${name}" does not exist.`);
    return existing;
  };

  return {
    async listPaths(actor) {
      requireCap(actor, 'streams.read');
      return [...paths.values()].toSorted((a, b) => a.name.localeCompare(b.name));
    },

    async getPath(actor, name) {
      requireCap(actor, 'streams.read');
      return requireExisting(validateStreamPathName(name));
    },

    async createPath(actor, input) {
      requireCap(actor, 'streams.publish');
      const name = validateStreamPathName(input.name);
      if (paths.has(name)) throw new StreamRelayAdapterError('CONFLICT', `stream path "${name}" already exists.`);
      const sourceProtocol = input.sourceProtocol === undefined ? 'rtmp' : requireProtocol(input.sourceProtocol, 'sourceProtocol');
      const maxReaders = input.maxReaders === undefined ? DEFAULT_MAX_READERS : requireMaxReaders(input.maxReaders, 'maxReaders');
      const created: StreamPath = { name, sourceProtocol, ready: false, publisher: null, restreamTargets: [], maxReaders, tracks: [] };
      paths.set(name, created);
      return created;
    },

    async deletePath(actor, name) {
      requireCap(actor, 'streams.publish');
      const valid = validateStreamPathName(name);
      const existing = requireExisting(valid);
      if (existing.publisher !== null) {
        throw new StreamRelayAdapterError('CONFLICT', `stream path "${valid}" has an active publisher; stop it first.`);
      }
      paths.delete(valid);
    },

    async startPublish(actor, input) {
      requireCap(actor, 'streams.publish');
      const pathName = validateStreamPathName(input.path);
      const publisherId = requireId(input.publisherId, 'publisherId');
      const protocol = requireProtocol(input.protocol, 'protocol');
      const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
      const streamKey = validateOptionalSecret(input.streamKey, 'streamKey');
      const srtPassphrase = validateOptionalSecret(input.srtPassphrase, 'srtPassphrase');
      const fp = startFingerprint(pathName, publisherId, protocol, streamKey, srtPassphrase);

      const prior = publishKeys.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new StreamRelayAdapterError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another publish start.`);
        }
        return prior.value;
      }

      const existing = requireExisting(pathName);
      if (existing.publisher !== null) {
        throw new StreamRelayAdapterError('CONFLICT', `stream path "${pathName}" already has an active publisher.`);
      }
      const publisher: ActivePublisher = {
        publisherId,
        protocol,
        startedAt: requireUtcIso(now(), 'clock'),
        idempotencyKey,
      };
      const next: StreamPath = {
        ...existing,
        ready: true,
        publisher,
        tracks: existing.tracks.length > 0 ? existing.tracks : ['H264'],
      };
      paths.set(pathName, next);
      publishKeys.set(idempotencyKey, { fp, value: next });
      opts.onOutboxEvent?.(startedEvent(next, publisher, streamKey !== undefined || srtPassphrase !== undefined));
      return next;
    },

    async stopPublish(actor, input) {
      requireCap(actor, 'streams.publish');
      const pathName = validateStreamPathName(input.path);
      const publisherId = requireId(input.publisherId, 'publisherId');
      const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
      const fp = stopFingerprint(pathName, publisherId);

      const prior = publishKeys.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new StreamRelayAdapterError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another publish stop.`);
        }
        return prior.value;
      }

      const existing = requireExisting(pathName);
      if (existing.publisher === null) {
        throw new StreamRelayAdapterError('CONFLICT', `stream path "${pathName}" has no active publisher.`);
      }
      if (existing.publisher.publisherId !== publisherId) {
        throw new StreamRelayAdapterError('CONFLICT', `stream path "${pathName}" is published by a different publisher.`);
      }
      const prevPub = existing.publisher;
      const next: StreamPath = { ...existing, ready: false, publisher: null };
      paths.set(pathName, next);
      publishKeys.set(idempotencyKey, { fp, value: next });
      opts.onOutboxEvent?.(stoppedEvent(pathName, prevPub, idempotencyKey));
      return next;
    },

    async addRestreamTarget(actor, input) {
      requireCap(actor, 'streams.publish');
      const pathName = validateStreamPathName(input.path);
      const id = requireId(input.id, 'target.id');
      const protocol = requireProtocol(input.protocol, 'target.protocol');
      const endpoint = validateRestreamEndpoint(input.endpoint, protocol);
      const streamKey = validateOptionalSecret(input.streamKey, 'streamKey');
      const srtPassphrase = validateOptionalSecret(input.srtPassphrase, 'srtPassphrase');
      const existing = requireExisting(pathName);
      if (existing.restreamTargets.some((t) => t.id === id)) {
        throw new StreamRelayAdapterError('CONFLICT', `restream target "${id}" already exists on "${pathName}".`);
      }
      const target: RestreamTarget = {
        id,
        protocol,
        endpoint,
        hasCredentials: streamKey !== undefined || srtPassphrase !== undefined,
      };
      const next: StreamPath = { ...existing, restreamTargets: [...existing.restreamTargets, target] };
      paths.set(pathName, next);
      return next;
    },

    async removeRestreamTarget(actor, input) {
      requireCap(actor, 'streams.publish');
      const pathName = validateStreamPathName(input.path);
      const targetId = requireId(input.targetId, 'targetId');
      const existing = requireExisting(pathName);
      const filtered = existing.restreamTargets.filter((t) => t.id !== targetId);
      if (filtered.length === existing.restreamTargets.length) {
        throw new StreamRelayAdapterError('NOT_FOUND', `restream target "${targetId}" not found on "${pathName}".`);
      }
      const next: StreamPath = { ...existing, restreamTargets: filtered };
      paths.set(pathName, next);
      return next;
    },
  };
}

async function readErrorDetail(res: Response, extraSecrets: readonly string[]): Promise<string> {
  try {
    const parsed = parseJson(await res.text());
    return isRecord(parsed) && typeof parsed['error'] === 'string' ? redactText(parsed['error'], extraSecrets) : '';
  } catch {
    return '';
  }
}

async function failFor(res: Response, what: string, extraSecrets: readonly string[]): Promise<never> {
  const detail = await readErrorDetail(res, extraSecrets);
  const msg = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
  if (res.status === 401 || res.status === 403) throw new StreamRelayAdapterError('DENIED', msg);
  if (res.status === 404) throw new StreamRelayAdapterError('NOT_FOUND', msg);
  if (res.status === 409) throw new StreamRelayAdapterError('CONFLICT', msg);
  if (res.status === 400 || res.status === 422) throw new StreamRelayAdapterError('BAD_INPUT', msg);
  throw new StreamRelayAdapterError('UPSTREAM', msg);
}

/** Unified adapter factory: flips seamlessly from twin -> live MediaMTX Control API v3 HTTP service. */
export function createStreamRelayAdapter(cfg: StreamRelayConfig): StreamRelayPort {
  if (cfg.mode === 'twin') return createStreamRelayTwin(cfg);
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = cfg.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new StreamRelayAdapterError('MISCONFIGURED', 'requestTimeoutMs must be a positive integer.');
  }
  const token = cfg.apiTokenEnv === undefined ? '' : (process.env[cfg.apiTokenEnv] ?? '');
  const baseSecrets = token === '' ? [] : [token];
  const now = cfg.now ?? ((): string => DEFAULT_TWIN_NOW);
  const publishKeys = new Map<string, { readonly fp: string; readonly value: StreamPath }>();

  const headers = (extra?: Readonly<Record<string, string>>): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
    ...extra,
  });

  const requestRaw = async (
    url: string,
    init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string },
    what: string,
    extraSecrets: readonly string[] = [],
  ): Promise<string> => {
    const allSecrets = [...baseSecrets, ...extraSecrets];
    const reqInit: RequestInit = {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    };
    const res = cfg.fetchImpl !== undefined
      ? await cfg.fetchImpl(url, reqInit)
      : await fetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    if (!res.ok) return failFor(res, what, allSecrets);
    return res.text();
  };

  const fetchPath = async (name: string): Promise<StreamPath> => {
    const text = await requestRaw(
      `${base}/v3/paths/get/${encodeURIComponent(name)}`,
      { method: 'GET', headers: headers() },
      `failed fetching stream path "${name}"`,
    );
    return decodeStreamPath(parseJson(text), 'path');
  };

  const decodeOrFallback = (text: string, fallback: StreamPath): StreamPath => {
    return text.trim() === '' ? fallback : decodeStreamPath(parseJson(text), 'path');
  };

  return {
    async listPaths(actor) {
      requireCap(actor, 'streams.read');
      const text = await requestRaw(`${base}/v3/paths/list`, { method: 'GET', headers: headers() }, 'failed listing stream paths');
      const data = parseJson(text);
      if (!isRecord(data) || !Array.isArray(data['items'])) {
        throw new StreamRelayAdapterError('UPSTREAM', 'paths list response missing items array.');
      }
      return data['items'].map((item, i) => decodeStreamPath(item, `items[${i}]`));
    },

    async getPath(actor, name) {
      requireCap(actor, 'streams.read');
      return fetchPath(validateStreamPathName(name));
    },

    async createPath(actor, input) {
      requireCap(actor, 'streams.publish');
      const name = validateStreamPathName(input.name);
      const sourceProtocol = input.sourceProtocol === undefined ? 'rtmp' : requireProtocol(input.sourceProtocol, 'sourceProtocol');
      const maxReaders = input.maxReaders === undefined ? DEFAULT_MAX_READERS : requireMaxReaders(input.maxReaders, 'maxReaders');
      const body = { name, source: 'publisher', sourceProtocol, maxReaders };
      const text = await requestRaw(
        `${base}/v3/config/paths/add/${encodeURIComponent(name)}`,
        { method: 'POST', headers: headers(), body: JSON.stringify(body) },
        `failed creating stream path "${name}"`,
      );
      const fallback: StreamPath = { name, sourceProtocol, ready: false, publisher: null, restreamTargets: [], maxReaders, tracks: [] };
      return decodeOrFallback(text, fallback);
    },

    async deletePath(actor, name) {
      requireCap(actor, 'streams.publish');
      const valid = validateStreamPathName(name);
      await requestRaw(
        `${base}/v3/config/paths/delete/${encodeURIComponent(valid)}`,
        { method: 'DELETE', headers: headers() },
        `failed deleting stream path "${valid}"`,
      );
    },

    async startPublish(actor, input) {
      requireCap(actor, 'streams.publish');
      const pathName = validateStreamPathName(input.path);
      const publisherId = requireId(input.publisherId, 'publisherId');
      const protocol = requireProtocol(input.protocol, 'protocol');
      const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
      const streamKey = validateOptionalSecret(input.streamKey, 'streamKey');
      const srtPassphrase = validateOptionalSecret(input.srtPassphrase, 'srtPassphrase');
      const fp = startFingerprint(pathName, publisherId, protocol, streamKey, srtPassphrase);

      const prior = publishKeys.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new StreamRelayAdapterError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another publish start.`);
        }
        return prior.value;
      }

      const current = await fetchPath(pathName);
      if (current.publisher !== null) {
        throw new StreamRelayAdapterError('CONFLICT', `stream path "${pathName}" already has an active publisher.`);
      }
      const publisher: ActivePublisher = { publisherId, protocol, startedAt: requireUtcIso(now(), 'clock'), idempotencyKey };
      const body = {
        ready: true,
        publisher,
        ...(streamKey !== undefined ? { streamKey } : {}),
        ...(srtPassphrase !== undefined ? { srtPassphrase } : {}),
      };
      const callSecrets = [streamKey ?? '', srtPassphrase ?? ''];
      const text = await requestRaw(
        `${base}/v3/config/paths/patch/${encodeURIComponent(pathName)}`,
        { method: 'PATCH', headers: headers({ 'idempotency-key': idempotencyKey }), body: JSON.stringify(body) },
        `failed starting publish on "${pathName}"`,
        callSecrets,
      );
      const fallback: StreamPath = { ...current, ready: true, publisher };
      const next = decodeOrFallback(text, fallback);
      publishKeys.set(idempotencyKey, { fp, value: next });
      cfg.onOutboxEvent?.(startedEvent(next, publisher, streamKey !== undefined || srtPassphrase !== undefined));
      return next;
    },

    async stopPublish(actor, input) {
      requireCap(actor, 'streams.publish');
      const pathName = validateStreamPathName(input.path);
      const publisherId = requireId(input.publisherId, 'publisherId');
      const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
      const fp = stopFingerprint(pathName, publisherId);

      const prior = publishKeys.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new StreamRelayAdapterError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another publish stop.`);
        }
        return prior.value;
      }

      const current = await fetchPath(pathName);
      if (current.publisher === null) {
        throw new StreamRelayAdapterError('CONFLICT', `stream path "${pathName}" has no active publisher.`);
      }
      if (current.publisher.publisherId !== publisherId) {
        throw new StreamRelayAdapterError('CONFLICT', `stream path "${pathName}" is published by a different publisher.`);
      }
      const prevPub = current.publisher;
      const text = await requestRaw(
        `${base}/v3/config/paths/patch/${encodeURIComponent(pathName)}`,
        { method: 'PATCH', headers: headers({ 'idempotency-key': idempotencyKey }), body: JSON.stringify({ ready: false, publisher: null }) },
        `failed stopping publish on "${pathName}"`,
      );
      const fallback: StreamPath = { ...current, ready: false, publisher: null };
      const next = decodeOrFallback(text, fallback);
      publishKeys.set(idempotencyKey, { fp, value: next });
      cfg.onOutboxEvent?.(stoppedEvent(pathName, prevPub, idempotencyKey));
      return next;
    },

    async addRestreamTarget(actor, input) {
      requireCap(actor, 'streams.publish');
      const pathName = validateStreamPathName(input.path);
      const id = requireId(input.id, 'target.id');
      const protocol = requireProtocol(input.protocol, 'target.protocol');
      const endpoint = validateRestreamEndpoint(input.endpoint, protocol);
      const streamKey = validateOptionalSecret(input.streamKey, 'streamKey');
      const srtPassphrase = validateOptionalSecret(input.srtPassphrase, 'srtPassphrase');
      const current = await fetchPath(pathName);
      if (current.restreamTargets.some((t) => t.id === id)) {
        throw new StreamRelayAdapterError('CONFLICT', `restream target "${id}" already exists on "${pathName}".`);
      }
      const target: RestreamTarget = {
        id,
        protocol,
        endpoint,
        hasCredentials: streamKey !== undefined || srtPassphrase !== undefined,
      };
      const nextTargets = [...current.restreamTargets, target];
      const wireTarget = {
        ...target,
        ...(streamKey !== undefined ? { streamKey } : {}),
        ...(srtPassphrase !== undefined ? { srtPassphrase } : {}),
      };
      const callSecrets = [streamKey ?? '', srtPassphrase ?? ''];
      const text = await requestRaw(
        `${base}/v3/config/paths/patch/${encodeURIComponent(pathName)}`,
        {
          method: 'PATCH',
          headers: headers(),
          body: JSON.stringify({ restreamTargets: [...current.restreamTargets, wireTarget] }),
        },
        `failed adding restream target "${id}" on "${pathName}"`,
        callSecrets,
      );
      return decodeOrFallback(text, { ...current, restreamTargets: nextTargets });
    },

    async removeRestreamTarget(actor, input) {
      requireCap(actor, 'streams.publish');
      const pathName = validateStreamPathName(input.path);
      const targetId = requireId(input.targetId, 'targetId');
      const current = await fetchPath(pathName);
      const filtered = current.restreamTargets.filter((t) => t.id !== targetId);
      if (filtered.length === current.restreamTargets.length) {
        throw new StreamRelayAdapterError('NOT_FOUND', `restream target "${targetId}" not found on "${pathName}".`);
      }
      const text = await requestRaw(
        `${base}/v3/config/paths/patch/${encodeURIComponent(pathName)}`,
        { method: 'PATCH', headers: headers(), body: JSON.stringify({ restreamTargets: filtered }) },
        `failed removing restream target "${targetId}" on "${pathName}"`,
      );
      return decodeOrFallback(text, { ...current, restreamTargets: filtered });
    },
  };
}
