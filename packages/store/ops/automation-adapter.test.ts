// Unit tests for the automation block adapter (Activepieces shape, twin + live modes, RBAC, idempotency, secrets).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AUTOMATION_CAPABILITIES,
  AUTOMATION_LIMITS,
  AutomationAdapterError,
  CONSUMED_OUTBOX_TOPIC,
  DEFAULT_AUTOMATION_FIXTURE_PATH,
  EMITTED_OUTBOX_TOPIC,
  computePayloadHash,
  createAutomationAdapter,
  createAutomationTwin,
  loadAutomationTwinFixture,
  type ActorContext,
  type AdapterMode,
  type AutomationAdapterConfig,
  type AutomationCapability,
  type AutomationErrorCode,
  type AutomationOutboxEvent,
  type AutomationPort,
  type AutomationTwinFixture,
  type CreateFlowInput,
  type Flow,
  type FlowRun,
} from './automation-adapter.ts';

const READER: ActorContext = { seatId: 'seat-read', capabilities: ['flows.read'] };
const WRITER: ActorContext = { seatId: 'seat-write', capabilities: ['flows.read', 'flows.write', 'flows.run'] };
const RUNNER_ONLY: ActorContext = { seatId: 'seat-run', capabilities: ['flows.read', 'flows.run'] };
const BOOKING_RUNNER: ActorContext = {
  seatId: 'seat-booking',
  capabilities: ['flows.read', 'flows.run', 'bookings.read'],
};
const FULL: ActorContext = {
  seatId: 'seat-full',
  capabilities: ['flows.read', 'flows.write', 'flows.run', 'bookings.read', 'support.read', 'support.reply'],
};
const EMPTY: ActorContext = { seatId: 'seat-none', capabilities: [] };

const SYNTH_SECRET = ['ghp', '1234567890abcdefghijklmnop1234567890'].join('_');
const SYNTH_BEARER = ['demo', 'token', 'value', '99999'].join('-');

const hasErr = (code: AutomationErrorCode, snippet?: string) => (err: unknown): boolean =>
  err instanceof AutomationAdapterError
  && err.name === 'AutomationAdapterError'
  && err.code === code
  && (snippet === undefined || err.message.includes(snippet));

function makeStep(overrides: Partial<Flow['steps'][number]> = {}): Flow['steps'][number] {
  return {
    id: 'step-1',
    name: 'Notify ops',
    action: 'notify.email',
    requiredCapabilities: ['flows.run'],
    config: { recipient: 'ops@example.com' },
    ...overrides,
  };
}

function makeFlow(overrides: Partial<Flow> = {}): Flow {
  const steps = overrides.steps ?? [makeStep()];
  const derived = [...new Set(steps.flatMap((s) => s.requiredCapabilities))].toSorted();
  return {
    id: 'flow-live-1',
    name: 'Live Flow',
    description: 'Runs on delivered events.',
    status: 'enabled',
    triggerTopic: CONSUMED_OUTBOX_TOPIC,
    eventFilter: 'booking.appointment.booked',
    steps,
    requiredCapabilities: overrides.requiredCapabilities ?? derived,
    ownerSeat: 'seat-ops-01',
    version: 1,
    createdAt: '2026-12-20T09:00:00Z',
    updatedAt: '2026-12-20T09:00:00Z',
    ...overrides,
  };
}

