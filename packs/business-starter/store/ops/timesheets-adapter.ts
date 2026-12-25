// OSS Adapter: `timesheets` (Kimai unmodified service) with seamless twin -> live switch and BigInt minor-unit billing.
import { readFileSync } from 'node:fs';
import { isRecord, parseJson } from '../../../../packages/contract/contract.api.ts';

export type TimesheetsAdapterMode = 'twin' | 'live';
export type TimesheetCapability = 'timesheets.read' | 'timesheets.write' | 'timesheets.approve';
export type TimesheetStatus = 'draft' | 'submitted' | 'approved' | 'rejected';
export type TimesheetsErrorCode =
  | 'DENIED' | 'NOT_FOUND' | 'BAD_INPUT' | 'CONFLICT' | 'OVERLAP' | 'TERMINAL_LOCK'
  | 'INVALID_STATE' | 'IDEMPOTENCY_CONFLICT' | 'FLOAT_MONEY' | 'MISCONFIGURED' | 'UPSTREAM' | 'TIMEOUT';

export const TIMESHEETS_BLOCK_ID = 'timesheets';
export const TIMESHEETS_LIMITS = {
  minDurationMinutes: 1,
  maxDurationMinutes: 1440,
  maxNoteChars: 500,
  requestTimeoutMs: 5_000,
} as const;

export class TimesheetsAdapterError extends Error {
  readonly code: TimesheetsErrorCode;
  readonly status?: number;
  constructor(code: TimesheetsErrorCode, message: string, status?: number) {
    super(`${code}: ${message}`);
    this.name = 'TimesheetsAdapterError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface TimesheetsActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface MoneyAmount {
  readonly amountMinor: string;
  readonly currency: string;
}

export interface TimesheetProject {
  readonly id: string;
  readonly name: string;
  readonly clientRef: string;
  readonly hourlyRate: MoneyAmount;
  readonly active: boolean;
}

export interface TimesheetEntry {
  readonly id: string;
  readonly projectId: string;
  readonly seatId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMinutes: number;
  readonly billable: boolean;
  readonly note: string;
  readonly status: TimesheetStatus;
  readonly billableAmount: MoneyAmount;
  readonly approvedBySeat: string | null;
  readonly approvedAt: string | null;
  readonly rejectedBySeat: string | null;
  readonly rejectionReason: string | null;
  readonly approvalRequestId: string | null;
}

export interface LogEntryInput {
  readonly projectId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMinutes: number;
  readonly billable: boolean;
  readonly note: string;
  readonly idempotencyKey: string;
}

export interface ApproveEntryInput {
  readonly entryId: string;
  readonly idempotencyKey: string;
  readonly approvalRequestId?: string;
}

export interface RejectEntryInput {
  readonly entryId: string;
  readonly reason: string;
}

export interface ListEntriesFilter {
  readonly projectId?: string;
  readonly seatId?: string;
  readonly status?: TimesheetStatus;
}

export interface ProjectBillableSummary {
  readonly projectId: string;
  readonly currency: string;
  readonly approvedMinutes: number;
  readonly approvedAmountMinor: string;
  readonly pendingMinutes: number;
  readonly pendingAmountMinor: string;
  readonly entryCount: number;
}

export interface TimesheetApprovedEvent {
  readonly topic: 'timesheets.entry.approved';
  readonly idempotencyKey: string;
  readonly payload: {
    readonly entryId: string;
    readonly projectId: string;
    readonly seatId: string;
    readonly durationMinutes: number;
    readonly billable: boolean;
    readonly amountMinor: string;
    readonly currency: string;
    readonly approvedBySeat: string;
    readonly approvalRequestId: string | null;
  };
}

export interface ApprovalRequestApprovedEvent {
  readonly topic: 'approval.request.approved';
  readonly idempotencyKey: string;
  readonly payload: {
    readonly entryId: string;
    readonly approvalRequestId: string;
    readonly approvedBySeat: string;
  };
}

export interface TimesheetsTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'timesheets';
  readonly syntheticOnly: true;
  readonly projects: readonly TimesheetProject[];
  readonly entries: readonly TimesheetEntry[];
}

