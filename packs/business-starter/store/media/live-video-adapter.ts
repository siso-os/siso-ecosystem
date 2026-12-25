// Reference OSS Adapter: `live-video` (LiveKit Apache-2.0 static binary) with twin -> live Twirp switch.
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSecrets, isRecord, parseJson, redact } from '../../../../packages/contract/contract.api.ts';
import type { ActorContext, AdapterMode } from '../index.ts';

export type LiveVideoCapability = 'rooms.join' | 'rooms.record';
export type LiveVideoErrorCode = 'DENIED' | 'NOT_FOUND' | 'CONFLICT' | 'BAD_INPUT' | 'MISCONFIGURED' | 'UPSTREAM';
export type RoomKind = 'consultation' | 'class';
export type RoomStatus = 'scheduled' | 'active' | 'ended';
export type ParticipantRole = 'host' | 'participant';
export type GrantPermission = 'publish' | 'subscribe' | 'moderate';

export interface RecordingState {
  readonly egressId: string;
  readonly status: 'active' | 'stopped';
  readonly outputPath: string;
  readonly consentGiven: true;
  readonly startedAt: string;
  readonly stoppedAt: string | null;
}

export interface VideoRoom {
  readonly id: string;
  readonly name: string;
  readonly kind: RoomKind;
  readonly status: RoomStatus;
  readonly appointmentId: string | null;
  readonly hostRef: string;
  readonly maxParticipants: number;
  readonly participantRefs: readonly string[];
  readonly emptyTimeoutSeconds: number;
  readonly recording: RecordingState | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
  readonly durationSeconds: number | null;
  readonly metadata: string;
}

export interface AppointmentBookedEvent {
  readonly topic: 'booking.appointment.booked';
  readonly idempotencyKey: string;
  readonly payload: {
    readonly appointmentId: string;
    readonly resourceId: string;
    readonly contactRef: string;
    readonly startUtc: string;
    readonly endUtc: string;
    readonly kind?: RoomKind;
    readonly maxParticipants?: number;
    readonly hostRef?: string;
  };
}

export interface CreateRoomInput {
  readonly name: string;
  readonly kind?: RoomKind;
  readonly hostRef: string;
  readonly appointmentId?: string;
  readonly maxParticipants?: number;
  readonly emptyTimeoutSeconds?: number;
  readonly metadata?: string;
}

export interface IssueJoinGrantInput {
  readonly roomId: string;
  readonly participantRef: string;
  readonly role: ParticipantRole;
  readonly ttlSeconds?: number;
}

export interface JoinGrant {
  readonly grantId: string;
  readonly token: string;
  readonly roomId: string;
  readonly roomName: string;
  readonly participantRef: string;
  readonly role: ParticipantRole;
  readonly permissions: readonly GrantPermission[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly serverUrl: string;
}

export interface StartRecordingInput {
  readonly roomId: string;
  readonly outputPath: string;
  readonly consentGiven: boolean;
}

export interface LiveVideoOutboxEvent {
  readonly topic: 'video.room.ended';
  readonly idempotencyKey: string;
  readonly payload: {
    readonly roomId: string;
    readonly roomName: string;
    readonly kind: RoomKind;
    readonly appointmentId: string | null;
    readonly participantCount: number;
    readonly durationSeconds: number;
    readonly startedAt: string | null;
    readonly endedAt: string;
    readonly recordingStopped: boolean;
    readonly egressId: string | null;
  };
}

export interface LiveVideoTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'live-video';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly upstream: 'livekit/livekit';
  readonly rooms: readonly VideoRoom[];
}

export interface LiveVideoAdapterConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly fixturePath?: string;
  readonly requestTimeoutMs?: number;
  readonly now?: () => string;
  readonly fetchImpl?: typeof fetch;
  readonly onOutboxEvent?: (ev: LiveVideoOutboxEvent) => void;
}

export interface LiveVideoPort {
  ingestAppointmentBooked(actor: ActorContext, event: AppointmentBookedEvent): Promise<VideoRoom>;
  createRoom(actor: ActorContext, input: CreateRoomInput): Promise<VideoRoom>;
  listRooms(actor: ActorContext): Promise<readonly VideoRoom[]>;
  getRoom(actor: ActorContext, roomId: string): Promise<VideoRoom>;
  issueJoinGrant(actor: ActorContext, input: IssueJoinGrantInput): Promise<JoinGrant>;
  startRecording(actor: ActorContext, input: StartRecordingInput): Promise<VideoRoom>;
  stopRecording(actor: ActorContext, roomId: string): Promise<VideoRoom>;
  endRoom(actor: ActorContext, roomId: string): Promise<VideoRoom>;
}

export class LiveVideoAdapterError extends Error {
  readonly code: LiveVideoErrorCode;
  constructor(code: LiveVideoErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'LiveVideoAdapterError';
    this.code = code;
  }
}

