// Direct unit + contract + wire tests for the Kimai-shaped `timesheets` Bedrock Software Store block.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  TIMESHEETS_BLOCK_ID,
  TIMESHEETS_LIMITS,
  TimesheetsAdapterError,
  computeBillableAmount,
  createTimesheetsAdapter,
  createTimesheetsTwin,
  loadTimesheetsTwinFixture,
  type ApprovalRequestApprovedEvent,
  type MoneyAmount,
  type TimesheetApprovedEvent,
  type TimesheetEntry,
} from './timesheets-adapter.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const FIXTURE_PATH = join(REPO_ROOT, 'twins', 'timesheets', 'fixture.json');

const READER = { seatId: 'seat-r', capabilities: ['timesheets.read'] };
const WRITER = { seatId: 'seat-w', capabilities: ['timesheets.read', 'timesheets.write'] };
const APPROVER = { seatId: 'seat-a', capabilities: ['timesheets.read', 'timesheets.approve'] };
const ADMIN = { seatId: 'seat-adm', capabilities: ['timesheets.read', 'timesheets.write', 'timesheets.approve'] };

const SAMPLE_ENTRY: TimesheetEntry = {
  id: 'ts-live-1',
  projectId: 'proj-north-01',
  seatId: 'seat-w',
  startedAt: '2026-12-11T09:00:00Z',
  endedAt: '2026-12-11T09:20:00Z',
  durationMinutes: 20,
  billable: true,
  note: 'Wire test entry',
  status: 'approved',
  billableAmount: { amountMinor: '4167', currency: 'USD' },
  approvedBySeat: 'seat-a',
  approvedAt: '2026-12-11T10:00:00Z',
  rejectedBySeat: null,
  rejectionReason: null,
  approvalRequestId: 'apr-1',
};

const floatVal: unknown = JSON.parse('12.5');

function expectErr(fn: () => unknown, code: TimesheetsAdapterError['code'], messageRe?: RegExp): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof TimesheetsAdapterError
      && err.name === 'TimesheetsAdapterError'
      && err.code === code
      && (messageRe === undefined || messageRe.test(err.message)),
  );
}

async function expectReject(p: Promise<unknown>, code: TimesheetsAdapterError['code'], status?: number, messageRe?: RegExp): Promise<void> {
  await assert.rejects(p, (err: unknown) => {
    if (!(err instanceof TimesheetsAdapterError) || err.name !== 'TimesheetsAdapterError') return false;
    if (err.code !== code) return false;
    if (status !== undefined && err.status !== status) return false;
    return messageRe === undefined || messageRe.test(err.message);
  });
}

test('computeBillableAmount: exact BigInt half-up rounding and float rejection', () => {
  assert.equal(TIMESHEETS_BLOCK_ID, 'timesheets');
  assert.equal(TIMESHEETS_LIMITS.minDurationMinutes, 1);
  assert.equal(TIMESHEETS_LIMITS.maxDurationMinutes, 1440);
  assert.equal(TIMESHEETS_LIMITS.requestTimeoutMs, 5_000);

  assert.deepEqual(computeBillableAmount(20, { amountMinor: '10000', currency: 'USD' }, true), { amountMinor: '3333', currency: 'USD' });
  assert.deepEqual(computeBillableAmount(20, { amountMinor: '10001', currency: 'USD' }, true), { amountMinor: '3334', currency: 'USD' });
  assert.deepEqual(computeBillableAmount(45, { amountMinor: '10002', currency: 'EUR' }, true), { amountMinor: '7502', currency: 'EUR' });
  assert.deepEqual(computeBillableAmount(1, { amountMinor: '30', currency: 'GBP' }, true), { amountMinor: '1', currency: 'GBP' });
  assert.deepEqual(computeBillableAmount(1, { amountMinor: '29', currency: 'GBP' }, true), { amountMinor: '0', currency: 'GBP' });
  assert.deepEqual(computeBillableAmount(60, { amountMinor: '9007199254740993', currency: 'USD' }, true), {
    amountMinor: '9007199254740993',
    currency: 'USD',
  });
  assert.deepEqual(computeBillableAmount(1440, { amountMinor: '100', currency: 'USD' }, false), { amountMinor: '0', currency: 'USD' });

  const numMoney = { amountMinor: floatVal, currency: 'USD' } as MoneyAmount;
  expectErr(() => computeBillableAmount(60, numMoney, true), 'FLOAT_MONEY', /hourlyRate\.amountMinor/);
  expectErr(() => computeBillableAmount(60, { amountMinor: '12.50', currency: 'USD' }, true), 'FLOAT_MONEY', /hourlyRate\.amountMinor/);
  expectErr(() => computeBillableAmount(60, { amountMinor: '-10', currency: 'USD' }, true), 'FLOAT_MONEY', /hourlyRate\.amountMinor/);
  expectErr(() => computeBillableAmount(60, { amountMinor: '01', currency: 'USD' }, true), 'FLOAT_MONEY', /hourlyRate\.amountMinor/);
  expectErr(() => computeBillableAmount(60, { amountMinor: '100', currency: '' }, true), 'BAD_INPUT', /hourlyRate\.currency/);
  expectErr(() => computeBillableAmount(60, { amountMinor: '100', currency: 'us' }, true), 'BAD_INPUT', /hourlyRate\.currency/);
  expectErr(() => computeBillableAmount(0, { amountMinor: '100', currency: 'USD' }, true), 'BAD_INPUT', /1\.\.1440/);
  expectErr(() => computeBillableAmount(1441, { amountMinor: '100', currency: 'USD' }, true), 'BAD_INPUT', /1\.\.1440/);
  expectErr(() => computeBillableAmount(floatVal as number, { amountMinor: '100', currency: 'USD' }, true), 'BAD_INPUT', /1\.\.1440/);
});