export interface TimesheetsConfig {
  readonly mode: TimesheetsAdapterMode;
  readonly fixture?: TimesheetsTwinFixture;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly timeoutMs?: number;
  readonly nowIso?: () => string;
  readonly onOutboxEvent?: (ev: TimesheetApprovedEvent) => void;
}

export interface TimesheetsPort {
  listProjects(actor: TimesheetsActorContext): Promise<readonly TimesheetProject[]>;
  listEntries(actor: TimesheetsActorContext, filter?: ListEntriesFilter): Promise<readonly TimesheetEntry[]>;
  logEntry(actor: TimesheetsActorContext, input: LogEntryInput): Promise<TimesheetEntry>;
  submitEntry(actor: TimesheetsActorContext, entryId: string): Promise<TimesheetEntry>;
  approveEntry(actor: TimesheetsActorContext, input: ApproveEntryInput): Promise<TimesheetEntry>;
  rejectEntry(actor: TimesheetsActorContext, input: RejectEntryInput): Promise<TimesheetEntry>;
  summarizeBillable(actor: TimesheetsActorContext, filter?: ListEntriesFilter): Promise<readonly ProjectBillableSummary[]>;
  ingestApprovalApproved(actor: TimesheetsActorContext, event: ApprovalRequestApprovedEvent): Promise<TimesheetEntry>;
}

const INT_MINOR_RE = /^(?:0|[1-9]\d*)$/;
const ISO4217_RE = /^[A-Z]{3}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const STATUS_SET = new Set<TimesheetStatus>(['draft', 'submitted', 'approved', 'rejected']);
const DEFAULT_NOW_ISO = '2026-12-10T12:00:00Z';

function requireCap(actor: TimesheetsActorContext, cap: TimesheetCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new TimesheetsAdapterError('DENIED', `seat "${actor.seatId}" lacks "${cap}".`);
  }
}

function reqStr(v: unknown, label: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new TimesheetsAdapterError('BAD_INPUT', `${label} must be a non-empty string.`);
  }
  return v;
}

function optStr(v: unknown, label: string): string | null {
  if (v === null) return null;
  return reqStr(v, label);
}

function parseMoneyAmount(raw: unknown, label: string): MoneyAmount {
  if (!isRecord(raw)) throw new TimesheetsAdapterError('BAD_INPUT', `${label} must be a money object.`);
  const minor = raw['amountMinor'];
  if (typeof minor === 'number') {
    throw new TimesheetsAdapterError('FLOAT_MONEY', `${label}.amountMinor must be an integer string, never a number.`);
  }
  if (typeof minor !== 'string' || !INT_MINOR_RE.test(minor)) {
    throw new TimesheetsAdapterError('FLOAT_MONEY', `${label}.amountMinor must be a non-negative integer string.`);
  }
  const currency = reqStr(raw['currency'], `${label}.currency`);
  if (!ISO4217_RE.test(currency)) {
    throw new TimesheetsAdapterError('BAD_INPUT', `${label}.currency must be a 3-letter ISO-4217 code.`);
  }
  return { amountMinor: minor, currency };
}

function parseTimestampMs(iso: string, label: string): number {
  if (!ISO_UTC_RE.test(iso)) {
    throw new TimesheetsAdapterError('BAD_INPUT', `${label} must be an ISO-8601 UTC timestamp.`);
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || !new Date(ms).toISOString().startsWith(iso.slice(0, 19))) {
    throw new TimesheetsAdapterError('BAD_INPUT', `${label} is not a valid UTC calendar timestamp.`);
  }
  return ms;
}

function assertDurationRange(durationMinutes: number): void {
  if (
    !Number.isSafeInteger(durationMinutes)
    || durationMinutes < TIMESHEETS_LIMITS.minDurationMinutes
    || durationMinutes > TIMESHEETS_LIMITS.maxDurationMinutes
  ) {
    throw new TimesheetsAdapterError(
      'BAD_INPUT',
      `durationMinutes must be an integer in ${TIMESHEETS_LIMITS.minDurationMinutes}..${TIMESHEETS_LIMITS.maxDurationMinutes}.`,
    );
  }
}