export const DEFAULT_LIVE_VIDEO_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'live-video', 'fixture.json',
);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_TWIN_NOW = '2026-12-25T09:00:00Z';
const DEFAULT_TWIN_SERVER_URL = 'wss://livekit-twin.example.com';
const DEFAULT_TWIN_SIGNING_KEY = 'twin-signing-placeholder';
const DEFAULT_EMPTY_TIMEOUT_SECONDS = 300;
const DEFAULT_GRANT_TTL_SECONDS = 900;
const MIN_GRANT_TTL_SECONDS = 60;
const MAX_GRANT_TTL_SECONDS = 3_600;
const MIN_PARTICIPANTS = 2;
const MAX_PARTICIPANTS = 100;
const MIN_EMPTY_TIMEOUT_SECONDS = 30;
const MAX_EMPTY_TIMEOUT_SECONDS = 86_400;
const MAX_METADATA_CHARS = 1_024;
const MAX_ERROR_DETAIL_CHARS = 200;

const ROOM_NAME_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const REF_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const OUTPUT_PATH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;
const GRANT_PERMISSIONS: Readonly<Record<ParticipantRole, readonly GrantPermission[]>> = {
  host: ['publish', 'subscribe', 'moderate'],
  participant: ['publish', 'subscribe'],
};

function requireCap(actor: ActorContext, cap: LiveVideoCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new LiveVideoAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function assertNoSecrets(text: string, label: string): void {
  const hits = findSecrets(text);
  const first = hits[0];
  if (first !== undefined) {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} contains secret-shaped material (${first.id}: ${redact(first.match)}).`);
  }
}

function redactSecrets(text: string): string {
  let out = text;
  for (const hit of findSecrets(text)) {
    out = out.replaceAll(hit.match, redact(hit.match));
  }
  return out.slice(0, MAX_ERROR_DETAIL_CHARS);
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  assertNoSecrets(trimmed, label);
  return trimmed;
}

function requireRoomName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ROOM_NAME_RE.test(value)) {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} must be 1..128 chars of [A-Za-z0-9._:-].`);
  }
  return value;
}

function requireRef(value: unknown, label: string): string {
  if (typeof value !== 'string' || !REF_RE.test(value)) {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} must be 1..128 chars of [A-Za-z0-9._:@-].`);
  }
  return value;
}

function requireOutputPath(value: unknown): string {
  if (
    typeof value !== 'string'
    || !OUTPUT_PATH_RE.test(value)
    || value.startsWith('/')
    || value.includes('..')
  ) {
    throw new LiveVideoAdapterError('BAD_INPUT', 'outputPath must be a safe relative path.');
  }
  assertNoSecrets(value, 'outputPath');
  return value;
}

function requireBoundedInt(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseRoomKind(value: unknown, label: string): RoomKind {
  if (value !== 'consultation' && value !== 'class') {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} must be "consultation" or "class".`);
  }
  return value;
}

function parseParticipantRole(value: unknown): ParticipantRole {
  if (value !== 'host' && value !== 'participant') {
    throw new LiveVideoAdapterError('BAD_INPUT', 'role must be "host" or "participant".');
  }
  return value;
}

function parseUtcMs(value: unknown, label: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== 'string') {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} must be a UTC ISO-8601 string.`);
  }
  const match = UTC_ISO_RE.exec(value);
  if (match === null) {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} must match YYYY-MM-DDTHH:MM:SS(.sss)?Z.`);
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
    throw new LiveVideoAdapterError('BAD_INPUT', `${label} is not a valid calendar UTC timestamp.`);
  }
  return { iso: value, ms };
}

function validateMetadata(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > MAX_METADATA_CHARS) {
    throw new LiveVideoAdapterError('BAD_INPUT', `metadata must be a string up to ${MAX_METADATA_CHARS} chars.`);
  }
  assertNoSecrets(value, 'metadata');
  return value;
}

function normalizeCreateInput(input: CreateRoomInput): {
  readonly name: string;
  readonly kind: RoomKind;
  readonly hostRef: string;
  readonly appointmentId: string | null;
  readonly maxParticipants: number;
  readonly emptyTimeoutSeconds: number;
  readonly metadata: string;
} {
  const kind = input.kind === undefined ? 'consultation' : parseRoomKind(input.kind, 'kind');
  const defaultMax = kind === 'class' ? 30 : 2;
  return {
    name: requireRoomName(input.name, 'name'),
    kind,
    hostRef: requireRef(input.hostRef, 'hostRef'),
    appointmentId: input.appointmentId === undefined ? null : requireRoomName(input.appointmentId, 'appointmentId'),
    maxParticipants: input.maxParticipants === undefined
      ? defaultMax
      : requireBoundedInt(input.maxParticipants, MIN_PARTICIPANTS, MAX_PARTICIPANTS, 'maxParticipants'),
    emptyTimeoutSeconds: input.emptyTimeoutSeconds === undefined
      ? DEFAULT_EMPTY_TIMEOUT_SECONDS
      : requireBoundedInt(input.emptyTimeoutSeconds, MIN_EMPTY_TIMEOUT_SECONDS, MAX_EMPTY_TIMEOUT_SECONDS, 'emptyTimeoutSeconds'),
    metadata: validateMetadata(input.metadata),
  };
}