function makeRun(overrides: Partial<FlowRun> = {}): FlowRun {
  const payload = overrides.payload ?? { appointmentId: 'apt-9' };
  const flowId = overrides.flowId ?? 'flow-live-1';
  const triggerTopic = overrides.triggerTopic ?? CONSUMED_OUTBOX_TOPIC;
  return {
    id: 'run-live-1',
    flowId,
    flowVersion: 1,
    status: 'queued',
    idempotencyKey: 'idem-live-1',
    triggerTopic,
    triggeredBySeat: 'seat-full',
    payloadHash: overrides.payloadHash ?? computePayloadHash(flowId, triggerTopic, payload),
    payload,
    output: null,
    errorMessage: null,
    startedAt: null,
    completedAt: null,
    createdAt: '2026-12-25T09:00:00Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

void test('constants, types, and computePayloadHash are deterministic and key-order independent', () => {
  assert.deepEqual(AUTOMATION_CAPABILITIES, ['flows.read', 'flows.write', 'flows.run']);
  assert.equal(CONSUMED_OUTBOX_TOPIC, 'outbox.event.delivered');
  assert.equal(EMITTED_OUTBOX_TOPIC, 'automation.run.completed');
  assert.equal(AUTOMATION_LIMITS.maxStepsPerFlow, 25);
  assert.equal(AUTOMATION_LIMITS.maxPayloadBytes, 65_536);

  const h1 = computePayloadHash('flow-a', CONSUMED_OUTBOX_TOPIC, { b: 2, a: { y: 1, x: [3, 4] } });
  const h2 = computePayloadHash('flow-a', CONSUMED_OUTBOX_TOPIC, { a: { x: [3, 4], y: 1 }, b: 2 });
  const h3 = computePayloadHash('flow-b', CONSUMED_OUTBOX_TOPIC, { a: { x: [3, 4], y: 1 }, b: 2 });
  const h4 = computePayloadHash('flow-a', CONSUMED_OUTBOX_TOPIC, { a: { x: [4, 3], y: 1 }, b: 2 });
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.notEqual(h1, h3);
  assert.notEqual(h1, h4);
});

void test('loadAutomationTwinFixture loads synthetic fixture with valid hashes and zero PII', () => {
  const fixture: AutomationTwinFixture = loadAutomationTwinFixture(DEFAULT_AUTOMATION_FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'automation');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.upstream, 'activepieces/activepieces');
  assert.equal(fixture.flows.length, 3);
  assert.equal(fixture.runs.length, 2);

  for (const run of fixture.runs) {
    assert.equal(run.payloadHash, computePayloadHash(run.flowId, run.triggerTopic, run.payload));
  }
  const f0 = fixture.flows[0];
  assert.equal(f0?.id, 'flow-notify-booking');
  assert.equal(f0?.steps.length, 2);
  assert.equal(f0?.updatedAt, '2026-12-20T09:00:00Z');
  const r0 = fixture.runs[0];
  assert.equal(r0?.flowVersion, 1);
  assert.equal(r0?.startedAt, '2026-12-23T09:00:05Z');
  assert.equal(r0?.completedAt, '2026-12-23T09:00:06Z');
  assert.equal(r0?.createdAt, '2026-12-23T09:00:00Z');
  const twin: AutomationPort = createAutomationTwin();
  assert.ok(twin);
  const mode: AdapterMode = 'twin';
  const viaFactory = createAutomationAdapter({ mode });
  assert.ok(viaFactory);
});

void test('loadAutomationTwinFixture strictly rejects malformed fixture records and secrets', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'automation-fixture-test-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  let seq = 0;
  const write = (data: unknown): string => {
    const filePath = join(dir, `f-${seq++}.json`);
    writeFileSync(filePath, JSON.stringify(data), 'utf8');
    return filePath;
  };
  const validFlow = makeFlow({ id: 'flow-f1' });
  const validRun = makeRun({ id: 'run-f1', flowId: 'flow-f1' });
  const base = {
    schema: 'siso.twin-fixture/1',
    block: 'automation',
    version: '0.1.0',
    syntheticOnly: true,
    upstream: 'activepieces/activepieces',
    flows: [validFlow],
    runs: [validRun],
  };

  assert.throws(() => loadAutomationTwinFixture(write(['not-record'])), hasErr('BAD_INPUT', 'JSON record'));
  assert.throws(() => loadAutomationTwinFixture(write({ ...base, schema: 'wrong' })), hasErr('BAD_INPUT', 'schema'));
  assert.throws(() => loadAutomationTwinFixture(write({ ...base, block: 'other' })), hasErr('BAD_INPUT', 'block'));
  assert.throws(() => loadAutomationTwinFixture(write({ ...base, syntheticOnly: false })), hasErr('BAD_INPUT', 'syntheticOnly'));
  assert.throws(() => loadAutomationTwinFixture(write({ ...base, flows: {} })), hasErr('BAD_INPUT', 'arrays'));
  assert.throws(() => loadAutomationTwinFixture(write({ ...base, runs: {} })), hasErr('BAD_INPUT', 'arrays'));
  assert.throws(() => loadAutomationTwinFixture(write({ ...base, version: '  ' })), hasErr('BAD_INPUT', 'fixture.version'));
  assert.throws(() => loadAutomationTwinFixture(write({ ...base, upstream: '' })), hasErr('BAD_INPUT', 'fixture.upstream'));

  assert.throws(() => loadAutomationTwinFixture(write({ ...base, flows: ['x'] })), hasErr('UPSTREAM', 'flows[0]'));
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, requiredCapabilities: ['flows.run', 'extra'] }] })),
    hasErr('UPSTREAM', 'union of step capabilities'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, requiredCapabilities: 'bad' }] })),
    hasErr('UPSTREAM', 'array of capability strings'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, version: 0 }] })),
    hasErr('UPSTREAM', 'version'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, version: 1.5 }] })),
    hasErr('UPSTREAM', 'version'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, status: 'paused' }] })),
    hasErr('UPSTREAM', 'draft, enabled, disabled, or archived'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, triggerTopic: 'other.topic' }] })),
    hasErr('UPSTREAM', CONSUMED_OUTBOX_TOPIC),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, eventFilter: '   ' }] })),
    hasErr('UPSTREAM', 'eventFilter'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, description: `leak ${SYNTH_SECRET}` }] })),
    hasErr('SECRET_DETECTED', 'description'),
  );
  const nonStringDesc = loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, description: 42 }] }));
  assert.equal(nonStringDesc.flows[0]?.description, '');
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, createdAt: 'not-a-date' }] })),
    hasErr('UPSTREAM', 'createdAt'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, createdAt: '2026-13-45T00:00:00Z' }] })),
    hasErr('UPSTREAM', 'createdAt'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, steps: ['bad'] }] })),
    hasErr('UPSTREAM', 'steps[0]'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, id: 'bad id!' }] })),
    hasErr('UPSTREAM', 'flows[0].id'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, name: '   ' }] })),
    hasErr('UPSTREAM', 'flows[0].name'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, updatedAt: 'bad' }] })),
    hasErr('UPSTREAM', 'flows[0].updatedAt'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, steps: [{ ...makeStep(), id: 'bad id' }] }] })),
    hasErr('UPSTREAM', 'steps[0].id'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, steps: [{ ...makeStep(), name: '  ' }] }] })),
    hasErr('UPSTREAM', 'steps[0].name'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, flows: [{ ...validFlow, steps: [{ ...makeStep(), action: '  ' }] }] })),
    hasErr('UPSTREAM', 'steps[0].action'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(
      write({ ...base, flows: [{ ...validFlow, steps: [{ ...makeStep(), requiredCapabilities: 'nope' }] }] }),
    ),
    hasErr('UPSTREAM', 'steps[0].requiredCapabilities'),
  );

  assert.throws(() => loadAutomationTwinFixture(write({ ...base, runs: [null] })), hasErr('UPSTREAM', 'runs[0]'));
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, flowVersion: 0 }] })),
    hasErr('UPSTREAM', 'flowVersion'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, payloadHash: 'short' }] })),
    hasErr('UPSTREAM', '64-char hex'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, status: 'pending' }] })),
    hasErr('UPSTREAM', 'queued, running, succeeded, failed, or canceled'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, output: 'bad' }] })),
    hasErr('UPSTREAM', 'output'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, errorMessage: `oops ${SYNTH_SECRET}` }] })),
    hasErr('SECRET_DETECTED', 'errorMessage'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, startedAt: 'bad' }] })),
    hasErr('UPSTREAM', 'startedAt'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, completedAt: 'bad' }] })),
    hasErr('UPSTREAM', 'completedAt'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, flowId: 'bad id' }] })),
    hasErr('UPSTREAM', 'runs[0].flowId'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, idempotencyKey: 'bad key' }] })),
    hasErr('UPSTREAM', 'runs[0].idempotencyKey'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, triggeredBySeat: '   ' }] })),
    hasErr('UPSTREAM', 'runs[0].triggeredBySeat'),
  );
  assert.throws(
    () => loadAutomationTwinFixture(write({ ...base, runs: [{ ...validRun, createdAt: 'bad' }] })),
    hasErr('UPSTREAM', 'runs[0].createdAt'),
  );
});

void test('twin enforces RBAC for every operation and blocks privilege escalation', async () => {
  const twin = createAutomationTwin();
  const baseCapChecks: readonly AutomationCapability[] = ['flows.read', 'flows.write', 'flows.run'];
  assert.equal(baseCapChecks.length, 3);

  await assert.rejects(() => twin.listFlows(EMPTY), hasErr('DENIED', 'flows.read'));
  await assert.rejects(() => twin.getFlow(EMPTY, 'flow-notify-booking'), hasErr('DENIED', 'flows.read'));
  await assert.rejects(() => twin.listRuns(EMPTY), hasErr('DENIED', 'flows.read'));
  await assert.rejects(() => twin.getRun(EMPTY, 'run-101'), hasErr('DENIED', 'flows.read'));
  await assert.rejects(
    () => twin.createFlow(READER, { name: 'F', steps: [makeStep()] }),
    hasErr('DENIED', 'flows.write'),
  );
  await assert.rejects(
    () => twin.transitionFlow(READER, 'flow-draft-welcome', 'enabled'),
    hasErr('DENIED', 'flows.write'),
  );
  await assert.rejects(
    () => twin.triggerRun(READER, { flowId: 'flow-notify-booking', idempotencyKey: 'k1', payload: {} }),
    hasErr('DENIED', 'flows.run'),
  );
  await assert.rejects(() => twin.advanceRun(READER, 'run-102', 'running'), hasErr('DENIED', 'flows.run'));
  await assert.rejects(() => twin.cancelRun(READER, 'run-102'), hasErr('DENIED', 'flows.run'));
  await assert.rejects(
    () => twin.ingestOutboxEvent(READER, { topic: CONSUMED_OUTBOX_TOPIC, idempotencyKey: 'e1', payload: {} }),
    hasErr('DENIED', 'flows.run'),
  );

  // Writer cannot create a flow declaring a capability they do not hold.
  await assert.rejects(
    () => twin.createFlow(WRITER, {
      name: 'Escalate',
      steps: [makeStep({ requiredCapabilities: ['billing.admin'] })],
    }),
    hasErr('DENIED', 'create flow "Escalate": missing capability "billing.admin"'),
  );

  // Writer without support.reply cannot enable flow-escalation-alert.
  await assert.rejects(
    () => twin.transitionFlow(WRITER, 'flow-escalation-alert', 'enabled'),
    hasErr('DENIED', 'enable flow "flow-escalation-alert": missing capability "support.read"'),
  );

  // Runner without bookings.read cannot trigger flow-notify-booking.
  await assert.rejects(
    () => twin.triggerRun(RUNNER_ONLY, {
      flowId: 'flow-notify-booking',
      idempotencyKey: 'esc-1',
      payload: { appointmentId: 'apt-1' },
    }),
    hasErr('DENIED', 'run flow "flow-notify-booking": missing capability "bookings.read"'),
  );

  // ingestOutboxEvent fails closed BEFORE creating any run if any matched flow exceeds actor caps.
  await twin.transitionFlow(FULL, 'flow-draft-welcome', 'enabled');
  const runsBefore = await twin.listRuns(FULL);
  await assert.rejects(
    () => twin.ingestOutboxEvent(RUNNER_ONLY, {
      topic: CONSUMED_OUTBOX_TOPIC,
      idempotencyKey: 'evt-esc-1',
      eventType: 'booking.appointment.booked',
      payload: { appointmentId: 'apt-9' },
    }),
    hasErr('DENIED', 'run flow "flow-notify-booking": missing capability "bookings.read"'),
  );
  const runsAfter = await twin.listRuns(FULL);
  assert.equal(runsAfter.length, runsBefore.length);
});