function assertDuration(durationMinutes: number, startMs: number, endMs: number): void {
  assertDurationRange(durationMinutes);
  if (endMs - startMs !== durationMinutes * 60_000) {
    throw new TimesheetsAdapterError('BAD_INPUT', 'endedAt - startedAt must match durationMinutes exactly.');
  }
}

/** Exact BigInt half-up rounding: `(durationMinutes * rateMinor + 30n) / 60n`. */
export function computeBillableAmount(durationMinutes: number, hourlyRate: MoneyAmount, billable: boolean): MoneyAmount {
  const rate = parseMoneyAmount(hourlyRate, 'hourlyRate');
  assertDurationRange(durationMinutes);
  if (!billable) return { amountMinor: '0', currency: rate.currency };
  const minor = (BigInt(durationMinutes) * BigInt(rate.amountMinor) + 30n) / 60n;
  return { amountMinor: minor.toString(), currency: rate.currency };
}

function parseProject(raw: unknown): TimesheetProject {
  if (!isRecord(raw)) throw new TimesheetsAdapterError('BAD_INPUT', 'Project must be an object.');
  if (typeof raw['active'] !== 'boolean') throw new TimesheetsAdapterError('BAD_INPUT', 'project.active must be boolean.');
  return {
    id: reqStr(raw['id'], 'project.id'),
    name: reqStr(raw['name'], 'project.name'),
    clientRef: reqStr(raw['clientRef'], 'project.clientRef'),
    hourlyRate: parseMoneyAmount(raw['hourlyRate'], 'project.hourlyRate'),
    active: raw['active'],
  };
}

function parseStatus(raw: unknown): TimesheetStatus {
  const status = reqStr(raw, 'entry.status') as TimesheetStatus;
  if (!STATUS_SET.has(status)) throw new TimesheetsAdapterError('BAD_INPUT', `Unknown timesheet status "${status}".`);
  return status;
}