function normalizeAppointmentEvent(event: AppointmentBookedEvent): {
  readonly idempotencyKey: string;
  readonly appointmentId: string;
  readonly createInput: CreateRoomInput;
} {
  if (event.topic !== 'booking.appointment.booked') {
    throw new LiveVideoAdapterError('BAD_INPUT', 'event.topic must be "booking.appointment.booked".');
  }
  const idempotencyKey = requireRoomName(event.idempotencyKey, 'idempotencyKey');
  const appointmentId = requireRoomName(event.payload.appointmentId, 'payload.appointmentId');
  const resourceId = requireRoomName(event.payload.resourceId, 'payload.resourceId');
  const contactRef = requireRef(event.payload.contactRef, 'payload.contactRef');
  const start = parseUtcMs(event.payload.startUtc, 'payload.startUtc');
  const end = parseUtcMs(event.payload.endUtc, 'payload.endUtc');
  if (end.ms <= start.ms) {
    throw new LiveVideoAdapterError('BAD_INPUT', 'payload.endUtc must be strictly after payload.startUtc.');
  }
  const kind = event.payload.kind === undefined ? 'consultation' : parseRoomKind(event.payload.kind, 'payload.kind');
  const hostRef = event.payload.hostRef === undefined ? resourceId : requireRef(event.payload.hostRef, 'payload.hostRef');
  return {
    idempotencyKey,
    appointmentId,
    createInput: {
      name: `apt-${appointmentId}`,
      kind,
      hostRef,
      appointmentId,
      ...(event.payload.maxParticipants !== undefined ? { maxParticipants: event.payload.maxParticipants } : {}),
      metadata: `appointment:${appointmentId};contact:${contactRef};start:${start.iso}`,
    },
  };
}

function decodeRecording(raw: unknown, label: string): RecordingState {
  if (!isRecord(raw)) throw new LiveVideoAdapterError('BAD_INPUT', `${label} must be an object.`);
  const status = raw['status'];
  if (status !== 'active' && status !== 'stopped') {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label}.status must be "active" or "stopped".`);
  }
  if (raw['consentGiven'] !== true) {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label}.consentGiven must be true.`);
  }
  const stoppedAt = raw['stoppedAt'];
  return {
    egressId: requireRoomName(raw['egressId'], `${label}.egressId`),
    status,
    outputPath: requireOutputPath(raw['outputPath']),
    consentGiven: true,
    startedAt: parseUtcMs(raw['startedAt'], `${label}.startedAt`).iso,
    stoppedAt: stoppedAt === null ? null : parseUtcMs(stoppedAt, `${label}.stoppedAt`).iso,
  };
}