void test('twin handles flow CRUD, filtering, validation, secret rejection, and state machine transitions', async () => {
  let clock = '2026-12-25T10:00:00Z';
  const twin = createAutomationTwin({ now: () => clock });

  const all = await twin.listFlows(READER);
  assert.deepEqual(all.map((f) => f.id), ['flow-draft-welcome', 'flow-escalation-alert', 'flow-notify-booking']);
  const enabled = await twin.listFlows(READER, 'enabled');
  assert.deepEqual(enabled.map((f) => f.id), ['flow-notify-booking']);
  await assert.rejects(
    () => twin.listFlows(READER, JSON.parse('"broken"')),
    hasErr('BAD_INPUT', 'draft, enabled, disabled, or archived'),
  );
  assert.equal((await twin.getFlow(READER, 'flow-notify-booking')).version, 1);
  await assert.rejects(() => twin.getFlow(READER, 'missing-flow'), hasErr('NOT_FOUND', 'missing-flow'));
  await assert.rejects(() => twin.getFlow(READER, 'bad id!'), hasErr('BAD_INPUT', 'flowId'));

  const input: CreateFlowInput = {
    name: '  Digest Builder  ',
    description: '  Nightly digest  ',
    eventFilter: 'report.ready',
    steps: [
      makeStep({ id: 's1', requiredCapabilities: ['flows.run', 'bookings.read'] }),
      makeStep({ id: 's2', requiredCapabilities: ['bookings.read'] }),
    ],
  };
  const created = await twin.createFlow(FULL, input);
  assert.equal(created.id, 'flow-4');
  assert.equal(created.name, 'Digest Builder');
  assert.equal(created.description, 'Nightly digest');
  assert.equal(created.status, 'draft');
  assert.equal(created.triggerTopic, CONSUMED_OUTBOX_TOPIC);
  assert.equal(created.eventFilter, 'report.ready');
  assert.deepEqual(created.requiredCapabilities, ['bookings.read', 'flows.run']);
  assert.equal(created.ownerSeat, FULL.seatId);
  assert.equal(created.version, 1);
  assert.equal(created.createdAt, clock);
  assert.equal(created.updatedAt, clock);

  const explicit = await twin.createFlow(WRITER, {
    id: 'flow-custom-1',
    name: 'Custom Flow',
    eventFilter: null,
    steps: [makeStep()],
  });
  assert.equal(explicit.id, 'flow-custom-1');
  assert.equal(explicit.description, '');
  assert.equal(explicit.eventFilter, null);
  await assert.rejects(
    () => twin.createFlow(WRITER, { id: 'flow-custom-1', name: 'Dup', steps: [makeStep()] }),
    hasErr('CONFLICT', 'already exists'),
  );

  // Input validation & secret checks.
  await assert.rejects(() => twin.createFlow(WRITER, { name: '  ', steps: [makeStep()] }), hasErr('BAD_INPUT', 'name'));
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: `bad ${SYNTH_SECRET}`, steps: [makeStep()] }),
    hasErr('SECRET_DETECTED', 'name'),
  );
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', description: `bad ${SYNTH_SECRET}`, steps: [makeStep()] }),
    hasErr('SECRET_DETECTED', 'description'),
  );
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', triggerTopic: 'bad.topic', steps: [makeStep()] }),
    hasErr('BAD_INPUT', `triggerTopic must equal "${CONSUMED_OUTBOX_TOPIC}"`),
  );
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', eventFilter: '   ', steps: [makeStep()] }),
    hasErr('BAD_INPUT', 'eventFilter'),
  );
  const exactMax = await twin.createFlow(WRITER, {
    id: 'flow-exact-max',
    name: 'Exact Max',
    steps: [makeStep({ config: { p: 'x'.repeat(AUTOMATION_LIMITS.maxPayloadBytes - 8) } })],
  });
  assert.equal(exactMax.id, 'flow-exact-max');
  await assert.rejects(
    () => twin.createFlow(WRITER, {
      name: 'Over Max',
      steps: [makeStep({ config: { p: 'x'.repeat(AUTOMATION_LIMITS.maxPayloadBytes - 7) } })],
    }),
    hasErr('BAD_INPUT', 'exceeds 65536 bytes'),
  );
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', steps: [] }),
    hasErr('BAD_INPUT', 'at least one step'),
  );
  const tooMany = Array.from({ length: 26 }, (_, i) => makeStep({ id: `s-${i}` }));
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', steps: tooMany }),
    hasErr('BAD_INPUT', 'max 25 steps'),
  );
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', steps: [makeStep({ id: 'dup' }), makeStep({ id: 'dup' })] }),
    hasErr('BAD_INPUT', 'duplicate step id'),
  );
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', steps: [makeStep({ name: `tok ${SYNTH_SECRET}` })] }),
    hasErr('SECRET_DETECTED', 'steps[0].name'),
  );
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', steps: [makeStep({ config: { key: SYNTH_SECRET } })] }),
    hasErr('SECRET_DETECTED', 'steps[0].config'),
  );
  await assert.rejects(
    () => twin.createFlow(WRITER, { name: 'ok', steps: [makeStep({ config: { big: 'x'.repeat(66_000) } })] }),
    hasErr('BAD_INPUT', 'exceeds 65536 bytes'),
  );

  // State machine: draft -> enabled -> disabled -> enabled -> archived.
  await assert.rejects(() => twin.transitionFlow(WRITER, 'bad id!', 'enabled'), hasErr('BAD_INPUT', 'flowId'));
  await assert.rejects(() => twin.transitionFlow(WRITER, 'missing', 'enabled'), hasErr('NOT_FOUND', 'missing'));
  await assert.rejects(
    () => twin.transitionFlow(WRITER, 'flow-custom-1', 'disabled'),
    hasErr('CONFLICT', 'from "draft" to "disabled"'),
  );
  clock = '2026-12-25T10:01:00Z';
  const fEnabled = await twin.transitionFlow(WRITER, 'flow-custom-1', 'enabled');
  assert.equal(fEnabled.status, 'enabled');
  assert.equal(fEnabled.updatedAt, clock);
  await assert.rejects(
    () => twin.transitionFlow(WRITER, 'flow-custom-1', 'draft'),
    hasErr('CONFLICT', 'from "enabled" to "draft"'),
  );
  assert.equal((await twin.transitionFlow(WRITER, 'flow-custom-1', 'disabled')).status, 'disabled');
  assert.equal((await twin.transitionFlow(WRITER, 'flow-custom-1', 'enabled')).status, 'enabled');
  assert.equal((await twin.transitionFlow(WRITER, 'flow-custom-1', 'archived')).status, 'archived');
  await assert.rejects(
    () => twin.transitionFlow(WRITER, 'flow-custom-1', 'enabled'),
    hasErr('CONFLICT', 'from "archived" to "enabled"'),
  );
  assert.equal((await twin.transitionFlow(WRITER, 'flow-draft-welcome', 'archived')).status, 'archived');
});