function parseEntry(raw: unknown): TimesheetEntry {
  if (!isRecord(raw)) throw new TimesheetsAdapterError('BAD_INPUT', 'Entry must be an object.');
  const startedAt = reqStr(raw['startedAt'], 'entry.startedAt');
  const endedAt = reqStr(raw['endedAt'], 'entry.endedAt');
  const durationMinutes = raw['durationMinutes'];
  if (typeof durationMinutes !== 'number') {
    throw new TimesheetsAdapterError('BAD_INPUT', 'entry.durationMinutes must be an integer.');
  }
  assertDuration(durationMinutes, parseTimestampMs(startedAt, 'entry.startedAt'), parseTimestampMs(endedAt, 'entry.endedAt'));
  if (typeof raw['billable'] !== 'boolean') throw new TimesheetsAdapterError('BAD_INPUT', 'entry.billable must be boolean.');
  if (typeof raw['note'] !== 'string') throw new TimesheetsAdapterError('BAD_INPUT', 'entry.note must be a string.');
  return {
    id: reqStr(raw['id'], 'entry.id'),
    projectId: reqStr(raw['projectId'], 'entry.projectId'),
    seatId: reqStr(raw['seatId'], 'entry.seatId'),
    startedAt,
    endedAt,
    durationMinutes,
    billable: raw['billable'],
    note: raw['note'],
    status: parseStatus(raw['status']),
    billableAmount: parseMoneyAmount(raw['billableAmount'], 'entry.billableAmount'),
    approvedBySeat: optStr(raw['approvedBySeat'], 'entry.approvedBySeat'),
    approvedAt: optStr(raw['approvedAt'], 'entry.approvedAt'),
    rejectedBySeat: optStr(raw['rejectedBySeat'], 'entry.rejectedBySeat'),
    rejectionReason: optStr(raw['rejectionReason'], 'entry.rejectionReason'),
    approvalRequestId: optStr(raw['approvalRequestId'], 'entry.approvalRequestId'),
  };
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function assertNoOverlap(entries: readonly TimesheetEntry[], candidate: {
  readonly id?: string;
  readonly seatId: string;
  readonly startedAt: string;
  readonly endedAt: string;
}): void {
  const cStart = Date.parse(candidate.startedAt);
  const cEnd = Date.parse(candidate.endedAt);
  for (const e of entries) {
    if (e.id === candidate.id || e.seatId !== candidate.seatId || e.status === 'rejected') continue;
    if (rangesOverlap(cStart, cEnd, Date.parse(e.startedAt), Date.parse(e.endedAt))) {
      throw new TimesheetsAdapterError('OVERLAP', `Time range overlaps active entry "${e.id}" for seat "${candidate.seatId}".`);
    }
  }
}

function matchesFilter(entry: TimesheetEntry, filter?: ListEntriesFilter): boolean {
  if (filter?.projectId !== undefined && entry.projectId !== filter.projectId) return false;
  if (filter?.seatId !== undefined && entry.seatId !== filter.seatId) return false;
  if (filter?.status !== undefined && entry.status !== filter.status) return false;
  return true;
}

function summarizeEntries(entries: readonly TimesheetEntry[]): ProjectBillableSummary[] {
  const byProject = new Map<string, {
    currency: string;
    approvedMinutes: number;
    approvedMinor: bigint;
    pendingMinutes: number;
    pendingMinor: bigint;
    entryCount: number;
  }>();
  for (const e of entries) {
    const cur = byProject.get(e.projectId) ?? {
      currency: e.billableAmount.currency,
      approvedMinutes: 0,
      approvedMinor: 0n,
      pendingMinutes: 0,
      pendingMinor: 0n,
      entryCount: 0,
    };
    cur.entryCount += 1;
    if (e.billable) {
      const amount = BigInt(e.billableAmount.amountMinor);
      if (e.status === 'approved') {
        cur.approvedMinutes += e.durationMinutes;
        cur.approvedMinor += amount;
      } else if (e.status === 'draft' || e.status === 'submitted') {
        cur.pendingMinutes += e.durationMinutes;
        cur.pendingMinor += amount;
      }
    }
    byProject.set(e.projectId, cur);
  }
  return [...byProject.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([projectId, s]) => ({
      projectId,
      currency: s.currency,
      approvedMinutes: s.approvedMinutes,
      approvedAmountMinor: s.approvedMinor.toString(),
      pendingMinutes: s.pendingMinutes,
      pendingAmountMinor: s.pendingMinor.toString(),
      entryCount: s.entryCount,
    }));
}

function buildApprovedEvent(entry: TimesheetEntry, idempotencyKey: string): TimesheetApprovedEvent {
  return {
    topic: 'timesheets.entry.approved',
    idempotencyKey,
    payload: {
      entryId: entry.id,
      projectId: entry.projectId,
      seatId: entry.seatId,
      durationMinutes: entry.durationMinutes,
      billable: entry.billable,
      amountMinor: entry.billableAmount.amountMinor,
      currency: entry.billableAmount.currency,
      approvedBySeat: entry.approvedBySeat ?? '',
      approvalRequestId: entry.approvalRequestId,
    },
  };
}

function defaultTwinSeed(): { readonly projects: readonly TimesheetProject[]; readonly entries: readonly TimesheetEntry[] } {
  return {
    projects: [
      { id: 'proj-north-01', name: 'Synthetic Portal Maintenance', clientRef: 'client-synthetic-01',
        hourlyRate: { amountMinor: '12500', currency: 'USD' }, active: true },
      { id: 'proj-harbor-02', name: 'Synthetic Ledger Audit', clientRef: 'client-synthetic-02',
        hourlyRate: { amountMinor: '15000', currency: 'USD' }, active: true },
    ],
    entries: [
      {
        id: 'ts-001', projectId: 'proj-north-01', seatId: 'seat-synthetic-a',
        startedAt: '2026-12-10T09:00:00Z', endedAt: '2026-12-10T10:30:00Z', durationMinutes: 90,
        billable: true, note: 'Synthetic API health check', status: 'approved',
        billableAmount: { amountMinor: '18750', currency: 'USD' },
        approvedBySeat: 'seat-synthetic-lead', approvedAt: '2026-12-10T11:00:00Z',
        rejectedBySeat: null, rejectionReason: null, approvalRequestId: 'apr-synthetic-01',
      },
      {
        id: 'ts-002', projectId: 'proj-north-01', seatId: 'seat-synthetic-a',
        startedAt: '2026-12-10T11:00:00Z', endedAt: '2026-12-10T11:45:00Z', durationMinutes: 45,
        billable: true, note: 'Synthetic schema review', status: 'submitted',
        billableAmount: { amountMinor: '9375', currency: 'USD' },
        approvedBySeat: null, approvedAt: null, rejectedBySeat: null, rejectionReason: null, approvalRequestId: null,
      },
      {
        id: 'ts-003', projectId: 'proj-harbor-02', seatId: 'seat-synthetic-b',
        startedAt: '2026-12-10T13:00:00Z', endedAt: '2026-12-10T13:20:00Z', durationMinutes: 20,
        billable: true, note: 'Synthetic reconciliation prep', status: 'draft',
        billableAmount: { amountMinor: '5000', currency: 'USD' },
        approvedBySeat: null, approvedAt: null, rejectedBySeat: null, rejectionReason: null, approvalRequestId: null,
      },
    ],
  };
}

/** Validate and return a synthetic `siso.twin-fixture/1` timesheets fixture. */
export function loadTimesheetsTwinFixture(fixturePath: string): TimesheetsTwinFixture {
  const doc = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(doc)) throw new TimesheetsAdapterError('BAD_INPUT', 'Fixture must be a JSON object.');
  if (doc['schema'] !== 'siso.twin-fixture/1') throw new TimesheetsAdapterError('BAD_INPUT', 'Bad fixture schema.');
  if (doc['block'] !== TIMESHEETS_BLOCK_ID) throw new TimesheetsAdapterError('BAD_INPUT', 'Bad fixture block.');
  if (doc['syntheticOnly'] !== true) throw new TimesheetsAdapterError('BAD_INPUT', 'Fixture must set syntheticOnly=true.');
  if (!Array.isArray(doc['projects']) || !Array.isArray(doc['entries'])) {
    throw new TimesheetsAdapterError('BAD_INPUT', 'Fixture must contain projects and entries arrays.');
  }
  const projects = doc['projects'].map((p) => parseProject(p));
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const entries = doc['entries'].map((e) => parseEntry(e));
  for (const e of entries) {
    const project = projectMap.get(e.projectId);
    if (!project) throw new TimesheetsAdapterError('BAD_INPUT', `Entry "${e.id}" references unknown project "${e.projectId}".`);
    const expected = computeBillableAmount(e.durationMinutes, project.hourlyRate, e.billable);
    if (expected.amountMinor !== e.billableAmount.amountMinor || expected.currency !== e.billableAmount.currency) {
      throw new TimesheetsAdapterError('BAD_INPUT', `Entry "${e.id}" billableAmount does not match duration * hourlyRate.`);
    }
    if (e.status !== 'rejected') assertNoOverlap(entries, e);
  }
  return { schema: 'siso.twin-fixture/1', block: TIMESHEETS_BLOCK_ID, syntheticOnly: true, projects, entries };
}

