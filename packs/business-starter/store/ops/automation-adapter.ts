// Reference OSS Adapter: `automation` (Activepieces MIT container service) with seamless twin -> live switch.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findSecrets, isRecord, parseJson, redact, sha256 } from '../../../../packages/contract/contract.api.ts';
import type { ActorContext, AdapterMode } from '../index.ts';

export type { ActorContext, AdapterMode };

export type AutomationCapability = 'flows.read' | 'flows.write' | 'flows.run';
export type AutomationErrorCode =
  | 'DENIED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'BAD_INPUT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'SECRET_DETECTED'
  | 'MISCONFIGURED'
  | 'UPSTREAM';
export type FlowStatus = 'draft' | 'enabled' | 'disabled' | 'archived';
export type FlowRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
export type ConsumedOutboxTopic = 'outbox.event.delivered';
export type AutomationOutboxTopic = 'automation.run.completed';

export const AUTOMATION_CAPABILITIES: readonly AutomationCapability[] = [
  'flows.read',
  'flows.write',
  'flows.run',
];
export const CONSUMED_OUTBOX_TOPIC: ConsumedOutboxTopic = 'outbox.event.delivered';
export const EMITTED_OUTBOX_TOPIC: AutomationOutboxTopic = 'automation.run.completed';

export const AUTOMATION_LIMITS = {
  maxStepsPerFlow: 25,
  maxPayloadBytes: 65_536,
  defaultTimeoutMs: 5_000,
  maxTimeoutMs: 30_000,
  maxIdLength: 128,
  defaultTwinNow: '2026-12-25T09:00:00Z',
} as const;

export const DEFAULT_AUTOMATION_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins',
  'automation',
  'fixture.json',
);

export interface FlowStep {
  readonly id: string;
  readonly name: string;
  readonly action: string;
  readonly requiredCapabilities: readonly string[];
  readonly config: Readonly<Record<string, unknown>>;
}

export interface Flow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly status: FlowStatus;
  readonly triggerTopic: ConsumedOutboxTopic;
  readonly eventFilter: string | null;
  readonly steps: readonly FlowStep[];
  readonly requiredCapabilities: readonly string[];
  readonly ownerSeat: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FlowRun {
  readonly id: string;
  readonly flowId: string;
  readonly flowVersion: number;
  readonly status: FlowRunStatus;
  readonly idempotencyKey: string;
  readonly triggerTopic: ConsumedOutboxTopic;
  readonly triggeredBySeat: string;
  readonly payloadHash: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly output: Readonly<Record<string, unknown>> | null;
  readonly errorMessage: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
}

export interface CreateFlowInput {
  readonly id?: string;
  readonly name: string;
  readonly description?: string;
  readonly triggerTopic?: string;
  readonly eventFilter?: string | null;
  readonly steps: readonly FlowStep[];
}

export interface TriggerRunInput {
  readonly flowId: string;
  readonly idempotencyKey: string;
  readonly triggerTopic?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface AdvanceRunDetail {
  readonly output?: Readonly<Record<string, unknown>>;
  readonly errorMessage?: string;
}

export interface DeliveredOutboxEvent {
  readonly topic: ConsumedOutboxTopic;
  readonly idempotencyKey: string;
  readonly eventType?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface AutomationOutboxEvent {
  readonly topic: AutomationOutboxTopic;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface AutomationTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'automation';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly upstream: string;
  readonly flows: readonly Flow[];
  readonly runs: readonly FlowRun[];
}

export interface AutomationAdapterConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly fixturePath?: string;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: AutomationOutboxEvent) => void;
}

export interface AutomationPort {
  listFlows(actor: ActorContext, status?: FlowStatus): Promise<readonly Flow[]>;
  getFlow(actor: ActorContext, flowId: string): Promise<Flow>;
  createFlow(actor: ActorContext, input: CreateFlowInput): Promise<Flow>;
  transitionFlow(actor: ActorContext, flowId: string, nextStatus: FlowStatus): Promise<Flow>;
  listRuns(actor: ActorContext, flowId?: string): Promise<readonly FlowRun[]>;
  getRun(actor: ActorContext, runId: string): Promise<FlowRun>;
  triggerRun(actor: ActorContext, input: TriggerRunInput): Promise<FlowRun>;
  advanceRun(
    actor: ActorContext,
    runId: string,
    nextStatus: FlowRunStatus,
    detail?: AdvanceRunDetail,
  ): Promise<FlowRun>;
  cancelRun(actor: ActorContext, runId: string, reason?: string): Promise<FlowRun>;
  ingestOutboxEvent(actor: ActorContext, event: DeliveredOutboxEvent): Promise<readonly FlowRun[]>;
}

export class AutomationAdapterError extends Error {
  readonly code: AutomationErrorCode;
  constructor(code: AutomationErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'AutomationAdapterError';
    this.code = code;
  }
}

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const FLOW_TRANSITIONS: Readonly<Record<FlowStatus, readonly FlowStatus[]>> = {
  draft: ['enabled', 'archived'],
  enabled: ['disabled', 'archived'],
  disabled: ['enabled', 'archived'],
  archived: [],
};