void test('twin handles idempotent runs, run lifecycle, outbox emission, and event fan-out', async () => {
  const events: AutomationOutboxEvent[] = [];
  let clock = '2026-12-25T11:00:00Z';
  const twin = createAutomationTwin({ now: () => clock, onOutboxEvent: (ev) => events.push(ev) });

  assert.equal((await twin.listRuns(READER)).length, 2);
  assert.equal((await twin.listRuns(READER, 'flow-notify-booking')).length, 2);
  assert.equal((await twin.listRuns(READER, 'flow-draft-welcome')).length, 0);
  await assert.rejects(() => twin.getRun(READER, 'run-missing'), hasErr('NOT_FOUND', 'run-missing'));
  assert.equal((await twin.getRun(READER, 'run-101')).status, 'succeeded');

  // Seeded idempotency replay succeeds with reordered payload keys.
  const replayedSeed = await twin.triggerRun(BOOKING_RUNNER, {
    flowId: 'flow-notify-booking',
    idempotencyKey: 'seed-run-101',
    payload: { notifyEmail: 'customer-demo@example.com', appointmentId: 'apt-101', eventType: 'booking.appointment.booked' },
  });
  assert.equal(replayedSeed.id, 'run-101');

  // Reusing key with different payload or flowId throws IDEMPOTENCY_CONFLICT.
  await assert.rejects(
    () => twin.triggerRun(BOOKING_RUNNER, {
      flowId: 'flow-notify-booking',
      idempotencyKey: 'seed-run-101',
      payload: { appointmentId: 'apt-different' },
    }),
    hasErr('IDEMPOTENCY_CONFLICT', 'seed-run-101'),
  );
  await assert.rejects(
    () => twin.triggerRun(BOOKING_RUNNER, {
      flowId: 'flow-draft-welcome',
      idempotencyKey: 'seed-run-101',
      payload: { eventType: 'booking.appointment.booked', appointmentId: 'apt-101', notifyEmail: 'customer-demo@example.com' },
    }),
    hasErr('IDEMPOTENCY_CONFLICT', 'seed-run-101'),
  );

  // Disabled/draft/missing flow denials and secret check.
  await assert.rejects(
    () => twin.triggerRun(FULL, { flowId: 'missing', idempotencyKey: 'k-miss', payload: {} }),
    hasErr('NOT_FOUND', 'missing'),
  );
  await assert.rejects(
    () => twin.triggerRun(FULL, { flowId: 'flow-escalation-alert', idempotencyKey: 'k-dis', payload: {} }),
    hasErr('CONFLICT', 'disabled'),
  );
  await assert.rejects(
    () => twin.triggerRun(FULL, { flowId: 'flow-draft-welcome', idempotencyKey: 'k-drf', payload: {} }),
    hasErr('CONFLICT', 'draft'),
  );
  await assert.rejects(
    () => twin.triggerRun(FULL, {
      flowId: 'flow-notify-booking',
      idempotencyKey: 'k-sec',
      payload: { secret: SYNTH_SECRET },
    }),
    hasErr('SECRET_DETECTED', 'payload'),
  );

  await assert.rejects(
    () => twin.triggerRun(FULL, { flowId: 'flow-notify-booking', idempotencyKey: 'bad key!', payload: {} }),
    hasErr('BAD_INPUT', 'idempotencyKey'),
  );
  // Trigger -> running -> succeeded emits outbox event only on terminal transition.
  const badClockTwin = createAutomationTwin({ now: () => 'not-iso' });
  await assert.rejects(
    () => badClockTwin.triggerRun(BOOKING_RUNNER, {
      flowId: 'flow-notify-booking',
      idempotencyKey: 'k-bad-clock',
      payload: {},
    }),
    hasErr('BAD_INPUT', 'clock'),
  );
  const run = await twin.triggerRun(BOOKING_RUNNER, {
    flowId: 'flow-notify-booking',
    idempotencyKey: 'k-happy',
    payload: { appointmentId: 'apt-200' },
  });
  assert.equal(run.id, 'run-103');
  assert.equal(run.status, 'queued');
  assert.equal(run.startedAt, null);
  assert.equal(run.completedAt, null);
  assert.equal(events.length, 0);

  await assert.rejects(() => twin.advanceRun(BOOKING_RUNNER, 'bad id!', 'running'), hasErr('BAD_INPUT', 'runId'));
  await assert.rejects(() => twin.advanceRun(BOOKING_RUNNER, 'run-missing', 'running'), hasErr('NOT_FOUND', 'run-missing'));
  await assert.rejects(
    () => twin.advanceRun(BOOKING_RUNNER, run.id, 'succeeded'),
    hasErr('CONFLICT', 'from "queued" to "succeeded"'),
  );
  clock = '2026-12-25T11:00:05Z';
  const running = await twin.advanceRun(BOOKING_RUNNER, run.id, 'running');
  assert.equal(running.status, 'running');
  assert.equal(running.startedAt, clock);
  assert.equal(running.completedAt, null);
  assert.equal(events.length, 0);

  await assert.rejects(
    () => twin.advanceRun(BOOKING_RUNNER, run.id, 'succeeded', { output: { token: SYNTH_SECRET } }),
    hasErr('SECRET_DETECTED', 'output'),
  );
  await assert.rejects(
    () => twin.advanceRun(BOOKING_RUNNER, run.id, 'failed', { errorMessage: `leak ${SYNTH_SECRET}` }),
    hasErr('SECRET_DETECTED', 'errorMessage'),
  );
  clock = '2026-12-25T11:00:10Z';
  const succeeded = await twin.advanceRun(BOOKING_RUNNER, run.id, 'succeeded', { output: { sent: true } });
  assert.equal(succeeded.status, 'succeeded');
  assert.equal(succeeded.startedAt, '2026-12-25T11:00:05Z');
  assert.equal(succeeded.completedAt, clock);
  assert.deepEqual(succeeded.output, { sent: true });
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    topic: EMITTED_OUTBOX_TOPIC,
    idempotencyKey: 'completed:k-happy',
    payload: {
      runId: run.id,
      flowId: 'flow-notify-booking',
      flowVersion: 1,
      status: 'succeeded',
      triggerTopic: CONSUMED_OUTBOX_TOPIC,
      completedAt: '2026-12-25T11:00:10Z',
    },
  });
  await assert.rejects(
    () => twin.advanceRun(BOOKING_RUNNER, run.id, 'failed'),
    hasErr('CONFLICT', 'from "succeeded" to "failed"'),
  );

  // Failed run emits errorMessage in completion event.
  const run2 = await twin.triggerRun(BOOKING_RUNNER, {
    flowId: 'flow-notify-booking',
    idempotencyKey: 'k-fail',
    payload: { appointmentId: 'apt-201' },
  });
  await twin.advanceRun(BOOKING_RUNNER, run2.id, 'running');
  const failed = await twin.advanceRun(BOOKING_RUNNER, run2.id, 'failed', { errorMessage: 'Upstream timeout' });
  assert.equal(failed.errorMessage, 'Upstream timeout');
  assert.equal(events[1]?.payload['errorMessage'], 'Upstream timeout');

  // Cancel run lifecycle and idempotent repeat cancel.
  await assert.rejects(() => twin.cancelRun(BOOKING_RUNNER, 'missing'), hasErr('NOT_FOUND', 'missing'));
  await assert.rejects(
    () => twin.cancelRun(BOOKING_RUNNER, run.id),
    hasErr('CONFLICT', 'from "succeeded" to "canceled"'),
  );
  const run3 = await twin.triggerRun(BOOKING_RUNNER, {
    flowId: 'flow-notify-booking',
    idempotencyKey: 'k-cancel',
    payload: { appointmentId: 'apt-202' },
  });
  const canceled = await twin.cancelRun(BOOKING_RUNNER, run3.id, 'Manual stop');
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.errorMessage, 'Manual stop');
  assert.equal((await twin.cancelRun(BOOKING_RUNNER, run3.id, 'Ignored')).status, 'canceled');
  await assert.rejects(
    () => twin.advanceRun(BOOKING_RUNNER, run3.id, 'running'),
    hasErr('CONFLICT', 'from "canceled" to "running"'),
  );
  assert.equal(events.length, 3);
  const run4 = await twin.triggerRun(BOOKING_RUNNER, {
    flowId: 'flow-notify-booking',
    idempotencyKey: 'k-cancel-plain',
    payload: { appointmentId: 'apt-203' },
  });
  assert.equal((await twin.cancelRun(BOOKING_RUNNER, run4.id)).errorMessage, null);
  assert.equal(events.length, 4);

  // ingestOutboxEvent matches enabled flows, skips non-matching, dedupes, and handles long keys.
  await twin.transitionFlow(FULL, 'flow-draft-welcome', 'enabled');
  const fanned = await twin.ingestOutboxEvent(BOOKING_RUNNER, {
    topic: CONSUMED_OUTBOX_TOPIC,
    idempotencyKey: 'evt-fan-1',
    eventType: 'booking.appointment.booked',
    payload: { appointmentId: 'apt-300' },
  });
  assert.deepEqual(fanned.map((r) => r.flowId), ['flow-draft-welcome', 'flow-notify-booking']);
  assert.equal(fanned[0]?.idempotencyKey, 'evt-fan-1:flow-draft-welcome');
  assert.equal(fanned[1]?.idempotencyKey, 'evt-fan-1:flow-notify-booking');
  assert.equal(fanned[0]?.triggerTopic, CONSUMED_OUTBOX_TOPIC);
  assert.equal(
    fanned[0]?.payloadHash,
    computePayloadHash('flow-draft-welcome', CONSUMED_OUTBOX_TOPIC, { appointmentId: 'apt-300' }),
  );

  const fannedReplay = await twin.ingestOutboxEvent(BOOKING_RUNNER, {
    topic: CONSUMED_OUTBOX_TOPIC,
    idempotencyKey: 'evt-fan-1',
    eventType: 'booking.appointment.booked',
    payload: { appointmentId: 'apt-300' },
  });
  assert.deepEqual(fannedReplay.map((r) => r.id), fanned.map((r) => r.id));

  // Exact 128-char combined key stays unhashed; >128 chars hashes to ev-<32 hex>.
  const exact128Prefix = 'e'.repeat(AUTOMATION_LIMITS.maxIdLength - 'flow-draft-welcome'.length - 1);
  const exact128 = await twin.ingestOutboxEvent(BOOKING_RUNNER, {
    topic: CONSUMED_OUTBOX_TOPIC,
    idempotencyKey: exact128Prefix,
    eventType: 'other.event',
    payload: { note: 'exact' },
  });
  assert.equal(exact128[0]?.idempotencyKey, `${exact128Prefix}:flow-draft-welcome`);

  // Unmatched eventType only triggers catch-all flow (eventFilter === null).
  const catchAll = await twin.ingestOutboxEvent(BOOKING_RUNNER, {
    topic: CONSUMED_OUTBOX_TOPIC,
    idempotencyKey: 'k'.repeat(120),
    eventType: 'other.event',
    payload: { note: 'hello' },
  });
  assert.equal(catchAll.length, 1);
  assert.equal(catchAll[0]?.flowId, 'flow-draft-welcome');
  assert.match(catchAll[0]?.idempotencyKey ?? '', /^ev-[0-9a-f]{32}$/);
  assert.equal(
    (await twin.ingestOutboxEvent(BOOKING_RUNNER, {
      topic: CONSUMED_OUTBOX_TOPIC,
      idempotencyKey: 'evt-no-type',
      payload: { note: 'no-type' },
    })).map((r) => r.flowId).join(','),
    'flow-draft-welcome',
  );
  await assert.rejects(
    () => twin.ingestOutboxEvent(BOOKING_RUNNER, JSON.parse('{"topic":"wrong.topic","idempotencyKey":"evt-bad","payload":{}}')),
    hasErr('BAD_INPUT', CONSUMED_OUTBOX_TOPIC),
  );
});