test('loadTimesheetsTwinFixture validates synthetic fixture and rejects tampered fixtures', (t) => {
  const fixture = loadTimesheetsTwinFixture(FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'timesheets');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.projects.length, 2);
  assert.equal(fixture.entries.length, 3);
  assert.deepEqual(fixture.entries.map((e) => e.status), ['approved', 'submitted', 'draft']);

  const dir = mkdtempSync(join(tmpdir(), 'siso-ts-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, val: unknown): string => {
    const p = join(dir, name);
    writeFileSync(p, JSON.stringify(val));
    return p;
  };
  const base = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Record<string, unknown>;
  expectErr(() => loadTimesheetsTwinFixture(write('arr.json', [])), 'BAD_INPUT');
  expectErr(() => loadTimesheetsTwinFixture(write('schema.json', { ...base, schema: 'wrong' })), 'BAD_INPUT');
  expectErr(() => loadTimesheetsTwinFixture(write('block.json', { ...base, block: 'crm' })), 'BAD_INPUT');
  expectErr(() => loadTimesheetsTwinFixture(write('pii.json', { ...base, syntheticOnly: false })), 'BAD_INPUT');
  expectErr(() => loadTimesheetsTwinFixture(write('noarr.json', { ...base, projects: null })), 'BAD_INPUT');
  expectErr(() => loadTimesheetsTwinFixture(write('noent.json', { ...base, entries: 'bad' })), 'BAD_INPUT');
  expectErr(() => loadTimesheetsTwinFixture(write('badproj.json', { ...base, projects: [{}] })), 'BAD_INPUT', /project\.active/);
  expectErr(() => loadTimesheetsTwinFixture(write('badpid.json', {
    ...base,
    projects: [{ id: '', name: 'P', clientRef: 'c', hourlyRate: { amountMinor: '100', currency: 'USD' }, active: true }],
  })), 'BAD_INPUT', /project\.id/);
  expectErr(() => loadTimesheetsTwinFixture(write('badpname.json', {
    ...base,
    projects: [{ id: 'p', name: '', clientRef: 'c', hourlyRate: { amountMinor: '100', currency: 'USD' }, active: true }],
  })), 'BAD_INPUT', /project\.name/);
  expectErr(() => loadTimesheetsTwinFixture(write('badact.json', {
    ...base,
    projects: [{ id: 'p', name: 'P', clientRef: 'c', hourlyRate: { amountMinor: '100', currency: 'USD' }, active: 'yes' }],
  })), 'BAD_INPUT', /project\.active/);
  expectErr(() => loadTimesheetsTwinFixture(write('badmoney.json', {
    ...base,
    projects: [{ id: 'p', name: 'P', clientRef: 'c', hourlyRate: '100', active: true }],
  })), 'BAD_INPUT', /project\.hourlyRate/);
  expectErr(() => loadTimesheetsTwinFixture(write('orphan.json', {
    ...base,
    entries: [{ ...fixture.entries[0], projectId: 'missing' }],
  })), 'BAD_INPUT', /unknown project/);
  expectErr(() => loadTimesheetsTwinFixture(write('drift.json', {
    ...base,
    entries: [{ ...fixture.entries[0], billableAmount: { amountMinor: '1', currency: 'USD' } }],
  })), 'BAD_INPUT', /billableAmount/);
  expectErr(() => loadTimesheetsTwinFixture(write('driftcur.json', {
    ...base,
    entries: [{ ...fixture.entries[0], billableAmount: { amountMinor: '18750', currency: 'EUR' } }],
  })), 'BAD_INPUT', /billableAmount/);
  expectErr(() => loadTimesheetsTwinFixture(write('overlap.json', {
    ...base,
    entries: [fixture.entries[0], { ...fixture.entries[0], id: 'ts-dup' }],
  })), 'OVERLAP');
  expectErr(() => loadTimesheetsTwinFixture(write('badstatus.json', {
    ...base,
    entries: [{ ...fixture.entries[0], status: 'bogus' }],
  })), 'BAD_INPUT', /Unknown timesheet status/);
  expectErr(() => loadTimesheetsTwinFixture(write('emptystatus.json', {
    ...base,
    entries: [{ ...fixture.entries[0], status: '' }],
  })), 'BAD_INPUT', /entry\.status/);
  expectErr(() => loadTimesheetsTwinFixture(write('badent.json', { ...base, entries: [null] })), 'BAD_INPUT');
  expectErr(() => loadTimesheetsTwinFixture(write('badstart.json', {
    ...base,
    entries: [{ ...fixture.entries[0], startedAt: '' }],
  })), 'BAD_INPUT', /entry\.startedAt must be a non-empty/);
  expectErr(() => loadTimesheetsTwinFixture(write('badstartfmt.json', {
    ...base,
    entries: [{ ...fixture.entries[0], startedAt: 'bad-ts' }],
  })), 'BAD_INPUT', /entry\.startedAt must be an ISO/);
  expectErr(() => loadTimesheetsTwinFixture(write('badend.json', {
    ...base,
    entries: [{ ...fixture.entries[0], endedAt: '' }],
  })), 'BAD_INPUT', /entry\.endedAt/);
  expectErr(() => loadTimesheetsTwinFixture(write('badeid.json', {
    ...base,
    entries: [{ ...fixture.entries[0], id: '' }],
  })), 'BAD_INPUT', /entry\.id/);
  expectErr(() => loadTimesheetsTwinFixture(write('badepid.json', {
    ...base,
    entries: [{ ...fixture.entries[0], projectId: '' }],
  })), 'BAD_INPUT', /entry\.projectId/);
  expectErr(() => loadTimesheetsTwinFixture(write('badeseat.json', {
    ...base,
    entries: [{ ...fixture.entries[0], seatId: '' }],
  })), 'BAD_INPUT', /entry\.seatId/);
  expectErr(() => loadTimesheetsTwinFixture(write('badeamt.json', {
    ...base,
    entries: [{ ...fixture.entries[0], billableAmount: null }],
  })), 'BAD_INPUT', /entry\.billableAmount/);
  expectErr(() => loadTimesheetsTwinFixture(write('baddur.json', {
    ...base,
    entries: [{ ...fixture.entries[0], durationMinutes: '90' }],
  })), 'BAD_INPUT', /entry\.durationMinutes/);
  expectErr(() => loadTimesheetsTwinFixture(write('badbill.json', {
    ...base,
    entries: [{ ...fixture.entries[0], billable: 'true' }],
  })), 'BAD_INPUT', /entry\.billable/);
  expectErr(() => loadTimesheetsTwinFixture(write('badnote.json', {
    ...base,
    entries: [{ ...fixture.entries[0], note: 42 }],
  })), 'BAD_INPUT', /entry\.note/);
  expectErr(() => loadTimesheetsTwinFixture(write('badopt1.json', {
    ...base,
    entries: [{ ...fixture.entries[0], approvedBySeat: '   ' }],
  })), 'BAD_INPUT', /entry\.approvedBySeat/);
  expectErr(() => loadTimesheetsTwinFixture(write('badopt2.json', {
    ...base,
    entries: [{ ...fixture.entries[0], approvedAt: '   ' }],
  })), 'BAD_INPUT', /entry\.approvedAt/);
  expectErr(() => loadTimesheetsTwinFixture(write('badopt3.json', {
    ...base,
    entries: [{ ...fixture.entries[0], rejectedBySeat: '   ' }],
  })), 'BAD_INPUT', /entry\.rejectedBySeat/);
  expectErr(() => loadTimesheetsTwinFixture(write('badopt4.json', {
    ...base,
    entries: [{ ...fixture.entries[0], rejectionReason: '   ' }],
  })), 'BAD_INPUT', /entry\.rejectionReason/);
  expectErr(() => loadTimesheetsTwinFixture(write('badopt5.json', {
    ...base,
    entries: [{ ...fixture.entries[0], approvalRequestId: '   ' }],
  })), 'BAD_INPUT', /entry\.approvalRequestId/);
  const rejectedFixture = loadTimesheetsTwinFixture(write('rej.json', {
    ...base,
    entries: [{ ...fixture.entries[0], status: 'rejected' }, { ...fixture.entries[0], id: 'ts-dup' }],
  }));
  assert.equal(rejectedFixture.entries[0]?.status, 'rejected');
});