function decodeVideoRoom(raw: unknown, label: string): VideoRoom {
  if (!isRecord(raw)) throw new LiveVideoAdapterError('BAD_INPUT', `${label} must be an object.`);
  const status = raw['status'];
  if (status !== 'scheduled' && status !== 'active' && status !== 'ended') {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label}.status must be "scheduled", "active", or "ended".`);
  }
  const rawParticipants = raw['participantRefs'];
  if (!Array.isArray(rawParticipants)) {
    throw new LiveVideoAdapterError('BAD_INPUT', `${label}.participantRefs must be an array.`);
  }
  const appointmentId = raw['appointmentId'];
  const startedAt = raw['startedAt'];
  const endedAt = raw['endedAt'];
  const durationSeconds = raw['durationSeconds'];
  const recording = raw['recording'];
  return {
    id: requireRoomName(raw['id'], `${label}.id`),
    name: requireRoomName(raw['name'], `${label}.name`),
    kind: parseRoomKind(raw['kind'], `${label}.kind`),
    status,
    appointmentId: appointmentId === null ? null : requireRoomName(appointmentId, `${label}.appointmentId`),
    hostRef: requireRef(raw['hostRef'], `${label}.hostRef`),
    maxParticipants: requireBoundedInt(raw['maxParticipants'], MIN_PARTICIPANTS, MAX_PARTICIPANTS, `${label}.maxParticipants`),
    participantRefs: rawParticipants.map((p, i) => requireRef(p, `${label}.participantRefs[${i}]`)),
    emptyTimeoutSeconds: requireBoundedInt(
      raw['emptyTimeoutSeconds'],
      MIN_EMPTY_TIMEOUT_SECONDS,
      MAX_EMPTY_TIMEOUT_SECONDS,
      `${label}.emptyTimeoutSeconds`,
    ),
    recording: recording === null ? null : decodeRecording(recording, `${label}.recording`),
    createdAt: parseUtcMs(raw['createdAt'], `${label}.createdAt`).iso,
    startedAt: startedAt === null ? null : parseUtcMs(startedAt, `${label}.startedAt`).iso,
    endedAt: endedAt === null ? null : parseUtcMs(endedAt, `${label}.endedAt`).iso,
    durationSeconds: durationSeconds === null
      ? null
      : requireBoundedInt(durationSeconds, 0, Number.MAX_SAFE_INTEGER, `${label}.durationSeconds`),
    metadata: validateMetadata(raw['metadata']),
  };
}

/** Loads and strictly validates a synthetic-only live-video twin fixture from disk. */
export function loadLiveVideoTwinFixture(fixturePath = DEFAULT_LIVE_VIDEO_FIXTURE_PATH): LiveVideoTwinFixture {
  const rawText = readFileSync(fixturePath, 'utf8');
  assertNoSecrets(rawText, 'fixture');
  const raw = parseJson(rawText);
  if (!isRecord(raw)) throw new LiveVideoAdapterError('BAD_INPUT', 'live-video fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1' || raw['block'] !== 'live-video') {
    throw new LiveVideoAdapterError('BAD_INPUT', 'unexpected live-video twin fixture schema or block id.');
  }
  if (raw['upstream'] !== 'livekit/livekit') {
    throw new LiveVideoAdapterError('BAD_INPUT', 'live-video twin fixture upstream must be "livekit/livekit".');
  }
  if (raw['syntheticOnly'] !== true) {
    throw new LiveVideoAdapterError('BAD_INPUT', 'live-video twin fixture must declare syntheticOnly=true.');
  }
  if (!Array.isArray(raw['rooms'])) {
    throw new LiveVideoAdapterError('BAD_INPUT', 'live-video fixture requires a rooms array.');
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'live-video',
    version: requireText(raw['version'], 'fixture.version'),
    syntheticOnly: true,
    upstream: 'livekit/livekit',
    rooms: raw['rooms'].map((item, i) => decodeVideoRoom(item, `rooms[${i}]`)),
  };
}

function buildJoinGrant(opts: {
  readonly room: VideoRoom;
  readonly participantRef: string;
  readonly role: ParticipantRole;
  readonly ttlSeconds: number;
  readonly issuedAtIso: string;
  readonly issuedAtMs: number;
  readonly grantSeq: number;
  readonly serverUrl: string;
  readonly signingKey: string;
}): JoinGrant {
  const permissions: readonly GrantPermission[] = GRANT_PERMISSIONS[opts.role];
  const expiresAt = new Date(opts.issuedAtMs + opts.ttlSeconds * 1_000).toISOString().replace('.000Z', 'Z');
  const grantId = `grant-${opts.room.id}-${opts.grantSeq}`;
  const canonical = JSON.stringify([
    grantId, opts.room.id, opts.room.name, opts.participantRef, opts.role, permissions, opts.issuedAtIso, expiresAt,
  ]);
  const digest = createHash('sha256').update(canonical).digest('base64url').slice(0, 16);
  const signature = createHmac('sha256', opts.signingKey).update(canonical).digest('base64url').slice(0, 32);
  const token = `lvg_${digest}.${signature}`;
  if (token.includes(opts.signingKey)) {
    throw new LiveVideoAdapterError('MISCONFIGURED', 'generated join grant leaked signing key.');
  }
  assertNoSecrets(token, 'joinGrant.token');
  return {
    grantId,
    token,
    roomId: opts.room.id,
    roomName: opts.room.name,
    participantRef: opts.participantRef,
    role: opts.role,
    permissions,
    issuedAt: opts.issuedAtIso,
    expiresAt,
    ttlSeconds: opts.ttlSeconds,
    serverUrl: opts.serverUrl,
  };
}

function finalizeEndedRoom(room: VideoRoom, endedAtIso: string, endedAtMs: number): {
  readonly next: VideoRoom;
  readonly event: LiveVideoOutboxEvent;
} {
  const stoppedRecording = room.recording !== null && room.recording.status === 'active';
  const recording: RecordingState | null = stoppedRecording && room.recording !== null
    ? { ...room.recording, status: 'stopped', stoppedAt: endedAtIso }
    : room.recording;
  const durationSeconds = room.startedAt === null
    ? 0
    : Math.max(0, Math.round((endedAtMs - parseUtcMs(room.startedAt, 'room.startedAt').ms) / 1_000));
  const next: VideoRoom = {
    ...room,
    status: 'ended',
    recording,
    endedAt: endedAtIso,
    durationSeconds,
  };
  const event: LiveVideoOutboxEvent = {
    topic: 'video.room.ended',
    idempotencyKey: `video.room.ended:${next.id}`,
    payload: {
      roomId: next.id,
      roomName: next.name,
      kind: next.kind,
      appointmentId: next.appointmentId,
      participantCount: next.participantRefs.length,
      durationSeconds,
      startedAt: next.startedAt,
      endedAt: endedAtIso,
      recordingStopped: stoppedRecording,
      egressId: recording?.egressId ?? null,
    },
  };
  return { next, event };
}

function prepareJoin(room: VideoRoom, input: IssueJoinGrantInput): {
  readonly participantRef: string;
  readonly role: ParticipantRole;
  readonly ttlSeconds: number;
  readonly participantRefs: readonly string[];
} {
  if (room.status === 'ended') {
    throw new LiveVideoAdapterError('CONFLICT', `room "${room.id}" has already ended.`);
  }
  const participantRef = requireRef(input.participantRef, 'participantRef');
  const role = parseParticipantRole(input.role);
  const ttlSeconds = input.ttlSeconds === undefined
    ? DEFAULT_GRANT_TTL_SECONDS
    : requireBoundedInt(input.ttlSeconds, MIN_GRANT_TTL_SECONDS, MAX_GRANT_TTL_SECONDS, 'ttlSeconds');
  const alreadyJoined = room.participantRefs.includes(participantRef);
  if (!alreadyJoined && room.participantRefs.length >= room.maxParticipants) {
    throw new LiveVideoAdapterError('CONFLICT', `room "${room.id}" reached maxParticipants (${room.maxParticipants}).`);
  }
  return {
    participantRef,
    role,
    ttlSeconds,
    participantRefs: alreadyJoined ? room.participantRefs : [...room.participantRefs, participantRef],
  };
}

function validateStartRecording(room: VideoRoom, input: StartRecordingInput): string {
  if (room.status !== 'active') {
    throw new LiveVideoAdapterError('CONFLICT', `room "${room.id}" must be active to record (current: ${room.status}).`);
  }
  if (input.consentGiven !== true) {
    throw new LiveVideoAdapterError('BAD_INPUT', 'participant consentGiven must be true before starting recording.');
  }
  if (room.recording !== null && room.recording.status === 'active') {
    throw new LiveVideoAdapterError('CONFLICT', `room "${room.id}" already has an active recording.`);
  }
  return requireOutputPath(input.outputPath);
}

function assertActiveRecording(room: VideoRoom): RecordingState {
  if (room.recording === null || room.recording.status !== 'active') {
    throw new LiveVideoAdapterError('CONFLICT', `room "${room.id}" has no active recording.`);
  }
  return room.recording;
}

function assertLiveBaseUrl(rawBase: string | undefined): { readonly httpBase: string; readonly wsBase: string } {
  if (rawBase === undefined || rawBase.trim().length === 0) {
    throw new LiveVideoAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl pointing to LiveKit service.');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawBase.trim());
  } catch {
    throw new LiveVideoAdapterError('MISCONFIGURED', 'liveBaseUrl must be a valid URL.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new LiveVideoAdapterError('MISCONFIGURED', 'liveBaseUrl must not embed credentials.');
  }
  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new LiveVideoAdapterError('MISCONFIGURED', 'liveBaseUrl must use https: (http: allowed only for localhost/127.0.0.1).');
  }
  const httpBase = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsBase = `${wsProto}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');
  return { httpBase, wsBase };
}