void test('live adapter validates base URL and timeout configuration strictly', () => {
  assert.throws(() => createAutomationAdapter({ mode: 'live' }), hasErr('MISCONFIGURED', 'liveBaseUrl'));
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: '   ' }),
    hasErr('MISCONFIGURED', 'liveBaseUrl'),
  );
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }),
    hasErr('MISCONFIGURED', 'valid URL'),
  );
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: 'https://user:pass@automation.example.com' }),
    hasErr('MISCONFIGURED', 'embedded credentials'),
  );
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: 'https://automation.example.com?x=1' }),
    hasErr('MISCONFIGURED', 'query strings'),
  );
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: 'https://automation.example.com#frag' }),
    hasErr('MISCONFIGURED', 'fragments'),
  );
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: 'http://automation.example.com' }),
    hasErr('MISCONFIGURED', 'https:'),
  );
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: 'https://automation.example.com', requestTimeoutMs: 0 }),
    hasErr('MISCONFIGURED', 'requestTimeoutMs'),
  );
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: 'https://automation.example.com', requestTimeoutMs: 30_001 }),
    hasErr('MISCONFIGURED', 'requestTimeoutMs'),
  );
  assert.throws(
    () => createAutomationAdapter({ mode: 'live', liveBaseUrl: 'https://automation.example.com', requestTimeoutMs: 1.5 }),
    hasErr('MISCONFIGURED', 'requestTimeoutMs'),
  );

  assert.ok(createAutomationAdapter({ mode: 'live', liveBaseUrl: 'http://localhost:8080/' }));
  assert.ok(createAutomationAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:8080' }));
  assert.ok(createAutomationAdapter({ mode: 'live', liveBaseUrl: 'http://[::1]:8080' }));
});