function validateLogInput(input: LogEntryInput): void {
  reqStr(input.projectId, 'projectId');
  reqStr(input.idempotencyKey, 'idempotencyKey');
  const startMs = parseTimestampMs(input.startedAt, 'startedAt');
  const endMs = parseTimestampMs(input.endedAt, 'endedAt');
  assertDuration(input.durationMinutes, startMs, endMs);
  if (input.note.length > TIMESHEETS_LIMITS.maxNoteChars) {
    throw new TimesheetsAdapterError('BAD_INPUT', `note exceeds ${TIMESHEETS_LIMITS.maxNoteChars} chars.`);
  }
}

function parseApprovalEvent(event: ApprovalRequestApprovedEvent): ApprovalRequestApprovedEvent {
  if (event.topic !== 'approval.request.approved') {
    throw new TimesheetsAdapterError('BAD_INPUT', 'Expected event topic "approval.request.approved".');
  }
  reqStr(event.idempotencyKey, 'event.idempotencyKey');
  reqStr(event.payload.entryId, 'event.payload.entryId');
  reqStr(event.payload.approvalRequestId, 'event.payload.approvalRequestId');
  reqStr(event.payload.approvedBySeat, 'event.payload.approvedBySeat');
  return event;
}

/** Deterministic offline twin for the Kimai `timesheets` block. */
export function createTimesheetsTwin(opts: Omit<TimesheetsConfig, 'mode'> = {}): TimesheetsPort {
  const seed = opts.fixture ?? defaultTwinSeed();
  const projects = new Map<string, TimesheetProject>(seed.projects.map((p) => [p.id, p]));
  const entries = new Map<string, TimesheetEntry>(seed.entries.map((e) => [e.id, e]));
  const logKeys = new Map<string, { fingerprint: string; entry: TimesheetEntry }>();
  const approveKeys = new Map<string, { fingerprint: string; entry: TimesheetEntry }>();
  const nowIso = opts.nowIso ?? (() => DEFAULT_NOW_ISO);
  let seq = seed.entries.length + 1;

  const port: TimesheetsPort = {
    async listProjects(actor) {
      requireCap(actor, 'timesheets.read');
      return [...projects.values()];
    },
    async listEntries(actor, filter) {
      requireCap(actor, 'timesheets.read');
      return [...entries.values()].filter((e) => matchesFilter(e, filter));
    },
    async logEntry(actor, input) {
      requireCap(actor, 'timesheets.write');
      validateLogInput(input);
      const fingerprint = JSON.stringify([
        actor.seatId, input.projectId, input.startedAt, input.endedAt, input.durationMinutes, input.billable, input.note,
      ]);
      const seen = logKeys.get(input.idempotencyKey);
      if (seen) {
        if (seen.fingerprint === fingerprint) return seen.entry;
        throw new TimesheetsAdapterError('IDEMPOTENCY_CONFLICT', `Key "${input.idempotencyKey}" reused with different payload.`);
      }
      const project = projects.get(input.projectId);
      if (!project) throw new TimesheetsAdapterError('NOT_FOUND', `Project "${input.projectId}" not found.`);
      assertNoOverlap([...entries.values()], { seatId: actor.seatId, startedAt: input.startedAt, endedAt: input.endedAt });
      const entry: TimesheetEntry = {
        id: `ts-${String(seq).padStart(3, '0')}`,
        projectId: input.projectId,
        seatId: actor.seatId,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        durationMinutes: input.durationMinutes,
        billable: input.billable,
        note: input.note,
        status: 'draft',
        billableAmount: computeBillableAmount(input.durationMinutes, project.hourlyRate, input.billable),
        approvedBySeat: null,
        approvedAt: null,
        rejectedBySeat: null,
        rejectionReason: null,
        approvalRequestId: null,
      };
      seq += 1;
      entries.set(entry.id, entry);
      logKeys.set(input.idempotencyKey, { fingerprint, entry });
      return entry;
    },
    async submitEntry(actor, entryId) {
      requireCap(actor, 'timesheets.write');
      const existing = entries.get(entryId);
      if (!existing) throw new TimesheetsAdapterError('NOT_FOUND', `Entry "${entryId}" not found.`);
      if (existing.status === 'approved') {
        throw new TimesheetsAdapterError('TERMINAL_LOCK', `Approved entry "${entryId}" is locked.`);
      }
      if (existing.status === 'submitted') {
        throw new TimesheetsAdapterError('INVALID_STATE', `Entry "${entryId}" is already submitted.`);
      }
      if (existing.status === 'rejected') assertNoOverlap([...entries.values()], existing);
      const next: TimesheetEntry = { ...existing, status: 'submitted', rejectedBySeat: null, rejectionReason: null };
      entries.set(entryId, next);
      return next;
    },
    async approveEntry(actor, input) {
      requireCap(actor, 'timesheets.approve');
      reqStr(input.entryId, 'entryId');
      reqStr(input.idempotencyKey, 'idempotencyKey');
      const fingerprint = JSON.stringify([input.entryId, input.approvalRequestId ?? null]);
      const seen = approveKeys.get(input.idempotencyKey);
      if (seen) {
        if (seen.fingerprint === fingerprint) return seen.entry;
        throw new TimesheetsAdapterError('IDEMPOTENCY_CONFLICT', `Key "${input.idempotencyKey}" reused with different payload.`);
      }
      const existing = entries.get(input.entryId);
      if (!existing) throw new TimesheetsAdapterError('NOT_FOUND', `Entry "${input.entryId}" not found.`);
      if (existing.status === 'approved') {
        throw new TimesheetsAdapterError('TERMINAL_LOCK', `Entry "${input.entryId}" is already approved.`);
      }
      if (existing.status !== 'submitted') {
        throw new TimesheetsAdapterError('INVALID_STATE', `Entry "${input.entryId}" must be submitted before approval.`);
      }
      const next: TimesheetEntry = {
        ...existing,
        status: 'approved',
        approvedBySeat: actor.seatId,
        approvedAt: nowIso(),
        approvalRequestId: input.approvalRequestId ?? null,
      };
      entries.set(input.entryId, next);
      approveKeys.set(input.idempotencyKey, { fingerprint, entry: next });
      opts.onOutboxEvent?.(buildApprovedEvent(next, input.idempotencyKey));
      return next;
    },
    async rejectEntry(actor, input) {
      requireCap(actor, 'timesheets.approve');
      reqStr(input.entryId, 'entryId');
      reqStr(input.reason, 'reason');
      const existing = entries.get(input.entryId);
      if (!existing) throw new TimesheetsAdapterError('NOT_FOUND', `Entry "${input.entryId}" not found.`);
      if (existing.status === 'approved') {
        throw new TimesheetsAdapterError('TERMINAL_LOCK', `Approved entry "${input.entryId}" is locked.`);
      }
      if (existing.status !== 'submitted') {
        throw new TimesheetsAdapterError('INVALID_STATE', `Entry "${input.entryId}" must be submitted before rejection.`);
      }
      const next: TimesheetEntry = {
        ...existing,
        status: 'rejected',
        rejectedBySeat: actor.seatId,
        rejectionReason: input.reason,
      };
      entries.set(input.entryId, next);
      return next;
    },
    async summarizeBillable(actor, filter) {
      requireCap(actor, 'timesheets.read');
      return summarizeEntries([...entries.values()].filter((e) => matchesFilter(e, filter)));
    },
    async ingestApprovalApproved(actor, event) {
      const checked = parseApprovalEvent(event);
      return port.approveEntry(
        { seatId: checked.payload.approvedBySeat, capabilities: actor.capabilities },
        {
          entryId: checked.payload.entryId,
          idempotencyKey: checked.idempotencyKey,
          approvalRequestId: checked.payload.approvalRequestId,
        },
      );
    },
  };
  return port;
}