function decodeTwirpRoom(raw: unknown, existing: VideoRoom | undefined, createdAtIso: string): VideoRoom {
  if (!isRecord(raw)) throw new LiveVideoAdapterError('UPSTREAM', 'LiveKit room payload must be an object.');
  const sid = requireRoomName(raw['sid'], 'room.sid');
  const name = requireRoomName(raw['name'], 'room.name');
  const maxParticipants = raw['max_participants'] === undefined
    ? (existing?.maxParticipants ?? 2)
    : requireBoundedInt(raw['max_participants'], MIN_PARTICIPANTS, MAX_PARTICIPANTS, 'room.max_participants');
  const emptyTimeoutSeconds = raw['empty_timeout'] === undefined
    ? (existing?.emptyTimeoutSeconds ?? DEFAULT_EMPTY_TIMEOUT_SECONDS)
    : requireBoundedInt(raw['empty_timeout'], MIN_EMPTY_TIMEOUT_SECONDS, MAX_EMPTY_TIMEOUT_SECONDS, 'room.empty_timeout');
  const metadata = typeof raw['metadata'] === 'string' ? redactSecrets(raw['metadata']) : (existing?.metadata ?? '');
  if (existing !== undefined) {
    return { ...existing, id: sid, name, maxParticipants, emptyTimeoutSeconds, metadata };
  }
  const numParticipants = typeof raw['num_participants'] === 'number' ? raw['num_participants'] : 0;
  return {
    id: sid,
    name,
    kind: 'consultation',
    status: numParticipants > 0 ? 'active' : 'scheduled',
    appointmentId: null,
    hostRef: 'livekit-upstream',
    maxParticipants,
    participantRefs: [],
    emptyTimeoutSeconds,
    recording: null,
    createdAt: createdAtIso,
    startedAt: numParticipants > 0 ? createdAtIso : null,
    endedAt: null,
    durationSeconds: null,
    metadata,
  };
}

