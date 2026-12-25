// Reference OSS Adapter: `booking` (Cal.com AGPL-3.0 unmodified container service) with twin -> live switch.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../../../packages/contract/contract.api.ts';

export type AdapterMode = 'twin' | 'live';
export type BookingCapability = 'bookings.read' | 'bookings.write' | 'availability.write';
export type BookingErrorCode =
  | 'DENIED' | 'NOT_FOUND' | 'CONFLICT' | 'BAD_INPUT' | 'IDEMPOTENCY_CONFLICT' | 'MISCONFIGURED' | 'UPSTREAM';
export type BookingOutboxTopic =
  | 'booking.appointment.booked' | 'booking.appointment.cancelled' | 'booking.payment.captured';
export type AppointmentStatus = 'booked' | 'cancelled';
export type DepositStatus = 'none' | 'pending' | 'captured';

export interface MinorMoney {
  readonly amountMinor: string;
  readonly currency: string;
}

export interface AvailabilityWindow {
  readonly id: string;
  readonly resourceId: string;
  readonly startUtc: string;
  readonly endUtc: string;
  readonly active: boolean;
}

export interface SetAvailabilityInput {
  readonly id?: string;
  readonly resourceId: string;
  readonly startUtc: string;
  readonly endUtc: string;
  readonly active?: boolean;
}

export interface Appointment {
  readonly id: string;
  readonly resourceId: string;
  readonly contactRef: string;
  readonly startUtc: string;
  readonly endUtc: string;
  readonly status: AppointmentStatus;
  readonly deposit: MinorMoney | null;
  readonly depositStatus: DepositStatus;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly cancelledAt: string | null;
}

export interface BookAppointmentInput {
  readonly resourceId: string;
  readonly contactRef: string;
  readonly startUtc: string;
  readonly endUtc: string;
  readonly deposit?: MinorMoney;
  readonly idempotencyKey: string;
}

export interface DepositReceipt {
  readonly id: string;
  readonly appointmentId: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly wire: 'int-string+iso4217';
  readonly ledgerSync: 'post-journal';
  readonly idempotencyKey: string;
  readonly capturedAt: string;
}

export interface CaptureDepositInput {
  readonly appointmentId: string;
  readonly amount: MinorMoney;
  readonly idempotencyKey: string;
}

export interface BookingOutboxEvent {
  readonly topic: BookingOutboxTopic;
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface BookingTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'booking';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly upstream: string;
  readonly availability: readonly AvailabilityWindow[];
  readonly appointments: readonly Appointment[];
  readonly deposits: readonly DepositReceipt[];
}

export interface BookingAdapterConfig {
  readonly mode: AdapterMode;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly fixturePath?: string;
  readonly requestTimeoutMs?: number;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: BookingOutboxEvent) => void;
}

export interface BookingPort {
  listAvailability(actor: ActorContext, resourceId?: string): Promise<readonly AvailabilityWindow[]>;
  setAvailability(actor: ActorContext, input: SetAvailabilityInput): Promise<AvailabilityWindow>;
  bookAppointment(actor: ActorContext, input: BookAppointmentInput): Promise<Appointment>;
  cancelAppointment(actor: ActorContext, appointmentId: string, reason?: string): Promise<Appointment>;
  captureDeposit(actor: ActorContext, input: CaptureDepositInput): Promise<DepositReceipt>;
}

export class BookingAdapterError extends Error {
  readonly code: BookingErrorCode;
  constructor(code: BookingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'BookingAdapterError';
    this.code = code;
  }
}

export const DEFAULT_BOOKING_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'twins', 'booking', 'fixture.json',
);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_TWIN_NOW = '2026-12-25T09:00:00Z';
const CAL_API_VERSION = '2024-08-13';
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const INT_STR_RE = /^[0-9]+$/;
const ISO4217_RE = /^[A-Z]{3}$/;
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;

function requireCap(actor: ActorContext, cap: BookingCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new BookingAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BookingAdapterError('BAD_INPUT', `${label} must be a non-empty string.`);
  }
  return value.trim();
}

function requireIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || !ID_RE.test(key)) {
    throw new BookingAdapterError('BAD_INPUT', 'idempotencyKey must be 1..128 chars of [A-Za-z0-9._:-].');
  }
  return key;
}

function parseUtcMs(value: unknown, label: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== 'string') {
    throw new BookingAdapterError('BAD_INPUT', `${label} must be a UTC ISO-8601 string.`);
  }
  const match = UTC_ISO_RE.exec(value);
  if (match === null) {
    throw new BookingAdapterError('BAD_INPUT', `${label} must match YYYY-MM-DDTHH:MM:SS(.sss)?Z.`);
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
    throw new BookingAdapterError('BAD_INPUT', `${label} is not a valid calendar UTC timestamp.`);
  }
  return { iso: value, ms };
}

function parseUtcInterval(
  startUtc: unknown,
  endUtc: unknown,
): { readonly startUtc: string; readonly endUtc: string; readonly startMs: number; readonly endMs: number } {
  const start = parseUtcMs(startUtc, 'startUtc');
  const end = parseUtcMs(endUtc, 'endUtc');
  if (end.ms <= start.ms) {
    throw new BookingAdapterError('BAD_INPUT', 'endUtc must be strictly after startUtc.');
  }
  return { startUtc: start.iso, endUtc: end.iso, startMs: start.ms, endMs: end.ms };
}

/** Validates integer minor-unit money wire format (`int-string+iso4217`); refuses floats and numbers. */
export function parseMinorMoney(value: unknown, opts: { readonly positive?: boolean } = {}): MinorMoney {
  if (!isRecord(value)) {
    throw new BookingAdapterError('BAD_INPUT', 'money must be an object with amountMinor and currency.');
  }
  const amountMinor = value['amountMinor'];
  const currency = value['currency'];
  if (typeof amountMinor !== 'string' || !INT_STR_RE.test(amountMinor)) {
    throw new BookingAdapterError('BAD_INPUT', 'amountMinor must be an unsigned integer string (no floats).');
  }
  if (opts.positive === true && BigInt(amountMinor) <= 0n) {
    throw new BookingAdapterError('BAD_INPUT', 'amountMinor must be strictly greater than zero.');
  }
  if (typeof currency !== 'string' || !ISO4217_RE.test(currency)) {
    throw new BookingAdapterError('BAD_INPUT', 'currency must be a 3-letter uppercase ISO-4217 code.');
  }
  return { amountMinor, currency };
}

function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function isCoveredByAvailability(
  windows: readonly AvailabilityWindow[],
  resourceId: string,
  startMs: number,
  endMs: number,
): boolean {
  const spans = windows
    .filter((w) => w.active && w.resourceId === resourceId)
    .map((w) => ({
      start: parseUtcMs(w.startUtc, 'availability.startUtc').ms,
      end: parseUtcMs(w.endUtc, 'availability.endUtc').ms,
    }))
    .toSorted((a, b) => a.start - b.start || a.end - b.end);

  let coveredUntil: number | null = null;
  for (const span of spans) {
    if (span.end <= startMs) continue;
    if (coveredUntil === null) {
      if (span.start > startMs) return false;
      coveredUntil = span.end;
    } else if (span.start <= coveredUntil) {
      coveredUntil = Math.max(coveredUntil, span.end);
    } else {
      return false;
    }
    if (coveredUntil >= endMs) return true;
  }
  return false;
}

function decodeAvailability(v: unknown, label: string): AvailabilityWindow {
  if (!isRecord(v)) throw new BookingAdapterError('UPSTREAM', `${label} must be an object.`);
  const interval = parseUtcInterval(v['startUtc'], v['endUtc']);
  if (typeof v['active'] !== 'boolean') {
    throw new BookingAdapterError('UPSTREAM', `${label}.active must be a boolean.`);
  }
  return {
    id: requireText(v['id'], `${label}.id`),
    resourceId: requireText(v['resourceId'], `${label}.resourceId`),
    startUtc: interval.startUtc,
    endUtc: interval.endUtc,
    active: v['active'],
  };
}