test('twin mode: RBAC, lifecycle, overlap detection, idempotency, summary, and approval event intake', async () => {
  const events: TimesheetApprovedEvent[] = [];
  const twin = createTimesheetsAdapter({
    mode: 'twin',
    fixture: loadTimesheetsTwinFixture(FIXTURE_PATH),
    nowIso: () => '2026-12-10T15:00:00Z',
    onOutboxEvent: (ev) => events.push(ev),
  });

  await expectReject(twin.listProjects({ seatId: 'x', capabilities: [] }), 'DENIED');
  await expectReject(twin.listEntries({ seatId: 'x', capabilities: [] }), 'DENIED');
  await expectReject(twin.summarizeBillable({ seatId: 'x', capabilities: [] }), 'DENIED');
  await expectReject(twin.logEntry(READER, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T14:00:00Z', endedAt: '2026-12-10T14:30:00Z',
    durationMinutes: 30, billable: true, note: 'n', idempotencyKey: 'ts-k0',
  }), 'DENIED');
  await expectReject(twin.submitEntry(READER, 'ts-003'), 'DENIED');
  await expectReject(twin.approveEntry(WRITER, { entryId: 'ts-002', idempotencyKey: 'ts-ak0' }), 'DENIED');
  await expectReject(twin.rejectEntry(WRITER, { entryId: 'ts-002', reason: 'no' }), 'DENIED');

  assert.equal((await twin.listProjects(READER)).length, 2);
  assert.equal((await twin.listEntries(READER)).length, 3);
  assert.equal((await twin.listEntries(READER, { projectId: 'proj-harbor-02' })).length, 1);
  assert.equal((await twin.listEntries(READER, { seatId: 'seat-synthetic-a' })).length, 2);
  assert.equal((await twin.listEntries(READER, { status: 'submitted' })).length, 1);

  // Back-to-back adjacent range for seat-synthetic-a (11:45 -> 12:15) must succeed; overlapping range must fail.
  const writerA = { seatId: 'seat-synthetic-a', capabilities: ['timesheets.read', 'timesheets.write'] };
  const e1 = await twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T11:45:00Z', endedAt: '2026-12-10T12:15:00Z',
    durationMinutes: 30, billable: true, note: 'Adjacent block', idempotencyKey: 'ts-k1',
  });
  assert.deepEqual(e1, {
    id: 'ts-004', projectId: 'proj-north-01', seatId: 'seat-synthetic-a',
    startedAt: '2026-12-10T11:45:00Z', endedAt: '2026-12-10T12:15:00Z',
    durationMinutes: 30, billable: true, note: 'Adjacent block', status: 'draft',
    billableAmount: { amountMinor: '6250', currency: 'USD' },
    approvedBySeat: null, approvedAt: null, rejectedBySeat: null, rejectionReason: null, approvalRequestId: null,
  });
  const e1Replay = await twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T11:45:00Z', endedAt: '2026-12-10T12:15:00Z',
    durationMinutes: 30, billable: true, note: 'Adjacent block', idempotencyKey: 'ts-k1',
  });
  assert.equal(e1Replay.id, e1.id);
  await expectReject(twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T11:45:00Z', endedAt: '2026-12-10T12:15:00Z',
    durationMinutes: 30, billable: true, note: 'Changed note', idempotencyKey: 'ts-k1',
  }), 'IDEMPOTENCY_CONFLICT');
  await expectReject(twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T11:30:00Z', endedAt: '2026-12-10T12:00:00Z',
    durationMinutes: 30, billable: true, note: 'Overlap', idempotencyKey: 'ts-k2',
  }), 'OVERLAP');
  await expectReject(twin.logEntry(writerA, {
    projectId: 'missing', startedAt: '2026-12-10T16:00:00Z', endedAt: '2026-12-10T16:30:00Z',
    durationMinutes: 30, billable: true, note: 'Missing proj', idempotencyKey: 'ts-k3',
  }), 'NOT_FOUND');
  await expectReject(twin.logEntry(writerA, {
    projectId: '', startedAt: '2026-12-10T16:00:00Z', endedAt: '2026-12-10T16:30:00Z',
    durationMinutes: 30, billable: true, note: 'No proj', idempotencyKey: 'ts-k3b',
  }), 'BAD_INPUT', undefined, /projectId/);
  await expectReject(twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T16:00:00Z', endedAt: '2026-12-10T16:30:00Z',
    durationMinutes: 30, billable: true, note: 'No key', idempotencyKey: '',
  }), 'BAD_INPUT', undefined, /idempotencyKey/);
  await expectReject(twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T16:00:00', endedAt: '2026-12-10T16:30:00Z',
    durationMinutes: 30, billable: true, note: 'No Z', idempotencyKey: 'ts-k4',
  }), 'BAD_INPUT', undefined, /startedAt/);
  await expectReject(twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T16:00:00Z', endedAt: '2026-12-10T16:30:00',
    durationMinutes: 30, billable: true, note: 'End no Z', idempotencyKey: 'ts-k4b',
  }), 'BAD_INPUT', undefined, /endedAt/);
  await expectReject(twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T16:00:00Z', endedAt: '2026-12-10T16:31:00Z',
    durationMinutes: 30, billable: true, note: 'Mismatch', idempotencyKey: 'ts-k5',
  }), 'BAD_INPUT', undefined, /endedAt - startedAt/);
  await expectReject(twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T16:00:00Z', endedAt: '2026-12-10T16:30:00Z',
    durationMinutes: 30, billable: true, note: 'x'.repeat(501), idempotencyKey: 'ts-k6',
  }), 'BAD_INPUT', undefined, /500/);
  await expectReject(twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-02-30T10:00:00Z', endedAt: '2026-02-30T10:30:00Z',
    durationMinutes: 30, billable: true, note: 'Bad cal', idempotencyKey: 'ts-k7',
  }), 'BAD_INPUT', undefined, /calendar/);
  const maxNote = 'x'.repeat(500);
  const nonBill = await twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T17:00:00Z', endedAt: '2026-12-10T17:20:00Z',
    durationMinutes: 20, billable: false, note: maxNote, idempotencyKey: 'ts-k8',
  });
  assert.deepEqual(nonBill.billableAmount, { amountMinor: '0', currency: 'USD' });
  assert.equal(nonBill.note.length, 500);

  // Submit -> reject -> resubmit -> approve lifecycle + terminal lock.
  await expectReject(twin.submitEntry(WRITER, 'missing'), 'NOT_FOUND');
  await expectReject(twin.submitEntry(WRITER, 'ts-001'), 'TERMINAL_LOCK');
  await expectReject(twin.submitEntry(WRITER, 'ts-002'), 'INVALID_STATE');
  await expectReject(twin.approveEntry(APPROVER, { entryId: '', idempotencyKey: 'ts-ak1' }), 'BAD_INPUT', undefined, /entryId/);
  await expectReject(twin.approveEntry(APPROVER, { entryId: 'ts-002', idempotencyKey: '' }), 'BAD_INPUT', undefined, /idempotencyKey/);
  await expectReject(twin.approveEntry(APPROVER, { entryId: 'missing', idempotencyKey: 'ts-ak1' }), 'NOT_FOUND');
  await expectReject(twin.approveEntry(APPROVER, { entryId: 'ts-001', idempotencyKey: 'ts-ak2' }), 'TERMINAL_LOCK');
  await expectReject(twin.approveEntry(APPROVER, { entryId: 'ts-003', idempotencyKey: 'ts-ak3' }), 'INVALID_STATE');
  await expectReject(twin.rejectEntry(APPROVER, { entryId: '', reason: 'r' }), 'BAD_INPUT', undefined, /entryId/);
  await expectReject(twin.rejectEntry(APPROVER, { entryId: 'ts-002', reason: '' }), 'BAD_INPUT', undefined, /reason/);
  await expectReject(twin.rejectEntry(APPROVER, { entryId: 'missing', reason: 'r' }), 'NOT_FOUND');
  await expectReject(twin.rejectEntry(APPROVER, { entryId: 'ts-001', reason: 'r' }), 'TERMINAL_LOCK');
  await expectReject(twin.rejectEntry(APPROVER, { entryId: 'ts-003', reason: 'r' }), 'INVALID_STATE');

  const submitted = await twin.submitEntry(WRITER, e1.id);
  assert.equal(submitted.status, 'submitted');
  const rejected = await twin.rejectEntry(APPROVER, { entryId: e1.id, reason: 'Clarify scope' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.rejectedBySeat, 'seat-a');
  assert.equal(rejected.rejectionReason, 'Clarify scope');

  // While rejected, another entry on the same slot is allowed; once placed, resubmitting the rejected one fails overlap.
  const replacement = await twin.logEntry(writerA, {
    projectId: 'proj-north-01', startedAt: '2026-12-10T11:45:00Z', endedAt: '2026-12-10T12:15:00Z',
    durationMinutes: 30, billable: true, note: 'Corrected block', idempotencyKey: 'ts-k9',
  });
  await expectReject(twin.submitEntry(WRITER, e1.id), 'OVERLAP');
  await twin.submitEntry(WRITER, replacement.id);

  // Reject -> resubmit happy path (on ts-002).
  await twin.rejectEntry(APPROVER, { entryId: 'ts-002', reason: 'Fix note' });
  const resubmitted = await twin.submitEntry(WRITER, 'ts-002');
  assert.equal(resubmitted.status, 'submitted');
  assert.equal(resubmitted.rejectedBySeat, null);
  assert.equal(resubmitted.rejectionReason, null);

  const approved = await twin.approveEntry(APPROVER, { entryId: 'ts-002', idempotencyKey: 'ts-ak-ok' });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.approvedAt, '2026-12-10T15:00:00Z');
  assert.equal(approved.approvedBySeat, 'seat-a');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    topic: 'timesheets.entry.approved',
    idempotencyKey: 'ts-ak-ok',
    payload: {
      entryId: 'ts-002', projectId: 'proj-north-01', seatId: 'seat-synthetic-a',
      durationMinutes: 45, billable: true, amountMinor: '9375', currency: 'USD',
      approvedBySeat: 'seat-a', approvalRequestId: null,
    },
  });

  // Approve replay returns identical entry without second event; conflict rejected.
  const replayed = await twin.approveEntry(APPROVER, { entryId: 'ts-002', idempotencyKey: 'ts-ak-ok' });
  assert.equal(replayed.id, 'ts-002');
  assert.equal(events.length, 1);
  await expectReject(twin.approveEntry(APPROVER, {
    entryId: 'ts-002', idempotencyKey: 'ts-ak-ok', approvalRequestId: 'apr-diff',
  }), 'IDEMPOTENCY_CONFLICT');

  // Consume approval.request.approved for replacement entry.
  const approvalEvent: ApprovalRequestApprovedEvent = {
    topic: 'approval.request.approved',
    idempotencyKey: 'ts-ev-1',
    payload: { entryId: replacement.id, approvalRequestId: 'apr-99', approvedBySeat: 'seat-director' },
  };
  const consumed = await twin.ingestApprovalApproved(APPROVER, approvalEvent);
  assert.equal(consumed.status, 'approved');
  assert.equal(consumed.approvedBySeat, 'seat-director');
  assert.equal(consumed.approvalRequestId, 'apr-99');
  assert.equal(events.length, 2);
  await expectReject(twin.ingestApprovalApproved(APPROVER, {
    ...approvalEvent,
    topic: 'other.topic' as 'approval.request.approved',
  }), 'BAD_INPUT');
  await expectReject(twin.ingestApprovalApproved(APPROVER, {
    ...approvalEvent, idempotencyKey: '',
  }), 'BAD_INPUT', undefined, /event\.idempotencyKey/);
  await expectReject(twin.ingestApprovalApproved(APPROVER, {
    ...approvalEvent, payload: { ...approvalEvent.payload, entryId: '' },
  }), 'BAD_INPUT', undefined, /event\.payload\.entryId/);
  await expectReject(twin.ingestApprovalApproved(APPROVER, {
    ...approvalEvent, payload: { ...approvalEvent.payload, approvalRequestId: '' },
  }), 'BAD_INPUT', undefined, /event\.payload\.approvalRequestId/);
  await expectReject(twin.ingestApprovalApproved(APPROVER, {
    ...approvalEvent, payload: { ...approvalEvent.payload, approvedBySeat: '' },
  }), 'BAD_INPUT', undefined, /event\.payload\.approvedBySeat/);

  const summary = await twin.summarizeBillable(READER);
  assert.deepEqual(summary, [
    {
      projectId: 'proj-harbor-02', currency: 'USD',
      approvedMinutes: 0, approvedAmountMinor: '0',
      pendingMinutes: 20, pendingAmountMinor: '5000', entryCount: 1,
    },
    {
      projectId: 'proj-north-01', currency: 'USD',
      approvedMinutes: 165, approvedAmountMinor: '34375',
      pendingMinutes: 0, pendingAmountMinor: '0', entryCount: 5,
    },
  ]);
  const filteredSummary = await twin.summarizeBillable(READER, { projectId: 'proj-harbor-02' });
  assert.equal(filteredSummary.length, 1);
  assert.equal(filteredSummary[0]?.projectId, 'proj-harbor-02');

  // Default twin seed matches twins/timesheets/fixture.json verbatim.
  const fixture = loadTimesheetsTwinFixture(FIXTURE_PATH);
  const defaultTwin = createTimesheetsTwin();
  assert.deepEqual(await defaultTwin.listProjects(READER), fixture.projects);
  assert.deepEqual(await defaultTwin.listEntries(READER), fixture.entries);
  const autoApproved = await defaultTwin.approveEntry(APPROVER, { entryId: 'ts-002', idempotencyKey: 'ts-def-1' });
  assert.equal(autoApproved.approvedAt, '2026-12-10T12:00:00Z');
});