/** Deterministic offline twin fixture (100% synthetic, zero PII or network). */
export function createLiveVideoTwin(
  opts: Pick<LiveVideoAdapterConfig, 'fixturePath' | 'now' | 'onOutboxEvent'> = {},
): LiveVideoPort {
  const fixture = loadLiveVideoTwinFixture(opts.fixturePath);
  const now = opts.now ?? ((): string => DEFAULT_TWIN_NOW);
  const rooms = new Map<string, VideoRoom>(fixture.rooms.map((r) => [r.id, r]));
  const roomIdByName = new Map<string, string>(fixture.rooms.map((r) => [r.name, r.id]));
  const roomIdByAppointment = new Map<string, string>();
  const appointmentByKey = new Map<string, string>();
  let nextRoomSeq = rooms.size + 1;
  let nextGrantSeq = 1;
  let nextEgressSeq = 1;

  for (const room of fixture.rooms) {
    if (room.appointmentId !== null) roomIdByAppointment.set(room.appointmentId, room.id);
  }

  const getExisting = (roomId: string): VideoRoom => {
    const id = requireRoomName(roomId, 'roomId');
    const room = rooms.get(id);
    if (room === undefined) throw new LiveVideoAdapterError('NOT_FOUND', `room "${id}" does not exist.`);
    return room;
  };

  const insertRoom = (input: CreateRoomInput): VideoRoom => {
    const norm = normalizeCreateInput(input);
    if (roomIdByName.has(norm.name)) {
      throw new LiveVideoAdapterError('CONFLICT', `room name "${norm.name}" already exists.`);
    }
    const id = `room-${nextRoomSeq++}`;
    const createdAt = parseUtcMs(now(), 'clock').iso;
    const room: VideoRoom = {
      id,
      name: norm.name,
      kind: norm.kind,
      status: 'scheduled',
      appointmentId: norm.appointmentId,
      hostRef: norm.hostRef,
      maxParticipants: norm.maxParticipants,
      participantRefs: [],
      emptyTimeoutSeconds: norm.emptyTimeoutSeconds,
      recording: null,
      createdAt,
      startedAt: null,
      endedAt: null,
      durationSeconds: null,
      metadata: norm.metadata,
    };
    rooms.set(id, room);
    roomIdByName.set(norm.name, id);
    if (norm.appointmentId !== null) roomIdByAppointment.set(norm.appointmentId, id);
    return room;
  };

  return {
    async ingestAppointmentBooked(actor, event) {
      requireCap(actor, 'rooms.join');
      const norm = normalizeAppointmentEvent(event);
      const priorApt = appointmentByKey.get(norm.idempotencyKey);
      if (priorApt !== undefined && priorApt !== norm.appointmentId) {
        throw new LiveVideoAdapterError('CONFLICT', `idempotencyKey "${norm.idempotencyKey}" already bound to another appointment.`);
      }
      const existingId = roomIdByAppointment.get(norm.appointmentId);
      if (existingId !== undefined) {
        appointmentByKey.set(norm.idempotencyKey, norm.appointmentId);
        return getExisting(existingId);
      }
      const room = insertRoom(norm.createInput);
      appointmentByKey.set(norm.idempotencyKey, norm.appointmentId);
      return room;
    },

    async createRoom(actor, input) {
      requireCap(actor, 'rooms.join');
      return insertRoom(input);
    },

    async listRooms(actor) {
      requireCap(actor, 'rooms.join');
      return [...rooms.values()].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    },

    async getRoom(actor, roomId) {
      requireCap(actor, 'rooms.join');
      return getExisting(roomId);
    },

    async issueJoinGrant(actor, input) {
      requireCap(actor, 'rooms.join');
      const room = getExisting(input.roomId);
      const joined = prepareJoin(room, input);
      const issued = parseUtcMs(now(), 'clock');
      const updated: VideoRoom = {
        ...room,
        status: 'active',
        startedAt: room.startedAt ?? issued.iso,
        participantRefs: joined.participantRefs,
      };
      rooms.set(updated.id, updated);
      return buildJoinGrant({
        room: updated,
        participantRef: joined.participantRef,
        role: joined.role,
        ttlSeconds: joined.ttlSeconds,
        issuedAtIso: issued.iso,
        issuedAtMs: issued.ms,
        grantSeq: nextGrantSeq++,
        serverUrl: DEFAULT_TWIN_SERVER_URL,
        signingKey: DEFAULT_TWIN_SIGNING_KEY,
      });
    },

    async startRecording(actor, input) {
      requireCap(actor, 'rooms.record');
      const room = getExisting(input.roomId);
      const outputPath = validateStartRecording(room, input);
      const startedAt = parseUtcMs(now(), 'clock').iso;
      const next: VideoRoom = {
        ...room,
        recording: {
          egressId: `egress-${nextEgressSeq++}`,
          status: 'active',
          outputPath,
          consentGiven: true,
          startedAt,
          stoppedAt: null,
        },
      };
      rooms.set(next.id, next);
      return next;
    },

    async stopRecording(actor, roomId) {
      requireCap(actor, 'rooms.record');
      const room = getExisting(roomId);
      const active = assertActiveRecording(room);
      const stoppedAt = parseUtcMs(now(), 'clock').iso;
      const next: VideoRoom = {
        ...room,
        recording: { ...active, status: 'stopped', stoppedAt },
      };
      rooms.set(next.id, next);
      return next;
    },

    async endRoom(actor, roomId) {
      requireCap(actor, 'rooms.join');
      const room = getExisting(roomId);
      if (room.status === 'ended') return room;
      const ended = parseUtcMs(now(), 'clock');
      const { next, event } = finalizeEndedRoom(room, ended.iso, ended.ms);
      rooms.set(next.id, next);
      opts.onOutboxEvent?.(event);
      return next;
    },
  };
}