function decodeAppointment(v: unknown, label: string): Appointment {
  if (!isRecord(v)) throw new BookingAdapterError('UPSTREAM', `${label} must be an object.`);
  const interval = parseUtcInterval(v['startUtc'], v['endUtc']);
  const status = v['status'];
  if (status !== 'booked' && status !== 'cancelled') {
    throw new BookingAdapterError('UPSTREAM', `${label}.status must be "booked" or "cancelled".`);
  }
  const depositStatus = v['depositStatus'];
  if (depositStatus !== 'none' && depositStatus !== 'pending' && depositStatus !== 'captured') {
    throw new BookingAdapterError('UPSTREAM', `${label}.depositStatus is invalid.`);
  }
  const rawDeposit = v['deposit'];
  const deposit = rawDeposit === null || rawDeposit === undefined
    ? null
    : parseMinorMoney(rawDeposit, { positive: false });
  const rawCancelledAt = v['cancelledAt'];
  const cancelledAt = rawCancelledAt === null || rawCancelledAt === undefined
    ? null
    : parseUtcMs(rawCancelledAt, `${label}.cancelledAt`).iso;
  return {
    id: requireText(v['id'], `${label}.id`),
    resourceId: requireText(v['resourceId'], `${label}.resourceId`),
    contactRef: requireText(v['contactRef'], `${label}.contactRef`),
    startUtc: interval.startUtc,
    endUtc: interval.endUtc,
    status,
    deposit,
    depositStatus,
    idempotencyKey: requireIdempotencyKey(v['idempotencyKey']),
    createdAt: parseUtcMs(v['createdAt'], `${label}.createdAt`).iso,
    cancelledAt,
  };
}

function decodeDepositReceipt(v: unknown, label: string): DepositReceipt {
  if (!isRecord(v)) throw new BookingAdapterError('UPSTREAM', `${label} must be an object.`);
  const money = parseMinorMoney({ amountMinor: v['amountMinor'], currency: v['currency'] }, { positive: true });
  if (v['wire'] !== 'int-string+iso4217') {
    throw new BookingAdapterError('UPSTREAM', `${label}.wire must be "int-string+iso4217".`);
  }
  if (v['ledgerSync'] !== 'post-journal') {
    throw new BookingAdapterError('UPSTREAM', `${label}.ledgerSync must be "post-journal".`);
  }
  return {
    id: requireText(v['id'], `${label}.id`),
    appointmentId: requireText(v['appointmentId'], `${label}.appointmentId`),
    amountMinor: money.amountMinor,
    currency: money.currency,
    wire: 'int-string+iso4217',
    ledgerSync: 'post-journal',
    idempotencyKey: requireIdempotencyKey(v['idempotencyKey']),
    capturedAt: parseUtcMs(v['capturedAt'], `${label}.capturedAt`).iso,
  };
}

/** Loads and strictly validates a synthetic-only booking twin fixture from disk. */
export function loadBookingTwinFixture(fixturePath = DEFAULT_BOOKING_FIXTURE_PATH): BookingTwinFixture {
  const raw = parseJson(readFileSync(fixturePath, 'utf8'));
  if (!isRecord(raw)) throw new BookingAdapterError('BAD_INPUT', 'booking fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1' || raw['block'] !== 'booking') {
    throw new BookingAdapterError('BAD_INPUT', 'unexpected booking twin fixture schema or block id.');
  }
  if (raw['syntheticOnly'] !== true) {
    throw new BookingAdapterError('BAD_INPUT', 'booking twin fixture must declare syntheticOnly=true.');
  }
  if (!Array.isArray(raw['availability']) || !Array.isArray(raw['appointments']) || !Array.isArray(raw['deposits'])) {
    throw new BookingAdapterError('BAD_INPUT', 'booking fixture requires availability, appointments, and deposits.');
  }
  return {
    schema: 'siso.twin-fixture/1',
    block: 'booking',
    version: requireText(raw['version'], 'fixture.version'),
    syntheticOnly: true,
    upstream: requireText(raw['upstream'], 'fixture.upstream'),
    availability: raw['availability'].map((item, i) => decodeAvailability(item, `availability[${i}]`)),
    appointments: raw['appointments'].map((item, i) => decodeAppointment(item, `appointments[${i}]`)),
    deposits: raw['deposits'].map((item, i) => decodeDepositReceipt(item, `deposits[${i}]`)),
  };
}