test('live mode: config validation, HTTPS enforcement, mocked Kimai HTTP wire, errors, and timeout', async (t) => {
  expectErr(() => createTimesheetsAdapter({ mode: 'live' }), 'MISCONFIGURED');
  expectErr(() => createTimesheetsAdapter({ mode: 'live', liveBaseUrl: 'not a url' }), 'MISCONFIGURED');
  expectErr(() => createTimesheetsAdapter({ mode: 'live', liveBaseUrl: 'http://kimai.example.com' }), 'MISCONFIGURED');
  expectErr(() => createTimesheetsAdapter({ mode: 'live', liveBaseUrl: 'ftp://127.0.0.1:8080' }), 'MISCONFIGURED');
  expectErr(() => createTimesheetsAdapter({
    mode: 'live', liveBaseUrl: 'https://kimai.example.com', apiTokenEnv: 'MISSING_TS_TOKEN_ENV_TEST',
  }), 'MISCONFIGURED');

  // Loopback HTTP allowed without token.
  const loopback = createTimesheetsAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:9000/' });
  assert.ok(loopback);
  const localhost = createTimesheetsAdapter({ mode: 'live', liveBaseUrl: 'http://localhost:9000' });
  assert.ok(localhost);

  const prevToken = process.env['TEST_KIMAI_TOKEN'];
  process.env['TEST_KIMAI_TOKEN'] = 'test-token-1';
  t.after(() => {
    if (prevToken === undefined) delete process.env['TEST_KIMAI_TOKEN'];
    else process.env['TEST_KIMAI_TOKEN'] = prevToken;
  });

  const events: TimesheetApprovedEvent[] = [];
  const calls: Array<{
    url: string; method: string | undefined; contentType: string | null;
    auth: string | null; key: string | null; redirect: string | undefined;
    hasSignal: boolean; body: string | null;
  }> = [];
  type MockMode = 'ok' | '300' | 'redirect' | '401' | '403' | '404' | '409' | '422' | '500' | 'badjson' | 'badarr' | 'timeout' | 'neterr';
  let mode: MockMode = 'ok';
  let cancelled = 0;

  const mockRes = (status: number, bodyText: string): Response => {
    const res = new Response(bodyText, { status, headers: { 'content-type': 'application/json' } });
    const origCancel = res.body?.cancel.bind(res.body);
    if (res.body && origCancel) {
      t.mock.method(res.body, 'cancel', async () => {
        cancelled += 1;
        await origCancel();
      });
    }
    return res;
  };

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hdrs = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method,
      contentType: hdrs.get('content-type'),
      auth: hdrs.get('authorization'),
      key: hdrs.get('idempotency-key'),
      redirect: init?.redirect,
      hasSignal: init?.signal instanceof AbortSignal,
      body: typeof init?.body === 'string' ? init.body : null,
    });
    if (mode === 'timeout') {
      const e = new Error('timed out');
      e.name = 'TimeoutError';
      throw e;
    }
    if (mode === 'neterr') throw new Error('ECONNRESET');
    if (mode === '300') return mockRes(300, '');
    if (mode === 'redirect') return mockRes(302, '');
    if (mode === '401') return mockRes(401, '{}');
    if (mode === '403') return mockRes(403, '{}');
    if (mode === '404') return mockRes(404, '{}');
    if (mode === '409') return mockRes(409, '{}');
    if (mode === '422') return mockRes(422, '{}');
    if (mode === '500') return mockRes(500, '{}');
    if (mode === 'badjson') return mockRes(200, '{nope');
    if (mode === 'badarr') return mockRes(200, '{}');
    if (url.endsWith('/api/projects')) {
      return mockRes(200, JSON.stringify([{
        id: 'proj-north-01', name: 'Live Proj', clientRef: 'c-1',
        hourlyRate: { amountMinor: '12500', currency: 'USD' }, active: true,
      }]));
    }
    if (url.includes('/api/timesheets?')) {
      return mockRes(200, JSON.stringify([SAMPLE_ENTRY]));
    }
    return mockRes(200, JSON.stringify(SAMPLE_ENTRY));
  });

  const live = createTimesheetsAdapter({
    mode: 'live',
    liveBaseUrl: 'https://kimai.example.com/',
    apiTokenEnv: 'TEST_KIMAI_TOKEN',
    timeoutMs: 1200,
    onOutboxEvent: (ev) => events.push(ev),
  });

  const projects = await live.listProjects(ADMIN);
  assert.equal(projects[0]?.id, 'proj-north-01');
  const filtered = await live.listEntries(ADMIN, { projectId: 'proj-north-01', seatId: 'seat-w', status: 'approved' });
  assert.equal(filtered[0]?.id, 'ts-live-1');
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.contentType, 'application/json');
  assert.equal(calls[0]?.hasSignal, true);
  assert.equal(calls[1]?.url, 'https://kimai.example.com/api/timesheets?project=proj-north-01&user=seat-w&status=approved');

  await expectReject(live.logEntry(ADMIN, {
    projectId: 'proj-north-01', startedAt: 'bad-ts', endedAt: '2026-12-11T09:20:00Z',
    durationMinutes: 20, billable: true, note: 'Bad', idempotencyKey: 'ts-lk-bad',
  }), 'BAD_INPUT', undefined, /startedAt/);
  assert.equal(calls.length, 2);

  const logged = await live.logEntry(ADMIN, {
    projectId: 'proj-north-01', startedAt: '2026-12-11T09:00:00Z', endedAt: '2026-12-11T09:20:00Z',
    durationMinutes: 20, billable: true, note: 'Wire test entry', idempotencyKey: 'ts-lk1',
  });
  assert.equal(logged.id, 'ts-live-1');
  assert.equal(calls[2]?.method, 'POST');
  assert.deepEqual(JSON.parse(calls[2]?.body ?? '{}'), {
    projectId: 'proj-north-01', seatId: 'seat-adm', startedAt: '2026-12-11T09:00:00Z',
    endedAt: '2026-12-11T09:20:00Z', durationMinutes: 20, billable: true, note: 'Wire test entry',
  });

  await expectReject(live.submitEntry(ADMIN, ''), 'BAD_INPUT', undefined, /entryId/);
  await live.submitEntry(ADMIN, 'ts-live-1');
  assert.equal(calls[3]?.method, 'POST');
  assert.equal(calls[3]?.url, 'https://kimai.example.com/api/timesheets/ts-live-1/submit');

  await expectReject(live.approveEntry(ADMIN, { entryId: '', idempotencyKey: 'k' }), 'BAD_INPUT', undefined, /entryId/);
  await expectReject(live.approveEntry(ADMIN, { entryId: 'ts-live-1', idempotencyKey: '' }), 'BAD_INPUT', undefined, /idempotencyKey/);
  const approvedLive = await live.approveEntry(ADMIN, { entryId: 'ts-live-1', idempotencyKey: 'ts-lk2', approvalRequestId: 'apr-1' });
  assert.equal(approvedLive.id, 'ts-live-1');
  assert.equal(calls[4]?.method, 'POST');

  await expectReject(live.rejectEntry(ADMIN, { entryId: '', reason: 'Fix' }), 'BAD_INPUT', undefined, /entryId/);
  await expectReject(live.rejectEntry(ADMIN, { entryId: 'ts-live-1', reason: '' }), 'BAD_INPUT', undefined, /reason/);
  const rejectedLive = await live.rejectEntry(ADMIN, { entryId: 'ts-live-1', reason: 'Fix' });
  assert.equal(rejectedLive.id, 'ts-live-1');
  assert.equal(calls[5]?.method, 'POST');
  assert.equal(calls[5]?.url, 'https://kimai.example.com/api/timesheets/ts-live-1/reject');
  assert.deepEqual(JSON.parse(calls[5]?.body ?? '{}'), { rejectedBySeat: 'seat-adm', reason: 'Fix' });

  await live.ingestApprovalApproved(ADMIN, {
    topic: 'approval.request.approved',
    idempotencyKey: 'ts-lk3',
    payload: { entryId: 'ts-live-1', approvalRequestId: 'apr-live-9', approvedBySeat: 'seat-a' },
  });
  assert.deepEqual(JSON.parse(calls[6]?.body ?? '{}'), { approvedBySeat: 'seat-a', approvalRequestId: 'apr-live-9' });

  const sum = await live.summarizeBillable(ADMIN, { projectId: 'proj-north-01' });
  assert.equal(sum[0]?.approvedAmountMinor, '4167');
  assert.equal(events.length, 2);
  assert.equal(events[0]?.idempotencyKey, 'ts-lk2');
  assert.equal(events[1]?.idempotencyKey, 'ts-lk3');
  assert.equal(calls[0]?.auth, 'Bearer test-token-1');
  assert.equal(calls[0]?.redirect, 'manual');
  assert.equal(calls[2]?.key, 'ts-lk1');
  assert.equal(calls[4]?.key, 'ts-lk2');

  // Error mappings & body cancellation.
  const cases: Array<[MockMode, TimesheetsAdapterError['code'], number | undefined]> = [
    ['300', 'UPSTREAM', 300],
    ['redirect', 'UPSTREAM', 302],
    ['401', 'DENIED', 401],
    ['403', 'DENIED', 403],
    ['404', 'NOT_FOUND', 404],
    ['409', 'CONFLICT', 409],
    ['422', 'BAD_INPUT', 422],
    ['500', 'UPSTREAM', 500],
    ['badjson', 'UPSTREAM', undefined],
    ['badarr', 'UPSTREAM', undefined],
    ['timeout', 'TIMEOUT', undefined],
    ['neterr', 'UPSTREAM', undefined],
  ];
  for (const [m, code, status] of cases) {
    mode = m;
    await expectReject(live.listProjects(ADMIN), code, status);
  }
  assert.equal(cancelled, 8);
});