async function failFor(res: Response, what: string): Promise<never> {
  let detail = '';
  try {
    const rawText = await res.text();
    const parsed = parseJson(rawText);
    if (isRecord(parsed) && typeof parsed['msg'] === 'string') {
      detail = redactSecrets(parsed['msg']);
    }
  } catch {
    detail = '';
  }
  const msg = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
  if (res.status === 401 || res.status === 403) throw new LiveVideoAdapterError('DENIED', msg);
  if (res.status === 404) throw new LiveVideoAdapterError('NOT_FOUND', msg);
  if (res.status === 409) throw new LiveVideoAdapterError('CONFLICT', msg);
  if (res.status === 400 || res.status === 422) throw new LiveVideoAdapterError('BAD_INPUT', msg);
  throw new LiveVideoAdapterError('UPSTREAM', msg);
}

/** Unified adapter factory: flips seamlessly from twin -> live LiveKit Twirp API. */
export function createLiveVideoAdapter(cfg: LiveVideoAdapterConfig): LiveVideoPort {
  if (cfg.mode === 'twin') return createLiveVideoTwin(cfg);
  const { httpBase, wsBase } = assertLiveBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = cfg.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new LiveVideoAdapterError('MISCONFIGURED', 'requestTimeoutMs must be a positive integer.');
  }
  const tokenEnvName = cfg.apiTokenEnv?.trim() ?? '';
  if (tokenEnvName === '') {
    throw new LiveVideoAdapterError('MISCONFIGURED', 'live mode requires apiTokenEnv.');
  }
  const apiToken = process.env[tokenEnvName] ?? '';
  if (apiToken === '') {
    throw new LiveVideoAdapterError('MISCONFIGURED', `environment variable "${tokenEnvName}" is empty or unset.`);
  }
  const now = cfg.now ?? ((): string => DEFAULT_TWIN_NOW);
  const invokeFetch = cfg.fetchImpl;
  const rooms = new Map<string, VideoRoom>();
  const roomIdByName = new Map<string, string>();
  const roomIdByAppointment = new Map<string, string>();
  const appointmentByKey = new Map<string, string>();
  let nextGrantSeq = 1;

  const postTwirp = async (path: string, body: Readonly<Record<string, unknown>>, what: string): Promise<unknown> => {
    const url = `${httpBase}${path}`;
    const res = invokeFetch !== undefined
      ? await invokeFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiToken}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
      : await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiToken}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
    if (!res.ok) return failFor(res, what);
    return parseJson(await res.text());
  };

  const createUpstreamRoom = async (input: CreateRoomInput): Promise<VideoRoom> => {
    const norm = normalizeCreateInput(input);
    if (roomIdByName.has(norm.name)) {
      throw new LiveVideoAdapterError('CONFLICT', `room name "${norm.name}" already exists.`);
    }
    const raw = await postTwirp(
      '/twirp/livekit.RoomService/CreateRoom',
      {
        name: norm.name,
        empty_timeout: norm.emptyTimeoutSeconds,
        max_participants: norm.maxParticipants,
        metadata: norm.metadata,
      },
      'failed creating LiveKit room',
    );
    const createdAt = parseUtcMs(now(), 'clock').iso;
    const base = decodeTwirpRoom(raw, undefined, createdAt);
    const room: VideoRoom = {
      ...base,
      kind: norm.kind,
      status: 'scheduled',
      appointmentId: norm.appointmentId,
      hostRef: norm.hostRef,
      maxParticipants: norm.maxParticipants,
      emptyTimeoutSeconds: norm.emptyTimeoutSeconds,
      metadata: norm.metadata,
      createdAt,
      startedAt: null,
    };
    rooms.set(room.id, room);
    roomIdByName.set(room.name, room.id);
    if (norm.appointmentId !== null) roomIdByAppointment.set(norm.appointmentId, room.id);
    return room;
  };

  const requireRoom = (roomId: string): VideoRoom => {
    const id = requireRoomName(roomId, 'roomId');
    const existing = rooms.get(id);
    if (existing === undefined) throw new LiveVideoAdapterError('NOT_FOUND', `room "${id}" does not exist.`);
    return existing;
  };

  return {
    async ingestAppointmentBooked(actor, event) {
      requireCap(actor, 'rooms.join');
      const norm = normalizeAppointmentEvent(event);
      const priorApt = appointmentByKey.get(norm.idempotencyKey);
      if (priorApt !== undefined && priorApt !== norm.appointmentId) {
        throw new LiveVideoAdapterError('CONFLICT', `idempotencyKey "${norm.idempotencyKey}" already bound to another appointment.`);
      }
      const existingId = roomIdByAppointment.get(norm.appointmentId);
      if (existingId !== undefined) {
        appointmentByKey.set(norm.idempotencyKey, norm.appointmentId);
        return requireRoom(existingId);
      }
      const room = await createUpstreamRoom(norm.createInput);
      appointmentByKey.set(norm.idempotencyKey, norm.appointmentId);
      return room;
    },

    async createRoom(actor, input) {
      requireCap(actor, 'rooms.join');
      return createUpstreamRoom(input);
    },

    async listRooms(actor) {
      requireCap(actor, 'rooms.join');
      const data = await postTwirp('/twirp/livekit.RoomService/ListRooms', {}, 'failed listing LiveKit rooms');
      if (!isRecord(data) || !Array.isArray(data['rooms'])) {
        throw new LiveVideoAdapterError('UPSTREAM', 'LiveKit ListRooms response missing rooms array.');
      }
      const stamp = parseUtcMs(now(), 'clock').iso;
      for (const item of data['rooms']) {
        if (!isRecord(item)) throw new LiveVideoAdapterError('UPSTREAM', 'LiveKit room payload must be an object.');
        const sid = typeof item['sid'] === 'string' ? item['sid'] : '';
        const name = typeof item['name'] === 'string' ? item['name'] : '';
        const prev = rooms.get(sid) ?? (roomIdByName.has(name) ? rooms.get(roomIdByName.get(name) ?? '') : undefined);
        const decoded = decodeTwirpRoom(item, prev, stamp);
        rooms.set(decoded.id, decoded);
        roomIdByName.set(decoded.name, decoded.id);
      }
      return [...rooms.values()].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    },

    async getRoom(actor, roomId) {
      requireCap(actor, 'rooms.join');
      const id = requireRoomName(roomId, 'roomId');
      const known = rooms.get(id);
      if (known !== undefined) return known;
      const data = await postTwirp(
        '/twirp/livekit.RoomService/ListRooms',
        { names: [id] },
        'failed fetching LiveKit room',
      );
      if (!isRecord(data) || !Array.isArray(data['rooms'])) {
        throw new LiveVideoAdapterError('UPSTREAM', 'LiveKit ListRooms response missing rooms array.');
      }
      const match = data['rooms'].find((item) => isRecord(item) && (item['sid'] === id || item['name'] === id));
      if (match === undefined) throw new LiveVideoAdapterError('NOT_FOUND', `room "${id}" does not exist.`);
      const decoded = decodeTwirpRoom(match, undefined, parseUtcMs(now(), 'clock').iso);
      rooms.set(decoded.id, decoded);
      roomIdByName.set(decoded.name, decoded.id);
      return decoded;
    },

    async issueJoinGrant(actor, input) {
      requireCap(actor, 'rooms.join');
      const room = requireRoom(input.roomId);
      const joined = prepareJoin(room, input);
      const issued = parseUtcMs(now(), 'clock');
      const updated: VideoRoom = {
        ...room,
        status: 'active',
        startedAt: room.startedAt ?? issued.iso,
        participantRefs: joined.participantRefs,
      };
      rooms.set(updated.id, updated);
      return buildJoinGrant({
        room: updated,
        participantRef: joined.participantRef,
        role: joined.role,
        ttlSeconds: joined.ttlSeconds,
        issuedAtIso: issued.iso,
        issuedAtMs: issued.ms,
        grantSeq: nextGrantSeq++,
        serverUrl: wsBase,
        signingKey: apiToken,
      });
    },

    async startRecording(actor, input) {
      requireCap(actor, 'rooms.record');
      const room = requireRoom(input.roomId);
      const outputPath = validateStartRecording(room, input);
      const raw = await postTwirp(
        '/twirp/livekit.Egress/StartRoomCompositeEgress',
        { room_name: room.name, file_outputs: [{ filepath: outputPath }] },
        'failed starting LiveKit recording egress',
      );
      if (!isRecord(raw)) throw new LiveVideoAdapterError('UPSTREAM', 'LiveKit egress response must be an object.');
      const egressId = requireRoomName(raw['egress_id'], 'egress.egress_id');
      const startedAt = parseUtcMs(now(), 'clock').iso;
      const next: VideoRoom = {
        ...room,
        recording: { egressId, status: 'active', outputPath, consentGiven: true, startedAt, stoppedAt: null },
      };
      rooms.set(next.id, next);
      return next;
    },

    async stopRecording(actor, roomId) {
      requireCap(actor, 'rooms.record');
      const room = requireRoom(roomId);
      const active = assertActiveRecording(room);
      await postTwirp(
        '/twirp/livekit.Egress/StopEgress',
        { egress_id: active.egressId },
        'failed stopping LiveKit recording egress',
      );
      const stoppedAt = parseUtcMs(now(), 'clock').iso;
      const next: VideoRoom = {
        ...room,
        recording: { ...active, status: 'stopped', stoppedAt },
      };
      rooms.set(next.id, next);
      return next;
    },

    async endRoom(actor, roomId) {
      requireCap(actor, 'rooms.join');
      const room = requireRoom(roomId);
      if (room.status === 'ended') return room;
      if (room.recording !== null && room.recording.status === 'active') {
        await postTwirp(
          '/twirp/livekit.Egress/StopEgress',
          { egress_id: room.recording.egressId },
          'failed stopping active LiveKit recording egress',
        );
      }
      await postTwirp(
        '/twirp/livekit.RoomService/DeleteRoom',
        { room: room.name },
        'failed deleting LiveKit room',
      );
      const ended = parseUtcMs(now(), 'clock');
      const { next, event } = finalizeEndedRoom(room, ended.iso, ended.ms);
      rooms.set(next.id, next);
      cfg.onOutboxEvent?.(event);
      return next;
    },
  };
}
