// Is someone on duty? The window is read on the wall clock of the on-duty person's own IANA zone, so 09:00 stays 09:00 when the clocks
// change. A window may cross midnight; its `days` name the day it starts on. A spec that cannot be read throws: guessing would mute a page.

/** 0 is Sunday, as in Date.getUTCDay. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export interface DutySpec {
  /** An IANA zone, such as `Europe/Paris`. */
  readonly timeZone: string;
  /** `HH:MM`, included. */
  readonly start: string;
  /** `HH:MM`, not included. Earlier than `start` means the next morning. */
  readonly end: string;
  /** Days the window starts on. Default: every day. */
  readonly days?: readonly Weekday[];
}

export class DutySpecError extends Error {
  override readonly name = 'DutySpecError';
}

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function minutesOf(clock: string, field: string): number {
  const m = CLOCK.exec(clock);
  if (m === null) throw new DutySpecError(`${field} must be HH:MM, 00:00 to 23:59`);
  return Number(m[1]) * 60 + Number(m[2]);
}

function wallClock(nowMs: number, timeZone: string): { readonly day: number; readonly minute: number } {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch {
    throw new DutySpecError(`${JSON.stringify(timeZone)} is not an IANA time zone`);
  }
  const part = new Map(format.formatToParts(nowMs).map((p) => [p.type, p.value]));
  return { day: DAYS.indexOf(part.get('weekday') ?? ''), minute: Number(part.get('hour')) * 60 + Number(part.get('minute')) };
}

/** True from `start` up to, not including, `end`, on the duty zone's own clock. */
export function isWithinDutyHours(nowMs: number, spec: DutySpec): boolean {
  if (!Number.isFinite(nowMs)) throw new DutySpecError('nowMs must be a time');
  const start = minutesOf(spec.start, 'start'), end = minutesOf(spec.end, 'end');
  if (start === end) throw new DutySpecError('start and end are the same: all day or never cannot be told apart');
  const { day, minute } = wallClock(nowMs, spec.timeZone);
  const startsOn = (d: number): boolean => spec.days === undefined || spec.days.some((x) => x === d);
  if (start < end) return minute >= start && minute < end && startsOn(day);
  return minute >= start ? startsOn(day) : minute < end && startsOn((day + 6) % 7);
}