function moneyEquals(a: MinorMoney, b: MinorMoney): boolean {
  return BigInt(a.amountMinor) === BigInt(b.amountMinor) && a.currency === b.currency;
}

function bookingEventPayload(apt: Appointment): Readonly<Record<string, unknown>> {
  return {
    appointmentId: apt.id,
    resourceId: apt.resourceId,
    contactRef: apt.contactRef,
    startUtc: apt.startUtc,
    endUtc: apt.endUtc,
    ...(apt.deposit !== null ? { deposit: apt.deposit, wire: 'int-string+iso4217' } : {}),
  };
}

function depositEventPayload(receipt: DepositReceipt): Readonly<Record<string, unknown>> {
  return {
    depositId: receipt.id,
    appointmentId: receipt.appointmentId,
    amountMinor: receipt.amountMinor,
    currency: receipt.currency,
    wire: receipt.wire,
    ledgerSync: receipt.ledgerSync,
  };
}

/** Deterministic offline twin fixture (100% synthetic, zero real PII or network). */
export function createBookingTwin(
  opts: Pick<BookingAdapterConfig, 'fixturePath' | 'now' | 'onOutboxEvent'> = {},
): BookingPort {
  const fixture = loadBookingTwinFixture(opts.fixturePath);
  const now = opts.now ?? ((): string => DEFAULT_TWIN_NOW);
  const availability = new Map<string, AvailabilityWindow>(fixture.availability.map((w) => [w.id, w]));
  const appointments = new Map<string, Appointment>(fixture.appointments.map((a) => [a.id, a]));
  const deposits = new Map<string, DepositReceipt>(fixture.deposits.map((d) => [d.id, d]));
  const bookedByKey = new Map<string, { readonly fp: string; readonly value: Appointment }>();
  const depositByKey = new Map<string, { readonly fp: string; readonly value: DepositReceipt }>();
  let nextAvailSeq = availability.size + 1;
  let nextAptSeq = appointments.size + 101;
  let nextDepositSeq = deposits.size + 1;

  for (const apt of appointments.values()) {
    const fp = JSON.stringify([
      apt.resourceId, apt.contactRef, apt.startUtc, apt.endUtc, apt.deposit?.amountMinor ?? '', apt.deposit?.currency ?? '',
    ]);
    bookedByKey.set(apt.idempotencyKey, { fp, value: apt });
  }
  for (const dep of deposits.values()) {
    const fp = JSON.stringify([dep.appointmentId, dep.amountMinor, dep.currency]);
    depositByKey.set(dep.idempotencyKey, { fp, value: dep });
  }

  return {
    async listAvailability(actor, resourceId) {
      requireCap(actor, 'bookings.read');
      const filter = resourceId === undefined ? null : requireText(resourceId, 'resourceId');
      return [...availability.values()]
        .filter((w) => filter === null || w.resourceId === filter)
        .toSorted((a, b) => a.resourceId.localeCompare(b.resourceId) || a.startUtc.localeCompare(b.startUtc));
    },

    async setAvailability(actor, input) {
      requireCap(actor, 'availability.write');
      const resourceId = requireText(input.resourceId, 'resourceId');
      const interval = parseUtcInterval(input.startUtc, input.endUtc);
      const id = input.id === undefined ? `avail-${nextAvailSeq++}` : requireText(input.id, 'id');
      const window: AvailabilityWindow = {
        id,
        resourceId,
        startUtc: interval.startUtc,
        endUtc: interval.endUtc,
        active: input.active ?? true,
      };
      availability.set(id, window);
      return window;
    },

    async bookAppointment(actor, input) {
      requireCap(actor, 'bookings.write');
      const resourceId = requireText(input.resourceId, 'resourceId');
      const contactRef = requireText(input.contactRef, 'contactRef');
      const interval = parseUtcInterval(input.startUtc, input.endUtc);
      const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
      const deposit = input.deposit === undefined ? null : parseMinorMoney(input.deposit, { positive: false });
      const fp = JSON.stringify([
        resourceId, contactRef, interval.startUtc, interval.endUtc, deposit?.amountMinor ?? '', deposit?.currency ?? '',
      ]);

      const prior = bookedByKey.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new BookingAdapterError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another booking.`);
        }
        return appointments.get(prior.value.id) ?? prior.value;
      }

      if (!isCoveredByAvailability([...availability.values()], resourceId, interval.startMs, interval.endMs)) {
        throw new BookingAdapterError('CONFLICT', `resource "${resourceId}" is unavailable for requested interval.`);
      }

      for (const existing of appointments.values()) {
        if (existing.status !== 'booked' || existing.resourceId !== resourceId) continue;
        const ex = parseUtcInterval(existing.startUtc, existing.endUtc);
        if (intervalsOverlap(interval.startMs, interval.endMs, ex.startMs, ex.endMs)) {
          throw new BookingAdapterError(
            'CONFLICT',
            `slot overlaps existing appointment "${existing.id}" on resource "${resourceId}".`,
          );
        }
      }

      const id = `apt-${nextAptSeq++}`;
      const apt: Appointment = {
        id,
        resourceId,
        contactRef,
        startUtc: interval.startUtc,
        endUtc: interval.endUtc,
        status: 'booked',
        deposit,
        depositStatus: deposit !== null && BigInt(deposit.amountMinor) > 0n ? 'pending' : 'none',
        idempotencyKey,
        createdAt: parseUtcMs(now(), 'clock').iso,
        cancelledAt: null,
      };
      appointments.set(id, apt);
      bookedByKey.set(idempotencyKey, { fp, value: apt });
      opts.onOutboxEvent?.({
        topic: 'booking.appointment.booked',
        idempotencyKey,
        payload: bookingEventPayload(apt),
      });
      return apt;
    },

    async cancelAppointment(actor, appointmentId, reason) {
      requireCap(actor, 'bookings.write');
      const id = requireText(appointmentId, 'appointmentId');
      const existing = appointments.get(id);
      if (existing === undefined) {
        throw new BookingAdapterError('NOT_FOUND', `appointment "${id}" does not exist.`);
      }
      if (existing.status === 'cancelled') return existing;
      const cleanReason = reason === undefined ? '' : requireText(reason, 'reason');
      const next: Appointment = {
        ...existing,
        status: 'cancelled',
        cancelledAt: parseUtcMs(now(), 'clock').iso,
      };
      appointments.set(id, next);
      opts.onOutboxEvent?.({
        topic: 'booking.appointment.cancelled',
        idempotencyKey: `cancel:${id}`,
        payload: {
          appointmentId: next.id,
          resourceId: next.resourceId,
          startUtc: next.startUtc,
          endUtc: next.endUtc,
          ...(cleanReason !== '' ? { reason: cleanReason } : {}),
        },
      });
      return next;
    },

    async captureDeposit(actor, input) {
      requireCap(actor, 'bookings.write');
      const appointmentId = requireText(input.appointmentId, 'appointmentId');
      const amount = parseMinorMoney(input.amount, { positive: true });
      const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
      const fp = JSON.stringify([appointmentId, amount.amountMinor, amount.currency]);

      const prior = depositByKey.get(idempotencyKey);
      if (prior !== undefined) {
        if (prior.fp !== fp) {
          throw new BookingAdapterError('IDEMPOTENCY_CONFLICT', `key "${idempotencyKey}" reused for another deposit.`);
        }
        return prior.value;
      }

      const existing = appointments.get(appointmentId);
      if (existing === undefined) {
        throw new BookingAdapterError('NOT_FOUND', `appointment "${appointmentId}" does not exist.`);
      }
      if (existing.status === 'cancelled') {
        throw new BookingAdapterError('CONFLICT', `cannot capture deposit for cancelled appointment "${appointmentId}".`);
      }
      if (existing.depositStatus === 'captured') {
        throw new BookingAdapterError('CONFLICT', `deposit for appointment "${appointmentId}" is already captured.`);
      }
      if (existing.deposit !== null && BigInt(existing.deposit.amountMinor) > 0n && !moneyEquals(existing.deposit, amount)) {
        throw new BookingAdapterError('BAD_INPUT', `deposit amount must match booked deposit for "${appointmentId}".`);
      }

      const receipt: DepositReceipt = {
        id: `dep-${nextDepositSeq++}`,
        appointmentId,
        amountMinor: amount.amountMinor,
        currency: amount.currency,
        wire: 'int-string+iso4217',
        ledgerSync: 'post-journal',
        idempotencyKey,
        capturedAt: parseUtcMs(now(), 'clock').iso,
      };
      deposits.set(receipt.id, receipt);
      depositByKey.set(idempotencyKey, { fp, value: receipt });
      appointments.set(appointmentId, { ...existing, deposit: amount, depositStatus: 'captured' });
      opts.onOutboxEvent?.({
        topic: 'booking.payment.captured',
        idempotencyKey,
        payload: depositEventPayload(receipt),
      });
      return receipt;
    },
  };
}

async function failFor(res: Response, what: string): Promise<never> {
  let detail = '';
  try {
    const rawText = await res.text();
    const parsed = parseJson(rawText);
    if (isRecord(parsed) && typeof parsed['error'] === 'string') detail = parsed['error'];
  } catch {
    detail = '';
  }
  const msg = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
  if (res.status === 401 || res.status === 403) throw new BookingAdapterError('DENIED', msg);
  if (res.status === 404) throw new BookingAdapterError('NOT_FOUND', msg);
  if (res.status === 409) throw new BookingAdapterError('CONFLICT', msg);
  if (res.status === 400 || res.status === 422) throw new BookingAdapterError('BAD_INPUT', msg);
  throw new BookingAdapterError('UPSTREAM', msg);
}

/** Unified adapter factory: flips seamlessly from twin -> live Cal.com-shaped HTTP service. */
export function createBookingAdapter(cfg: BookingAdapterConfig): BookingPort {
  if (cfg.mode === 'twin') return createBookingTwin(cfg);
  const base = cfg.liveBaseUrl?.replace(/\/+$/, '');
  if (base === undefined || base === '') {
    throw new BookingAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl pointing to Cal.com service.');
  }
  const timeoutMs = cfg.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new BookingAdapterError('MISCONFIGURED', 'requestTimeoutMs must be a positive integer.');
  }
  const token = cfg.apiTokenEnv === undefined ? '' : (process.env[cfg.apiTokenEnv] ?? '');
  const headers = (extra: Readonly<Record<string, string>> = {}): Record<string, string> => ({
    'content-type': 'application/json',
    'cal-api-version': CAL_API_VERSION,
    ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
    ...extra,
  });

  const requestJson = async (
    url: string,
    init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string },
    what: string,
  ): Promise<unknown> => {
    const res = await fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return failFor(res, what);
    return parseJson(await res.text());
  };

  return {
    async listAvailability(actor, resourceId) {
      requireCap(actor, 'bookings.read');
      const query = resourceId === undefined
        ? ''
        : `?resourceId=${encodeURIComponent(requireText(resourceId, 'resourceId'))}`;
      const data = await requestJson(
        `${base}/v2/availability${query}`,
        { method: 'GET', headers: headers() },
        'failed listing availability',
      );
      if (!isRecord(data) || !Array.isArray(data['availability'])) {
        throw new BookingAdapterError('UPSTREAM', 'availability response missing array.');
      }
      return data['availability'].map((item, i) => decodeAvailability(item, `availability[${i}]`));
    },

    async setAvailability(actor, input) {
      requireCap(actor, 'availability.write');
      const resourceId = requireText(input.resourceId, 'resourceId');
      const interval = parseUtcInterval(input.startUtc, input.endUtc);
      const body = {
        ...(input.id !== undefined ? { id: requireText(input.id, 'id') } : {}),
        resourceId,
        startUtc: interval.startUtc,
        endUtc: interval.endUtc,
        active: input.active ?? true,
      };
      const data = await requestJson(
        `${base}/v2/availability`,
        { method: 'POST', headers: headers(), body: JSON.stringify(body) },
        'failed setting availability',
      );
      return decodeAvailability(data, 'availability');
    },

    async bookAppointment(actor, input) {
      requireCap(actor, 'bookings.write');
      const resourceId = requireText(input.resourceId, 'resourceId');
      const contactRef = requireText(input.contactRef, 'contactRef');
      const interval = parseUtcInterval(input.startUtc, input.endUtc);
      const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
      const deposit = input.deposit === undefined ? undefined : parseMinorMoney(input.deposit, { positive: false });
      const body = {
        resourceId,
        contactRef,
        startUtc: interval.startUtc,
        endUtc: interval.endUtc,
        ...(deposit !== undefined ? { deposit } : {}),
        idempotencyKey,
      };
      const data = await requestJson(
        `${base}/v2/bookings`,
        { method: 'POST', headers: headers({ 'idempotency-key': idempotencyKey }), body: JSON.stringify(body) },
        'failed booking appointment',
      );
      const apt = decodeAppointment(data, 'appointment');
      cfg.onOutboxEvent?.({
        topic: 'booking.appointment.booked',
        idempotencyKey,
        payload: bookingEventPayload(apt),
      });
      return apt;
    },

    async cancelAppointment(actor, appointmentId, reason) {
      requireCap(actor, 'bookings.write');
      const id = requireText(appointmentId, 'appointmentId');
      const cleanReason = reason === undefined ? '' : requireText(reason, 'reason');
      const data = await requestJson(
        `${base}/v2/bookings/${encodeURIComponent(id)}/cancel`,
        {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify(cleanReason === '' ? {} : { reason: cleanReason }),
        },
        'failed cancelling appointment',
      );
      const apt = decodeAppointment(data, 'appointment');
      cfg.onOutboxEvent?.({
        topic: 'booking.appointment.cancelled',
        idempotencyKey: `cancel:${apt.id}`,
        payload: {
          appointmentId: apt.id,
          resourceId: apt.resourceId,
          startUtc: apt.startUtc,
          endUtc: apt.endUtc,
          ...(cleanReason !== '' ? { reason: cleanReason } : {}),
        },
      });
      return apt;
    },

    async captureDeposit(actor, input) {
      requireCap(actor, 'bookings.write');
      const appointmentId = requireText(input.appointmentId, 'appointmentId');
      const amount = parseMinorMoney(input.amount, { positive: true });
      const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
      const body = {
        amountMinor: amount.amountMinor,
        currency: amount.currency,
        wire: 'int-string+iso4217',
        ledgerSync: 'post-journal',
        idempotencyKey,
      };
      const data = await requestJson(
        `${base}/v2/bookings/${encodeURIComponent(appointmentId)}/deposit`,
        { method: 'POST', headers: headers({ 'idempotency-key': idempotencyKey }), body: JSON.stringify(body) },
        'failed capturing deposit',
      );
      const receipt = decodeDepositReceipt(data, 'deposit');
      cfg.onOutboxEvent?.({
        topic: 'booking.payment.captured',
        idempotencyKey,
        payload: depositEventPayload(receipt),
      });
      return receipt;
    },
  };
}