void test('live adapter talks to Activepieces endpoints via injected fetchImpl and enforces guards', async (t) => {
  const tokenEnv = 'SISO_AUTOMATION_TEST_TOKEN';
  process.env[tokenEnv] = SYNTH_BEARER;
  t.after(() => {
    delete process.env[tokenEnv];
  });

  const calls: {
    url: string;
    method: string;
    auth: string | null;
    contentType: string | null;
    idem: string | null;
    body: string | null;
    hasSignal: boolean;
  }[] = [];
  const events: AutomationOutboxEvent[] = [];
  const flowEnabled = makeFlow({ id: 'flow-live-1', status: 'enabled', requiredCapabilities: ['bookings.read', 'flows.run'], steps: [
    makeStep({ id: 's1', requiredCapabilities: ['bookings.read', 'flows.run'] }),
  ] });
  const flowDraft = makeFlow({ id: 'flow-draft-1', status: 'draft', requiredCapabilities: ['flows.run'], eventFilter: null });
  const flowEsc = makeFlow({ id: 'flow-esc-1', status: 'enabled', requiredCapabilities: ['support.reply'], steps: [
    makeStep({ id: 's2', requiredCapabilities: ['support.reply'] }),
  ] });
  const flowEscDisabled = makeFlow({ id: 'flow-esc-dis', status: 'disabled', requiredCapabilities: ['support.reply'], steps: [
    makeStep({ id: 's3', requiredCapabilities: ['support.reply'] }),
  ] });
  const runQueued = makeRun({ id: 'run-q', flowId: 'flow-live-1', status: 'queued' });
  const runDone = makeRun({
    id: 'run-d',
    flowId: 'flow-live-1',
    status: 'succeeded',
    startedAt: '2026-12-25T09:00:01Z',
    completedAt: '2026-12-25T09:00:02Z',
  });
  const runCanceled = makeRun({
    id: 'run-c',
    flowId: 'flow-live-1',
    status: 'canceled',
    errorMessage: 'Stop now',
    completedAt: '2026-12-25T09:00:03Z',
  });

  let nextResponse: Response | null = null;
  const routeMap = new Map<string, () => Response>([
    ['GET https://ap.example.com/api/v1/flows', () => jsonResponse({ data: [flowEnabled, flowDraft] })],
    ['GET https://ap.example.com/api/v1/flows?status=enabled', () => jsonResponse({ data: [flowEnabled] })],
    ['GET https://ap.example.com/api/v1/flows/flow-live-1', () => jsonResponse(flowEnabled)],
    ['GET https://ap.example.com/api/v1/flows/flow-draft-1', () => jsonResponse(flowDraft)],
    ['GET https://ap.example.com/api/v1/flows/flow-esc-1', () => jsonResponse(flowEsc)],
    ['GET https://ap.example.com/api/v1/flows/flow-esc-dis', () => jsonResponse(flowEscDisabled)],
    ['POST https://ap.example.com/api/v1/flows', () => jsonResponse(flowDraft, 201)],
    ['POST https://ap.example.com/api/v1/flows/flow-draft-1/status', () => jsonResponse({ ...flowDraft, status: 'enabled' })],
    ['GET https://ap.example.com/api/v1/flow-runs', () => jsonResponse({ data: [runQueued, runDone] })],
    ['GET https://ap.example.com/api/v1/flow-runs?flowId=flow-live-1', () => jsonResponse({ data: [runQueued] })],
    ['GET https://ap.example.com/api/v1/flow-runs/run-q', () => jsonResponse(runQueued)],
    ['GET https://ap.example.com/api/v1/flow-runs/run-d', () => jsonResponse(runDone)],
    ['GET https://ap.example.com/api/v1/flow-runs/run-c', () => jsonResponse(runCanceled)],
    ['POST https://ap.example.com/api/v1/webhooks/flow-live-1', () => jsonResponse(runQueued, 202)],
    ['POST https://ap.example.com/api/v1/flow-runs/run-q/status', () => jsonResponse(runDone)],
  ]);

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input.href : input instanceof Request ? input.url : input;
    const method = init?.method ?? 'GET';
    const hdrs = new Headers(init?.headers);
    calls.push({
      url,
      method,
      auth: hdrs.get('authorization'),
      contentType: hdrs.get('content-type'),
      idem: hdrs.get('idempotency-key'),
      body: typeof init?.body === 'string' ? init.body : null,
      hasSignal: init?.signal !== undefined && init.signal !== null,
    });
    if (nextResponse !== null) {
      const res = nextResponse;
      nextResponse = null;
      return res;
    }
    return routeMap.get(`${method} ${url}`)?.() ?? jsonResponse({ error: 'unexpected route' }, 500);
  };

  const cfg: AutomationAdapterConfig = {
    mode: 'live',
    liveBaseUrl: 'https://ap.example.com///',
    apiTokenEnv: tokenEnv,
    requestTimeoutMs: 4_000,
    fetchImpl,
    onOutboxEvent: (ev) => events.push(ev),
  };
  const adapter = createAutomationAdapter(cfg);

  assert.equal((await adapter.listFlows(READER)).length, 2);
  assert.equal(calls.at(-1)?.contentType, 'application/json');
  assert.equal(calls.at(-1)?.body, null);
  assert.equal((await adapter.listFlows(READER, 'enabled')).length, 1);
  assert.equal((await adapter.getFlow(READER, 'flow-live-1')).id, 'flow-live-1');
  assert.equal(calls.at(-1)?.contentType, 'application/json');
  assert.equal(calls.at(-1)?.auth, `Bearer ${SYNTH_BEARER}`);
  assert.equal((await adapter.createFlow(WRITER, { name: 'New', steps: [makeStep()] })).id, 'flow-draft-1');
  assert.equal(calls.at(-1)?.contentType, 'application/json');
  assert.equal(JSON.parse(calls.at(-1)?.body ?? '{}')['name'], 'New');
  assert.equal((await adapter.transitionFlow(WRITER, 'flow-draft-1', 'enabled')).status, 'enabled');
  assert.equal(calls.at(-1)?.contentType, 'application/json');
  assert.deepEqual(JSON.parse(calls.at(-1)?.body ?? '{}'), { status: 'enabled' });
  await assert.rejects(
    () => adapter.transitionFlow(WRITER, 'flow-draft-1', JSON.parse('"bad"')),
    hasErr('BAD_INPUT', 'nextStatus'),
  );
  await assert.rejects(
    () => adapter.transitionFlow(WRITER, 'flow-esc-dis', 'enabled'),
    hasErr('DENIED', 'enable flow "flow-esc-dis": missing capability "support.reply"'),
  );
  await assert.rejects(
    () => adapter.transitionFlow(WRITER, 'flow-live-1', 'draft'),
    hasErr('CONFLICT', 'from "enabled" to "draft"'),
  );
  assert.equal((await adapter.listRuns(READER)).length, 2);
  assert.equal(calls.at(-1)?.contentType, 'application/json');
  assert.equal(calls.at(-1)?.body, null);
  assert.equal((await adapter.listRuns(READER, 'flow-live-1')).length, 1);
  assert.equal((await adapter.getRun(READER, 'run-q')).id, 'run-q');
  assert.equal(calls.at(-1)?.contentType, 'application/json');
  await assert.rejects(() => adapter.getRun(READER, 'bad id!'), hasErr('BAD_INPUT', 'runId'));

  // Triggering draft flow or unheld-capability flow rejects before hitting webhook.
  await assert.rejects(
    () => adapter.triggerRun(FULL, { flowId: 'flow-draft-1', idempotencyKey: 'k-dr', payload: {} }),
    hasErr('CONFLICT', 'draft'),
  );
  await assert.rejects(
    () => adapter.triggerRun(RUNNER_ONLY, { flowId: 'flow-live-1', idempotencyKey: 'k-esc', payload: {} }),
    hasErr('DENIED', 'bookings.read'),
  );
  assert.equal(calls.filter((c) => c.url.includes('/webhooks/')).length, 0);

  // Queued webhook response does not emit completion event.
  const triggered = await adapter.triggerRun(BOOKING_RUNNER, {
    flowId: 'flow-live-1',
    idempotencyKey: 'k-live-1',
    payload: { appointmentId: 'apt-9' },
  });
  assert.equal(triggered.id, 'run-q');
  assert.equal(events.length, 0);
  const webhookCall = calls.at(-1);
  assert.equal(webhookCall?.idem, 'k-live-1');
  assert.equal(webhookCall?.auth, `Bearer ${SYNTH_BEARER}`);
  assert.equal(webhookCall?.contentType, 'application/json');
  assert.equal(webhookCall?.hasSignal, true);
  assert.deepEqual(JSON.parse(webhookCall?.body ?? '{}'), {
    triggerTopic: CONSUMED_OUTBOX_TOPIC,
    payload: { appointmentId: 'apt-9' },
    idempotencyKey: 'k-live-1',
  });

  // Synchronous terminal webhook response emits completion event.
  nextResponse = jsonResponse(flowEnabled);
  const prevEvents = events.length;
  const origRoute = routeMap.get('POST https://ap.example.com/api/v1/webhooks/flow-live-1');
  routeMap.set('POST https://ap.example.com/api/v1/webhooks/flow-live-1', () => jsonResponse(runDone));
  await adapter.triggerRun(BOOKING_RUNNER, {
    flowId: 'flow-live-1',
    idempotencyKey: 'k-live-sync',
    payload: { appointmentId: 'apt-10' },
  });
  assert.equal(events.length, prevEvents + 1);
  if (origRoute !== undefined) routeMap.set('POST https://ap.example.com/api/v1/webhooks/flow-live-1', origRoute);

  // advanceRun emits on terminal status only.
  await assert.rejects(() => adapter.advanceRun(BOOKING_RUNNER, 'bad id!', 'running'), hasErr('BAD_INPUT', 'runId'));
  const advanced = await adapter.advanceRun(BOOKING_RUNNER, 'run-q', 'succeeded', { output: { ok: true } });
  assert.equal(advanced.status, 'succeeded');
  assert.equal(calls.at(-1)?.contentType, 'application/json');
  assert.deepEqual(JSON.parse(calls.at(-1)?.body ?? '{}'), { status: 'succeeded', output: { ok: true } });
  assert.equal(events.length, 2);
  routeMap.set('POST https://ap.example.com/api/v1/flow-runs/run-q/status', () => jsonResponse({ ...runQueued, status: 'running' }));
  await adapter.advanceRun(BOOKING_RUNNER, 'run-q', 'running');
  assert.equal(events.length, 2);

  // cancelRun idempotent on canceled, conflict on succeeded, posts + emits on queued.
  await assert.rejects(() => adapter.cancelRun(BOOKING_RUNNER, 'bad id!'), hasErr('BAD_INPUT', 'runId'));
  assert.equal((await adapter.cancelRun(BOOKING_RUNNER, 'run-c')).status, 'canceled');
  await assert.rejects(() => adapter.cancelRun(BOOKING_RUNNER, 'run-d'), hasErr('CONFLICT', 'from "succeeded" to "canceled"'));
  routeMap.set('POST https://ap.example.com/api/v1/flow-runs/run-q/status', () => jsonResponse(runCanceled));
  assert.equal((await adapter.cancelRun(BOOKING_RUNNER, 'run-q', 'Stop now')).status, 'canceled');
  assert.equal(calls.at(-1)?.contentType, 'application/json');
  assert.deepEqual(JSON.parse(calls.at(-1)?.body ?? '{}'), { status: 'canceled', errorMessage: 'Stop now' });
  assert.equal(events.length, 3);
  await adapter.cancelRun(BOOKING_RUNNER, 'run-q');
  assert.deepEqual(JSON.parse(calls.at(-1)?.body ?? '{}'), { status: 'canceled' });

  // ingestOutboxEvent filters and fails closed before calling webhooks.
  const dispatched = await adapter.ingestOutboxEvent(BOOKING_RUNNER, {
    topic: CONSUMED_OUTBOX_TOPIC,
    idempotencyKey: 'evt-live-1',
    eventType: 'booking.appointment.booked',
    payload: { appointmentId: 'apt-9' },
  });
  assert.equal(dispatched.length, 1);
  assert.equal(calls.at(-1)?.idem, 'evt-live-1:flow-live-1');
  routeMap.set('GET https://ap.example.com/api/v1/flows?status=enabled', () => jsonResponse({ data: [flowEnabled, flowEsc] }));
  const webhooksBefore = calls.filter((c) => c.url.includes('/webhooks/')).length;
  await assert.rejects(
    () => adapter.ingestOutboxEvent(BOOKING_RUNNER, {
      topic: CONSUMED_OUTBOX_TOPIC,
      idempotencyKey: 'evt-live-esc',
      eventType: 'booking.appointment.booked',
      payload: {},
    }),
    hasErr('DENIED', 'run flow "flow-esc-1": missing capability "support.reply"'),
  );
  assert.equal(calls.filter((c) => c.url.includes('/webhooks/')).length, webhooksBefore);
  routeMap.set('GET https://ap.example.com/api/v1/flows?status=enabled', () => jsonResponse({ data: [flowEnabled] }));

  // Malformed data responses throw UPSTREAM with exact decode labels.
  nextResponse = jsonResponse({ items: [] });
  await assert.rejects(() => adapter.listFlows(READER), hasErr('UPSTREAM', 'missing data array'));
  nextResponse = jsonResponse({ data: ['bad'] });
  await assert.rejects(() => adapter.listFlows(READER), hasErr('UPSTREAM', 'data[0]'));
  nextResponse = jsonResponse('bad');
  await assert.rejects(() => adapter.getFlow(READER, 'flow-live-1'), hasErr('UPSTREAM', 'flow must be'));
  nextResponse = jsonResponse('bad');
  await assert.rejects(() => adapter.createFlow(WRITER, { name: 'Bad', steps: [makeStep()] }), hasErr('UPSTREAM', 'flow must be'));
  routeMap.set('POST https://ap.example.com/api/v1/flows/flow-draft-1/status', () => jsonResponse({ error: 'no' }, 500));
  await assert.rejects(() => adapter.transitionFlow(WRITER, 'flow-draft-1', 'enabled'), hasErr('UPSTREAM', 'failed transitioning flow'));
  routeMap.set('POST https://ap.example.com/api/v1/flows/flow-draft-1/status', () => jsonResponse({ ...flowDraft, status: 'enabled' }));
  nextResponse = jsonResponse({ items: [] });
  await assert.rejects(() => adapter.listRuns(READER), hasErr('UPSTREAM', 'missing data array'));
  nextResponse = jsonResponse({ data: ['bad'] });
  await assert.rejects(() => adapter.listRuns(READER), hasErr('UPSTREAM', 'data[0]'));
  nextResponse = jsonResponse('bad');
  await assert.rejects(() => adapter.advanceRun(BOOKING_RUNNER, 'run-q', 'running'), hasErr('UPSTREAM', 'flowRun must be'));
  nextResponse = jsonResponse({ items: [] });
  await assert.rejects(
    () => adapter.ingestOutboxEvent(BOOKING_RUNNER, { topic: CONSUMED_OUTBOX_TOPIC, idempotencyKey: 'e-bad', payload: {} }),
    hasErr('UPSTREAM', 'missing data array'),
  );
  nextResponse = jsonResponse({ data: ['bad'] });
  await assert.rejects(
    () => adapter.ingestOutboxEvent(BOOKING_RUNNER, { topic: CONSUMED_OUTBOX_TOPIC, idempotencyKey: 'e-bad2', payload: {} }),
    hasErr('UPSTREAM', 'data[0]'),
  );
  // Label assertions for failed upstream calls.
  nextResponse = jsonResponse({ error: 'boom' }, 500);
  await assert.rejects(() => adapter.getFlow(READER, 'flow-live-1'), hasErr('UPSTREAM', 'failed fetching flow (HTTP 500: boom)'));
  nextResponse = jsonResponse({ error: 'boom' }, 500);
  await assert.rejects(() => adapter.listRuns(READER), hasErr('UPSTREAM', 'failed listing flow runs (HTTP 500: boom)'));
  nextResponse = jsonResponse({ error: 'boom' }, 500);
  await assert.rejects(
    () => adapter.advanceRun(BOOKING_RUNNER, 'run-q', 'running'),
    hasErr('UPSTREAM', 'failed advancing flow run (HTTP 500: boom)'),
  );
  nextResponse = jsonResponse({ error: 'boom' }, 500);
  await assert.rejects(
    () => adapter.ingestOutboxEvent(BOOKING_RUNNER, { topic: CONSUMED_OUTBOX_TOPIC, idempotencyKey: 'e-err', payload: {} }),
    hasErr('UPSTREAM', 'failed listing enabled flows (HTTP 500: boom)'),
  );
  nextResponse = jsonResponse({ error: 123 }, 500);
  await assert.rejects(
    () => adapter.getFlow(READER, 'flow-live-1'),
    (err: unknown) => hasErr('UPSTREAM', '(HTTP 500)')(err) && err instanceof Error && !err.message.includes('123'),
  );
  nextResponse = new Response('x', { status: 500 });
  Object.defineProperty(nextResponse, 'text', { value: () => Promise.reject(new Error('stream broken')) });
  await assert.rejects(
    () => adapter.getFlow(READER, 'flow-live-1'),
    (err: unknown) => hasErr('UPSTREAM', '(HTTP 500)')(err) && err instanceof Error && !err.message.includes('stream broken'),
  );
  // cancelRun bad response label and failed canceling label.
  routeMap.set('POST https://ap.example.com/api/v1/flow-runs/run-q/status', () => jsonResponse({ error: 'no' }, 500));
  await assert.rejects(
    () => adapter.cancelRun(BOOKING_RUNNER, 'run-q'),
    hasErr('UPSTREAM', 'failed canceling flow run (HTTP 500: no)'),
  );
  routeMap.set('POST https://ap.example.com/api/v1/flow-runs/run-q/status', () => jsonResponse('bad'));
  await assert.rejects(
    () => adapter.cancelRun(BOOKING_RUNNER, 'run-q'),
    hasErr('UPSTREAM', 'flowRun must be'),
  );
  routeMap.set('GET https://ap.example.com/api/v1/flow-runs/run-q', () => jsonResponse('bad'));
  await assert.rejects(
    () => adapter.cancelRun(BOOKING_RUNNER, 'run-q'),
    hasErr('UPSTREAM', 'flowRun must be'),
  );
  routeMap.set('GET https://ap.example.com/api/v1/flow-runs/run-q', () => jsonResponse(runQueued));
  routeMap.set('POST https://ap.example.com/api/v1/flow-runs/run-q/status', () => jsonResponse(runDone));
  routeMap.set('POST https://ap.example.com/api/v1/flows/flow-draft-1/status', () => jsonResponse('bad'));
  await assert.rejects(
    () => adapter.transitionFlow(WRITER, 'flow-draft-1', 'enabled'),
    hasErr('UPSTREAM', 'flow must be'),
  );
  routeMap.set('POST https://ap.example.com/api/v1/flows/flow-draft-1/status', () => jsonResponse({ ...flowDraft, status: 'enabled' }));

  // HTTP error mapping and token/secret redaction.
  const errorCases: readonly (readonly [number, AutomationErrorCode])[] = [
    [401, 'DENIED'],
    [403, 'DENIED'],
    [404, 'NOT_FOUND'],
    [409, 'CONFLICT'],
    [400, 'BAD_INPUT'],
    [422, 'BAD_INPUT'],
    [502, 'UPSTREAM'],
  ];
  for (const [status, expectedCode] of errorCases) {
    nextResponse = jsonResponse(
      { error: `bad bearer ${SYNTH_BEARER} and ${SYNTH_SECRET}` },
      status,
    );
    await assert.rejects(
      () => adapter.getFlow(READER, 'flow-live-1'),
      (err: unknown) =>
        hasErr(expectedCode, `HTTP ${status}`)(err)
        && err instanceof Error
        && err.message.includes('bad bearer ')
        && err.message.includes('…(')
        && !err.message.includes(SYNTH_BEARER)
        && !err.message.includes(SYNTH_SECRET),
    );
  }
  nextResponse = new Response('not-json', { status: 500 });
  await assert.rejects(() => adapter.getFlow(READER, 'flow-live-1'), hasErr('UPSTREAM', 'HTTP 500'));

  // Without apiTokenEnv, Authorization header is omitted and secrets in errors are still redacted.
  const noAuthHeaders: (string | null)[] = [];
  const noAuthAdapter = createAutomationAdapter({
    mode: 'live',
    liveBaseUrl: 'https://ap.example.com',
    fetchImpl: async (_input, init) => {
      noAuthHeaders.push(new Headers(init?.headers).get('authorization'));
      return jsonResponse({ data: [] });
    },
  });
  await noAuthAdapter.listFlows(READER);
  assert.deepEqual(noAuthHeaders, [null]);
  const noAuthErrAdapter = createAutomationAdapter({
    mode: 'live',
    liveBaseUrl: 'https://ap.example.com',
    fetchImpl: async () => jsonResponse({ error: `leaked ${SYNTH_SECRET}` }, 500),
  });
  await assert.rejects(
    () => noAuthErrAdapter.getFlow(READER, 'flow-live-1'),
    (err: unknown) =>
      hasErr('UPSTREAM', 'leaked ghp_…(')(err) && err instanceof Error && !err.message.includes(SYNTH_SECRET),
  );
});