function validateLiveBaseUrl(raw: string | undefined): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new TimesheetsAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TimesheetsAdapterError('MISCONFIGURED', 'liveBaseUrl must be a valid URL.');
  }
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new TimesheetsAdapterError('MISCONFIGURED', 'liveBaseUrl must use HTTPS (except 127.0.0.1/localhost).');
  }
  return trimmed;
}

function mapHttpStatus(status: number): TimesheetsErrorCode {
  if (status === 401 || status === 403) return 'DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 400 || status === 422) return 'BAD_INPUT';
  return 'UPSTREAM';
}

/** Unified adapter factory: flips seamlessly from twin -> live HTTPS Kimai REST client. */
export function createTimesheetsAdapter(cfg: TimesheetsConfig): TimesheetsPort {
  if (cfg.mode === 'twin') return createTimesheetsTwin(cfg);
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const token = cfg.apiTokenEnv ? (process.env[cfg.apiTokenEnv] ?? '') : '';
  if (cfg.apiTokenEnv && token.length === 0) {
    throw new TimesheetsAdapterError('MISCONFIGURED', `Missing bearer token in env "${cfg.apiTokenEnv}".`);
  }
  const timeoutMs = cfg.timeoutMs ?? TIMESHEETS_LIMITS.requestTimeoutMs;

  async function requestJson(
    method: 'GET' | 'POST',
    path: string,
    body?: Readonly<Record<string, unknown>>,
    idempotencyKey?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    };
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new TimesheetsAdapterError('TIMEOUT', `Upstream ${method} ${path} timed out.`);
      }
      throw new TimesheetsAdapterError('UPSTREAM', `Upstream ${method} ${path} network failure.`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new TimesheetsAdapterError('UPSTREAM', `Upstream redirect refused (${res.status}).`, res.status);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new TimesheetsAdapterError(mapHttpStatus(res.status), `Upstream ${method} ${path} failed (${res.status}).`, res.status);
    }
    try {
      return parseJson(await res.text());
    } catch {
      throw new TimesheetsAdapterError('UPSTREAM', `Upstream ${method} ${path} returned invalid JSON.`);
    }
  }

  function parseArray<T>(raw: unknown, itemParser: (item: unknown) => T, label: string): T[] {
    if (!Array.isArray(raw)) throw new TimesheetsAdapterError('UPSTREAM', `${label} must be an array.`);
    return raw.map((item) => itemParser(item));
  }

  const port: TimesheetsPort = {
    async listProjects(actor) {
      requireCap(actor, 'timesheets.read');
      return parseArray(await requestJson('GET', '/api/projects'), parseProject, 'projects');
    },
    async listEntries(actor, filter) {
      requireCap(actor, 'timesheets.read');
      const params = new URLSearchParams();
      if (filter?.projectId !== undefined) params.set('project', filter.projectId);
      if (filter?.seatId !== undefined) params.set('user', filter.seatId);
      if (filter?.status !== undefined) params.set('status', filter.status);
      const qs = params.toString();
      return parseArray(await requestJson('GET', `/api/timesheets${qs ? `?${qs}` : ''}`), parseEntry, 'timesheets');
    },
    async logEntry(actor, input) {
      requireCap(actor, 'timesheets.write');
      validateLogInput(input);
      const raw = await requestJson('POST', '/api/timesheets', {
        projectId: input.projectId,
        seatId: actor.seatId,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        durationMinutes: input.durationMinutes,
        billable: input.billable,
        note: input.note,
      }, input.idempotencyKey);
      return parseEntry(raw);
    },
    async submitEntry(actor, entryId) {
      requireCap(actor, 'timesheets.write');
      reqStr(entryId, 'entryId');
      return parseEntry(await requestJson('POST', `/api/timesheets/${encodeURIComponent(entryId)}/submit`));
    },
    async approveEntry(actor, input) {
      requireCap(actor, 'timesheets.approve');
      reqStr(input.entryId, 'entryId');
      reqStr(input.idempotencyKey, 'idempotencyKey');
      const raw = await requestJson(
        'POST',
        `/api/timesheets/${encodeURIComponent(input.entryId)}/approve`,
        { approvedBySeat: actor.seatId, approvalRequestId: input.approvalRequestId ?? null },
        input.idempotencyKey,
      );
      const entry = parseEntry(raw);
      cfg.onOutboxEvent?.(buildApprovedEvent(entry, input.idempotencyKey));
      return entry;
    },
    async rejectEntry(actor, input) {
      requireCap(actor, 'timesheets.approve');
      reqStr(input.entryId, 'entryId');
      reqStr(input.reason, 'reason');
      const raw = await requestJson(
        'POST',
        `/api/timesheets/${encodeURIComponent(input.entryId)}/reject`,
        { rejectedBySeat: actor.seatId, reason: input.reason },
      );
      return parseEntry(raw);
    },
    async summarizeBillable(actor, filter) {
      return summarizeEntries(await port.listEntries(actor, filter));
    },
    async ingestApprovalApproved(actor, event) {
      const checked = parseApprovalEvent(event);
      return port.approveEntry(
        { seatId: checked.payload.approvedBySeat, capabilities: actor.capabilities },
        {
          entryId: checked.payload.entryId,
          idempotencyKey: checked.idempotencyKey,
          approvalRequestId: checked.payload.approvalRequestId,
        },
      );
    },
  };
  return port;
}