const RUN_TRANSITIONS: Readonly<Record<FlowRunStatus, readonly FlowRunStatus[]>> = {
  queued: ['running', 'canceled'],
  running: ['succeeded', 'failed', 'canceled'],
  succeeded: [],
  failed: [],
  canceled: [],
};

function requireCap(actor: ActorContext, cap: AutomationCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new AutomationAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function requireAllCaps(actor: ActorContext, required: readonly string[], action: string): void {
  for (const cap of required) {
    if (!actor.capabilities.includes(cap)) {
      throw new AutomationAdapterError(
        'DENIED',
        `seat "${actor.seatId}" cannot ${action}: missing capability "${cap}".`,
      );
    }
  }
}

function requireText(value: unknown, label: string, errCode: AutomationErrorCode = 'BAD_INPUT'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AutomationAdapterError(errCode, `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function requireId(value: unknown, label: string, errCode: AutomationErrorCode = 'BAD_INPUT'): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new AutomationAdapterError(errCode, `${label} must be 1..128 chars of [A-Za-z0-9._:-].`);
  }
  return value;
}

function requireUtcIso(value: unknown, label: string, errCode: AutomationErrorCode = 'BAD_INPUT'): string {
  if (typeof value !== 'string' || !UTC_ISO_RE.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new AutomationAdapterError(errCode, `${label} must be a valid UTC ISO-8601 timestamp.`);
  }
  return value;
}

function requireFlowStatus(value: unknown, label: string, errCode: AutomationErrorCode = 'BAD_INPUT'): FlowStatus {
  if (value === 'draft' || value === 'enabled' || value === 'disabled' || value === 'archived') {
    return value;
  }
  throw new AutomationAdapterError(errCode, `${label} must be draft, enabled, disabled, or archived.`);
}

function requireRunStatus(value: unknown, label: string, errCode: AutomationErrorCode = 'BAD_INPUT'): FlowRunStatus {
  if (value === 'queued' || value === 'running' || value === 'succeeded' || value === 'failed' || value === 'canceled') {
    return value;
  }
  throw new AutomationAdapterError(errCode, `${label} must be queued, running, succeeded, failed, or canceled.`);
}

function requireConsumedTopic(value: unknown, label: string, errCode: AutomationErrorCode = 'BAD_INPUT'): ConsumedOutboxTopic {
  if (value !== CONSUMED_OUTBOX_TOPIC) {
    throw new AutomationAdapterError(errCode, `${label} must equal "${CONSUMED_OUTBOX_TOPIC}".`);
  }
  return CONSUMED_OUTBOX_TOPIC;
}

function isTerminalRunStatus(status: FlowRunStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'canceled';
}

function assertNoSecrets(text: string, label: string): void {
  const hits = findSecrets(text);
  const first = hits[0];
  if (first !== undefined) {
    throw new AutomationAdapterError(
      'SECRET_DETECTED',
      `${label} contains ${first.what} (${first.id}: ${redact(first.match)}).`,
    );
  }
}

function redactSecrets(text: string, token: string): string {
  let cleaned = token === '' ? text : text.replaceAll(token, redact(token));
  const hits = findSecrets(cleaned);
  for (const hit of hits) {
    cleaned = cleaned.replaceAll(hit.match, redact(hit.match));
  }
  return cleaned;
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item));
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      sorted[key] = sortJsonValue(value[key]);
    }
    return sorted;
  }
  return value;
}

function stableSerialize(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

/** Deterministic SHA-256 fingerprint over flow id, trigger topic, and canonicalized payload. */
export function computePayloadHash(
  flowId: string,
  triggerTopic: ConsumedOutboxTopic,
  payload: Readonly<Record<string, unknown>>,
): string {
  return sha256(stableSerialize([flowId, triggerTopic, payload]));
}

function assertSafeRecord(
  value: unknown,
  label: string,
  errCode: AutomationErrorCode = 'BAD_INPUT',
): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) {
    throw new AutomationAdapterError(errCode, `${label} must be a JSON record.`);
  }
  const serialized = stableSerialize(value);
  if (Buffer.byteLength(serialized, 'utf8') > AUTOMATION_LIMITS.maxPayloadBytes) {
    throw new AutomationAdapterError(
      errCode,
      `${label} exceeds ${AUTOMATION_LIMITS.maxPayloadBytes} bytes.`,
    );
  }
  assertNoSecrets(serialized, label);
  return value;
}

function normalizeCapabilities(raw: unknown, label: string, errCode: AutomationErrorCode): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new AutomationAdapterError(errCode, `${label} must be an array of capability strings.`);
  }
  const unique = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    unique.add(requireText(raw[i], `${label}[${i}]`, errCode));
  }
  return [...unique].toSorted();
}

function deriveRequiredCapabilities(steps: readonly FlowStep[]): readonly string[] {
  const unique = new Set<string>();
  for (const step of steps) {
    for (const cap of step.requiredCapabilities) {
      unique.add(cap);
    }
  }
  return [...unique].toSorted();
}

function decodeStep(raw: unknown, label: string, errCode: AutomationErrorCode): FlowStep {
  if (!isRecord(raw)) {
    throw new AutomationAdapterError(errCode, `${label} must be a JSON record.`);
  }
  return {
    id: requireId(raw['id'], `${label}.id`, errCode),
    name: requireText(raw['name'], `${label}.name`, errCode),
    action: requireText(raw['action'], `${label}.action`, errCode),
    requiredCapabilities: normalizeCapabilities(raw['requiredCapabilities'], `${label}.requiredCapabilities`, errCode),
    config: assertSafeRecord(raw['config'], `${label}.config`, errCode),
  };
}

function decodeSteps(raw: unknown, label: string, errCode: AutomationErrorCode): readonly FlowStep[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AutomationAdapterError(errCode, `${label} must contain at least one step.`);
  }
  if (raw.length > AUTOMATION_LIMITS.maxStepsPerFlow) {
    throw new AutomationAdapterError(
      errCode,
      `${label} exceeds max ${AUTOMATION_LIMITS.maxStepsPerFlow} steps.`,
    );
  }
  const seenIds = new Set<string>();
  const steps: FlowStep[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const step = decodeStep(raw[i], `${label}[${i}]`, errCode);
    assertNoSecrets(step.name, `${label}[${i}].name`);
    if (seenIds.has(step.id)) {
      throw new AutomationAdapterError(errCode, `${label} contains duplicate step id "${step.id}".`);
    }
    seenIds.add(step.id);
    steps.push(step);
  }
  return steps;
}

function decodeFlow(raw: unknown, label: string): Flow {
  if (!isRecord(raw)) {
    throw new AutomationAdapterError('UPSTREAM', `${label} must be a JSON record.`);
  }
  const steps = decodeSteps(raw['steps'], `${label}.steps`, 'UPSTREAM');
  const derivedCaps = deriveRequiredCapabilities(steps);
  const declaredCaps = normalizeCapabilities(raw['requiredCapabilities'], `${label}.requiredCapabilities`, 'UPSTREAM');
  if (stableSerialize(declaredCaps) !== stableSerialize(derivedCaps)) {
    throw new AutomationAdapterError(
      'UPSTREAM',
      `${label}.requiredCapabilities must match the union of step capabilities.`,
    );
  }
  const rawFilter = raw['eventFilter'];
  const eventFilter = rawFilter === null
    ? null
    : requireText(rawFilter, `${label}.eventFilter`, 'UPSTREAM');
  const version = raw['version'];
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new AutomationAdapterError('UPSTREAM', `${label}.version must be a positive integer.`);
  }
  const description = typeof raw['description'] === 'string' ? raw['description'] : '';
  assertNoSecrets(description, `${label}.description`);
  return {
    id: requireId(raw['id'], `${label}.id`, 'UPSTREAM'),
    name: requireText(raw['name'], `${label}.name`, 'UPSTREAM'),
    description,
    status: requireFlowStatus(raw['status'], `${label}.status`, 'UPSTREAM'),
    triggerTopic: requireConsumedTopic(raw['triggerTopic'], `${label}.triggerTopic`, 'UPSTREAM'),
    eventFilter,
    steps,
    requiredCapabilities: declaredCaps,
    ownerSeat: requireText(raw['ownerSeat'], `${label}.ownerSeat`, 'UPSTREAM'),
    version,
    createdAt: requireUtcIso(raw['createdAt'], `${label}.createdAt`, 'UPSTREAM'),
    updatedAt: requireUtcIso(raw['updatedAt'], `${label}.updatedAt`, 'UPSTREAM'),
  };
}

function decodeFlowRun(raw: unknown, label: string): FlowRun {
  if (!isRecord(raw)) {
    throw new AutomationAdapterError('UPSTREAM', `${label} must be a JSON record.`);
  }
  const flowVersion = raw['flowVersion'];
  if (typeof flowVersion !== 'number' || !Number.isSafeInteger(flowVersion) || flowVersion < 1) {
    throw new AutomationAdapterError('UPSTREAM', `${label}.flowVersion must be a positive integer.`);
  }
  const payloadHash = raw['payloadHash'];
  if (typeof payloadHash !== 'string' || !SHA256_HEX_RE.test(payloadHash)) {
    throw new AutomationAdapterError('UPSTREAM', `${label}.payloadHash must be a 64-char hex sha256.`);
  }
  const rawOutput = raw['output'];
  const output = rawOutput === null ? null : assertSafeRecord(rawOutput, `${label}.output`, 'UPSTREAM');
  const rawError = raw['errorMessage'];
  const errorMessage = rawError === null ? null : requireText(rawError, `${label}.errorMessage`, 'UPSTREAM');
  if (errorMessage !== null) assertNoSecrets(errorMessage, `${label}.errorMessage`);
  const rawStartedAt = raw['startedAt'];
  const startedAt = rawStartedAt === null ? null : requireUtcIso(rawStartedAt, `${label}.startedAt`, 'UPSTREAM');
  const rawCompletedAt = raw['completedAt'];
  const completedAt = rawCompletedAt === null ? null : requireUtcIso(rawCompletedAt, `${label}.completedAt`, 'UPSTREAM');
  return {
    id: requireId(raw['id'], `${label}.id`, 'UPSTREAM'),
    flowId: requireId(raw['flowId'], `${label}.flowId`, 'UPSTREAM'),
    flowVersion,
    status: requireRunStatus(raw['status'], `${label}.status`, 'UPSTREAM'),
    idempotencyKey: requireId(raw['idempotencyKey'], `${label}.idempotencyKey`, 'UPSTREAM'),
    triggerTopic: requireConsumedTopic(raw['triggerTopic'], `${label}.triggerTopic`, 'UPSTREAM'),
    triggeredBySeat: requireText(raw['triggeredBySeat'], `${label}.triggeredBySeat`, 'UPSTREAM'),
    payloadHash,
    payload: assertSafeRecord(raw['payload'], `${label}.payload`, 'UPSTREAM'),
    output,
    errorMessage,
    startedAt,
    completedAt,
    createdAt: requireUtcIso(raw['createdAt'], `${label}.createdAt`, 'UPSTREAM'),
  };
}

/** Loads and strictly validates a synthetic-only automation twin fixture from disk. */
export function loadAutomationTwinFixture(fixturePath = DEFAULT_AUTOMATION_FIXTURE_PATH): AutomationTwinFixture {
  const raw = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(raw)) {
    throw new AutomationAdapterError('BAD_INPUT', 'automation fixture must be a JSON record.');
  }
  if (raw['schema'] !== 'siso.twin-fixture/1' || raw['block'] !== 'automation') {
    throw new AutomationAdapterError('BAD_INPUT', 'unexpected automation twin fixture schema or block id.');
  }
  if (raw['syntheticOnly'] !== true) {
    throw new AutomationAdapterError('BAD_INPUT', 'automation twin fixture must declare syntheticOnly=true.');
  }
  if (!Array.isArray(raw['flows']) || !Array.isArray(raw['runs'])) {
    throw new AutomationAdapterError('BAD_INPUT', 'automation fixture requires flows and runs arrays.');
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'automation',
    version: requireText(raw['version'], 'fixture.version'),
    syntheticOnly: true,
    upstream: requireText(raw['upstream'], 'fixture.upstream'),
    flows: raw['flows'].map((item, i) => decodeFlow(item, `flows[${i}]`)),
    runs: raw['runs'].map((item, i) => decodeFlowRun(item, `runs[${i}]`)),
  };
}

function buildCompletedEvent(run: FlowRun): AutomationOutboxEvent {
  return {
    topic: EMITTED_OUTBOX_TOPIC,
    idempotencyKey: `completed:${run.idempotencyKey}`,
    payload: {
      runId: run.id,
      flowId: run.flowId,
      flowVersion: run.flowVersion,
      status: run.status,
      triggerTopic: run.triggerTopic,
      completedAt: run.completedAt,
      ...(run.errorMessage !== null ? { errorMessage: run.errorMessage } : {}),
    },
  };
}

function assertFlowTransition(flow: Flow, nextStatus: FlowStatus): void {
  if (!FLOW_TRANSITIONS[flow.status].includes(nextStatus)) {
    throw new AutomationAdapterError(
      'CONFLICT',
      `cannot transition flow "${flow.id}" from "${flow.status}" to "${nextStatus}".`,
    );
  }
}

function assertRunTransition(run: FlowRun, nextStatus: FlowRunStatus): void {
  if (!RUN_TRANSITIONS[run.status].includes(nextStatus)) {
    throw new AutomationAdapterError(
      'CONFLICT',
      `cannot transition run "${run.id}" from "${run.status}" to "${nextStatus}".`,
    );
  }
}

function derivedEventKey(eventKey: string, flowId: string): string {
  const combined = `${eventKey}:${flowId}`;
  if (combined.length <= AUTOMATION_LIMITS.maxIdLength) {
    return combined;
  }
  return `ev-${sha256(combined).slice(0, 32)}`;
}

interface ValidatedCreateFlow {
  readonly id?: string;
  readonly name: string;
  readonly description: string;
  readonly triggerTopic: ConsumedOutboxTopic;
  readonly eventFilter: string | null;
  readonly steps: readonly FlowStep[];
  readonly requiredCapabilities: readonly string[];
}

function validateCreateFlow(actor: ActorContext, input: CreateFlowInput): ValidatedCreateFlow {
  const id = input.id === undefined ? undefined : requireId(input.id, 'id');
  const name = requireText(input.name, 'name');
  assertNoSecrets(name, 'name');
  const description = input.description === undefined ? '' : input.description.trim();
  assertNoSecrets(description, 'description');
  const triggerTopic = input.triggerTopic === undefined
    ? CONSUMED_OUTBOX_TOPIC
    : requireConsumedTopic(input.triggerTopic, 'triggerTopic');
  const eventFilter = input.eventFilter === undefined || input.eventFilter === null
    ? null
    : requireText(input.eventFilter, 'eventFilter');
  const steps = decodeSteps(input.steps, 'steps', 'BAD_INPUT');
  const requiredCapabilities = deriveRequiredCapabilities(steps);
  requireAllCaps(actor, requiredCapabilities, `create flow "${id ?? name}"`);
  return {
    ...(id === undefined ? {} : { id }),
    name,
    description,
    triggerTopic,
    eventFilter,
    steps,
    requiredCapabilities,
  };
}

interface ValidatedTrigger {
  readonly flowId: string;
  readonly idempotencyKey: string;
  readonly triggerTopic: ConsumedOutboxTopic;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payloadHash: string;
}

function validateTrigger(input: TriggerRunInput): ValidatedTrigger {
  const flowId = requireId(input.flowId, 'flowId');
  const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
  const triggerTopic = input.triggerTopic === undefined
    ? CONSUMED_OUTBOX_TOPIC
    : requireConsumedTopic(input.triggerTopic, 'triggerTopic');
  const payload = assertSafeRecord(input.payload, 'payload');
  const payloadHash = computePayloadHash(flowId, triggerTopic, payload);
  return { flowId, idempotencyKey, triggerTopic, payload, payloadHash };
}

function validateAdvanceDetail(detail?: AdvanceRunDetail): {
  readonly output?: Readonly<Record<string, unknown>>;
  readonly errorMessage?: string;
} {
  if (detail === undefined) return {};
  const output = detail.output === undefined ? undefined : assertSafeRecord(detail.output, 'output');
  const errorMessage = detail.errorMessage === undefined ? undefined : requireText(detail.errorMessage, 'errorMessage');
  if (errorMessage !== undefined) assertNoSecrets(errorMessage, 'errorMessage');
  return {
    ...(output === undefined ? {} : { output }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
  };
}

function validateDeliveredEvent(event: DeliveredOutboxEvent): {
  readonly topic: ConsumedOutboxTopic;
  readonly idempotencyKey: string;
  readonly eventType: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
} {
  const topic = requireConsumedTopic(event.topic, 'event.topic');
  const idempotencyKey = requireId(event.idempotencyKey, 'event.idempotencyKey');
  const eventType = event.eventType === undefined ? null : requireText(event.eventType, 'event.eventType');
  const payload = assertSafeRecord(event.payload, 'event.payload');
  return { topic, idempotencyKey, eventType, payload };
}

function matchesDeliveredEvent(flow: Flow, eventType: string | null): boolean {
  return flow.status === 'enabled' && (flow.eventFilter === null || flow.eventFilter === eventType);
}

/** Deterministic offline twin fixture (100% synthetic, zero real PII or network). */
export function createAutomationTwin(
  opts: Pick<AutomationAdapterConfig, 'fixturePath' | 'now' | 'onOutboxEvent'> = {},
): AutomationPort {
  const fixture = loadAutomationTwinFixture(opts.fixturePath);
  const now = opts.now ?? ((): string => AUTOMATION_LIMITS.defaultTwinNow);
  const flows = new Map<string, Flow>(fixture.flows.map((f) => [f.id, f]));
  const runs = new Map<string, FlowRun>(fixture.runs.map((r) => [r.id, r]));
  const runsByKey = new Map<string, { readonly flowId: string; readonly payloadHash: string; readonly runId: string }>();
  let nextFlowSeq = flows.size + 1;
  let nextRunSeq = runs.size + 101;

  for (const run of runs.values()) {
    runsByKey.set(run.idempotencyKey, { flowId: run.flowId, payloadHash: run.payloadHash, runId: run.id });
  }

  const createOrReplayRun = (actor: ActorContext, req: ValidatedTrigger, flow: Flow): FlowRun => {
    const prior = runsByKey.get(req.idempotencyKey);
    if (prior !== undefined) {
      if (prior.flowId !== req.flowId || prior.payloadHash !== req.payloadHash) {
        throw new AutomationAdapterError(
          'IDEMPOTENCY_CONFLICT',
          `idempotencyKey "${req.idempotencyKey}" already used for another run.`,
        );
      }
      const existing = runs.get(prior.runId);
      if (existing !== undefined) return existing;
    }
    if (flow.status !== 'enabled') {
      throw new AutomationAdapterError(
        'CONFLICT',
        `flow "${flow.id}" is "${flow.status}"; only enabled flows can run.`,
      );
    }
    requireAllCaps(actor, flow.requiredCapabilities, `run flow "${flow.id}"`);
    const id = `run-${nextRunSeq++}`;
    const run: FlowRun = {
      id,
      flowId: flow.id,
      flowVersion: flow.version,
      status: 'queued',
      idempotencyKey: req.idempotencyKey,
      triggerTopic: req.triggerTopic,
      triggeredBySeat: actor.seatId,
      payloadHash: req.payloadHash,
      payload: req.payload,
      output: null,
      errorMessage: null,
      startedAt: null,
      completedAt: null,
      createdAt: requireUtcIso(now(), 'clock'),
    };
    runs.set(id, run);
    runsByKey.set(req.idempotencyKey, { flowId: flow.id, payloadHash: req.payloadHash, runId: id });
    return run;
  };

  const applyRunTransition = (run: FlowRun, nextStatus: FlowRunStatus, detail?: AdvanceRunDetail): FlowRun => {
    assertRunTransition(run, nextStatus);
    const cleanDetail = validateAdvanceDetail(detail);
    const timestamp = requireUtcIso(now(), 'clock');
    const terminal = isTerminalRunStatus(nextStatus);
    const next: FlowRun = {
      ...run,
      status: nextStatus,
      startedAt: run.startedAt ?? (nextStatus === 'running' ? timestamp : null),
      completedAt: terminal ? timestamp : null,
      output: cleanDetail.output ?? run.output,
      errorMessage: cleanDetail.errorMessage ?? run.errorMessage,
    };
    runs.set(run.id, next);
    if (terminal) {
      opts.onOutboxEvent?.(buildCompletedEvent(next));
    }
    return next;
  };

  return {
    async listFlows(actor, status) {
      requireCap(actor, 'flows.read');
      const filter = status === undefined ? null : requireFlowStatus(status, 'status');
      return [...flows.values()]
        .filter((f) => filter === null || f.status === filter)
        .toSorted((a, b) => a.id.localeCompare(b.id));
    },

    async getFlow(actor, flowId) {
      requireCap(actor, 'flows.read');
      const id = requireId(flowId, 'flowId');
      const flow = flows.get(id);
      if (flow === undefined) {
        throw new AutomationAdapterError('NOT_FOUND', `flow "${id}" does not exist.`);
      }
      return flow;
    },

    async createFlow(actor, input) {
      requireCap(actor, 'flows.write');
      const valid = validateCreateFlow(actor, input);
      const id = valid.id ?? `flow-${nextFlowSeq++}`;
      if (flows.has(id)) {
        throw new AutomationAdapterError('CONFLICT', `flow "${id}" already exists.`);
      }
      const ts = requireUtcIso(now(), 'clock');
      const flow: Flow = {
        id,
        name: valid.name,
        description: valid.description,
        status: 'draft',
        triggerTopic: valid.triggerTopic,
        eventFilter: valid.eventFilter,
        steps: valid.steps,
        requiredCapabilities: valid.requiredCapabilities,
        ownerSeat: actor.seatId,
        version: 1,
        createdAt: ts,
        updatedAt: ts,
      };
      flows.set(id, flow);
      return flow;
    },

    async transitionFlow(actor, flowId, nextStatus) {
      requireCap(actor, 'flows.write');
      const id = requireId(flowId, 'flowId');
      const target = requireFlowStatus(nextStatus, 'nextStatus');
      const flow = flows.get(id);
      if (flow === undefined) {
        throw new AutomationAdapterError('NOT_FOUND', `flow "${id}" does not exist.`);
      }
      assertFlowTransition(flow, target);
      if (target === 'enabled') {
        requireAllCaps(actor, flow.requiredCapabilities, `enable flow "${id}"`);
      }
      const next: Flow = {
        ...flow,
        status: target,
        updatedAt: requireUtcIso(now(), 'clock'),
      };
      flows.set(id, next);
      return next;
    },

    async listRuns(actor, flowId) {
      requireCap(actor, 'flows.read');
      const filter = flowId === undefined ? null : requireId(flowId, 'flowId');
      return [...runs.values()]
        .filter((r) => filter === null || r.flowId === filter)
        .toSorted((a, b) => a.id.localeCompare(b.id));
    },

    async getRun(actor, runId) {
      requireCap(actor, 'flows.read');
      const id = requireId(runId, 'runId');
      const run = runs.get(id);
      if (run === undefined) {
        throw new AutomationAdapterError('NOT_FOUND', `run "${id}" does not exist.`);
      }
      return run;
    },

    async triggerRun(actor, input) {
      requireCap(actor, 'flows.run');
      const req = validateTrigger(input);
      const flow = flows.get(req.flowId);
      if (flow === undefined) {
        throw new AutomationAdapterError('NOT_FOUND', `flow "${req.flowId}" does not exist.`);
      }
      return createOrReplayRun(actor, req, flow);
    },

    async advanceRun(actor, runId, nextStatus, detail) {
      requireCap(actor, 'flows.run');
      const id = requireId(runId, 'runId');
      const target = requireRunStatus(nextStatus, 'nextStatus');
      const run = runs.get(id);
      if (run === undefined) {
        throw new AutomationAdapterError('NOT_FOUND', `run "${id}" does not exist.`);
      }
      return applyRunTransition(run, target, detail);
    },

    async cancelRun(actor, runId, reason) {
      requireCap(actor, 'flows.run');
      const id = requireId(runId, 'runId');
      const run = runs.get(id);
      if (run === undefined) {
        throw new AutomationAdapterError('NOT_FOUND', `run "${id}" does not exist.`);
      }
      if (run.status === 'canceled') return run;
      const detail = reason === undefined ? undefined : { errorMessage: reason };
      return applyRunTransition(run, 'canceled', detail);
    },

    async ingestOutboxEvent(actor, event) {
      requireCap(actor, 'flows.run');
      const ev = validateDeliveredEvent(event);
      const matched = [...flows.values()]
        .filter((f) => matchesDeliveredEvent(f, ev.eventType))
        .toSorted((a, b) => a.id.localeCompare(b.id));
      for (const flow of matched) {
        requireAllCaps(actor, flow.requiredCapabilities, `run flow "${flow.id}"`);
      }
      const triggered: FlowRun[] = [];
      for (const flow of matched) {
        const key = derivedEventKey(ev.idempotencyKey, flow.id);
        const payloadHash = computePayloadHash(flow.id, ev.topic, ev.payload);
        triggered.push(createOrReplayRun(actor, {
          flowId: flow.id,
          idempotencyKey: key,
          triggerTopic: ev.topic,
          payload: ev.payload,
          payloadHash,
        }, flow));
      }
      return triggered;
    },
  };
}

function validateLiveBaseUrl(raw: string | undefined): string {
  if (raw === undefined || raw.trim().length === 0) {
    throw new AutomationAdapterError(
      'MISCONFIGURED',
      'live mode requires liveBaseUrl pointing to the Activepieces service.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new AutomationAdapterError('MISCONFIGURED', 'liveBaseUrl must be a valid URL.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new AutomationAdapterError('MISCONFIGURED', 'liveBaseUrl must not contain embedded credentials.');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new AutomationAdapterError('MISCONFIGURED', 'liveBaseUrl must not include query strings or fragments.');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!isHttps && !isLocalHttp) {
    throw new AutomationAdapterError(
      'MISCONFIGURED',
      'liveBaseUrl must use https: (or http: on localhost/127.0.0.1/[::1]).',
    );
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

async function failFor(res: Response, what: string, token: string): Promise<never> {
  let detail = '';
  try {
    const rawText = await res.text();
    const parsed = parseJson(rawText);
    if (isRecord(parsed) && typeof parsed['error'] === 'string') {
      detail = redactSecrets(parsed['error'], token);
    }
  } catch {
    detail = '';
  }
  const msg = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
  if (res.status === 401 || res.status === 403) throw new AutomationAdapterError('DENIED', msg);
  if (res.status === 404) throw new AutomationAdapterError('NOT_FOUND', msg);
  if (res.status === 409) throw new AutomationAdapterError('CONFLICT', msg);
  if (res.status === 400 || res.status === 422) throw new AutomationAdapterError('BAD_INPUT', msg);
  throw new AutomationAdapterError('UPSTREAM', msg);
}

/** Unified adapter factory: flips seamlessly from twin -> live Activepieces-shaped HTTP service. */
export function createAutomationAdapter(cfg: AutomationAdapterConfig): AutomationPort {
  if (cfg.mode === 'twin') return createAutomationTwin(cfg);
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = cfg.requestTimeoutMs ?? AUTOMATION_LIMITS.defaultTimeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > AUTOMATION_LIMITS.maxTimeoutMs) {
    throw new AutomationAdapterError(
      'MISCONFIGURED',
      `requestTimeoutMs must be an integer in 1..${AUTOMATION_LIMITS.maxTimeoutMs}.`,
    );
  }
  const token = cfg.apiTokenEnv === undefined ? '' : (process.env[cfg.apiTokenEnv] ?? '');
  const headers = (extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
    ...extra,
  });

  const requestJson = async (
    url: string,
    init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string },
    what: string,
  ): Promise<unknown> => {
    const res = cfg.fetchImpl !== undefined
      ? await cfg.fetchImpl(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      : await fetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    if (!res.ok) return failFor(res, what, token);
    return parseJson(await res.text());
  };

  const fetchFlow = async (flowId: string): Promise<Flow> => {
    const data = await requestJson(
      `${base}/api/v1/flows/${encodeURIComponent(flowId)}`,
      { method: 'GET', headers: headers() },
      'failed fetching flow',
    );
    return decodeFlow(data, 'flow');
  };

  const dispatchWebhook = async (
    flow: Flow,
    idempotencyKey: string,
    triggerTopic: ConsumedOutboxTopic,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<FlowRun> => {
    const data = await requestJson(
      `${base}/api/v1/webhooks/${encodeURIComponent(flow.id)}`,
      {
        method: 'POST',
        headers: headers({ 'idempotency-key': idempotencyKey }),
        body: JSON.stringify({ triggerTopic, payload, idempotencyKey }),
      },
      'failed triggering flow run',
    );
    const run = decodeFlowRun(data, 'flowRun');
    if (isTerminalRunStatus(run.status)) {
      cfg.onOutboxEvent?.(buildCompletedEvent(run));
    }
    return run;
  };

  return {
    async listFlows(actor, status) {
      requireCap(actor, 'flows.read');
      const query = status === undefined ? '' : `?status=${encodeURIComponent(requireFlowStatus(status, 'status'))}`;
      const data = await requestJson(
        `${base}/api/v1/flows${query}`,
        { method: 'GET', headers: headers() },
        'failed listing flows',
      );
      if (!isRecord(data) || !Array.isArray(data['data'])) {
        throw new AutomationAdapterError('UPSTREAM', 'flows response missing data array.');
      }
      return data['data'].map((item, i) => decodeFlow(item, `data[${i}]`));
    },

    async getFlow(actor, flowId) {
      requireCap(actor, 'flows.read');
      return fetchFlow(requireId(flowId, 'flowId'));
    },

    async createFlow(actor, input) {
      requireCap(actor, 'flows.write');
      const valid = validateCreateFlow(actor, input);
      const data = await requestJson(
        `${base}/api/v1/flows`,
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify(valid),
        },
        'failed creating flow',
      );
      return decodeFlow(data, 'flow');
    },

    async transitionFlow(actor, flowId, nextStatus) {
      requireCap(actor, 'flows.write');
      const id = requireId(flowId, 'flowId');
      const target = requireFlowStatus(nextStatus, 'nextStatus');
      const current = await fetchFlow(id);
      assertFlowTransition(current, target);
      if (target === 'enabled') {
        requireAllCaps(actor, current.requiredCapabilities, `enable flow "${id}"`);
      }
      const data = await requestJson(
        `${base}/api/v1/flows/${encodeURIComponent(id)}/status`,
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ status: target }),
        },
        'failed transitioning flow',
      );
      return decodeFlow(data, 'flow');
    },

    async listRuns(actor, flowId) {
      requireCap(actor, 'flows.read');
      const query = flowId === undefined ? '' : `?flowId=${encodeURIComponent(requireId(flowId, 'flowId'))}`;
      const data = await requestJson(
        `${base}/api/v1/flow-runs${query}`,
        { method: 'GET', headers: headers() },
        'failed listing flow runs',
      );
      if (!isRecord(data) || !Array.isArray(data['data'])) {
        throw new AutomationAdapterError('UPSTREAM', 'flow-runs response missing data array.');
      }
      return data['data'].map((item, i) => decodeFlowRun(item, `data[${i}]`));
    },

    async getRun(actor, runId) {
      requireCap(actor, 'flows.read');
      const id = requireId(runId, 'runId');
      const data = await requestJson(
        `${base}/api/v1/flow-runs/${encodeURIComponent(id)}`,
        { method: 'GET', headers: headers() },
        'failed fetching flow run',
      );
      return decodeFlowRun(data, 'flowRun');
    },

    async triggerRun(actor, input) {
      requireCap(actor, 'flows.run');
      const req = validateTrigger(input);
      const flow = await fetchFlow(req.flowId);
      if (flow.status !== 'enabled') {
        throw new AutomationAdapterError(
          'CONFLICT',
          `flow "${flow.id}" is "${flow.status}"; only enabled flows can run.`,
        );
      }
      requireAllCaps(actor, flow.requiredCapabilities, `run flow "${flow.id}"`);
      return dispatchWebhook(flow, req.idempotencyKey, req.triggerTopic, req.payload);
    },

    async advanceRun(actor, runId, nextStatus, detail) {
      requireCap(actor, 'flows.run');
      const id = requireId(runId, 'runId');
      const target = requireRunStatus(nextStatus, 'nextStatus');
      const cleanDetail = validateAdvanceDetail(detail);
      const data = await requestJson(
        `${base}/api/v1/flow-runs/${encodeURIComponent(id)}/status`,
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ status: target, ...cleanDetail }),
        },
        'failed advancing flow run',
      );
      const run = decodeFlowRun(data, 'flowRun');
      if (isTerminalRunStatus(run.status)) {
        cfg.onOutboxEvent?.(buildCompletedEvent(run));
      }
      return run;
    },

    async cancelRun(actor, runId, reason) {
      requireCap(actor, 'flows.run');
      const id = requireId(runId, 'runId');
      const current = await requestJson(
        `${base}/api/v1/flow-runs/${encodeURIComponent(id)}`,
        { method: 'GET', headers: headers() },
        'failed fetching flow run',
      );
      const existing = decodeFlowRun(current, 'flowRun');
      if (existing.status === 'canceled') return existing;
      assertRunTransition(existing, 'canceled');
      const cleanDetail = validateAdvanceDetail(reason === undefined ? undefined : { errorMessage: reason });
      const data = await requestJson(
        `${base}/api/v1/flow-runs/${encodeURIComponent(id)}/status`,
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ status: 'canceled', ...cleanDetail }),
        },
        'failed canceling flow run',
      );
      const run = decodeFlowRun(data, 'flowRun');
      if (isTerminalRunStatus(run.status)) {
        cfg.onOutboxEvent?.(buildCompletedEvent(run));
      }
      return run;
    },

    async ingestOutboxEvent(actor, event) {
      requireCap(actor, 'flows.run');
      const ev = validateDeliveredEvent(event);
      const data = await requestJson(
        `${base}/api/v1/flows?status=enabled`,
        { method: 'GET', headers: headers() },
        'failed listing enabled flows',
      );
      if (!isRecord(data) || !Array.isArray(data['data'])) {
        throw new AutomationAdapterError('UPSTREAM', 'flows response missing data array.');
      }
      const matched = data['data']
        .map((item, i) => decodeFlow(item, `data[${i}]`))
        .filter((f) => matchesDeliveredEvent(f, ev.eventType))
        .toSorted((a, b) => a.id.localeCompare(b.id));
      for (const flow of matched) {
        requireAllCaps(actor, flow.requiredCapabilities, `run flow "${flow.id}"`);
      }
      const triggered: FlowRun[] = [];
      for (const flow of matched) {
        const key = derivedEventKey(ev.idempotencyKey, flow.id);
        triggered.push(await dispatchWebhook(flow, key, ev.topic, ev.payload));
      }
      return triggered;
    },
  };
}
