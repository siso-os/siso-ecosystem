// Duty hours on the duty person's own clock, on the days the clocks change and across midnight.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DutySpecError, isWithinDutyHours, type DutySpec } from './duty-hours.ts';

const at = (iso: string): number => Date.parse(iso);
const PARIS: DutySpec = { timeZone: 'Europe/Paris', start: '09:00', end: '17:00' };

test('09:00 stays 09:00 local across both clock changes', () => {
  // The clocks go forward on 2026-03-29 and back on 2026-10-25.
  for (const [open, shut] of [
    ['2026-03-28T08:00Z', '2026-03-28T07:59Z'], ['2026-03-29T07:00Z', '2026-03-29T06:59Z'],
    ['2026-10-24T07:00Z', '2026-10-24T06:59Z'], ['2026-10-25T08:00Z', '2026-10-25T07:59Z'],
  ] as const) {
    assert.equal(isWithinDutyHours(at(open), PARIS), true, open);
    assert.equal(isWithinDutyHours(at(shut), PARIS), false, shut);
  }
  assert.equal(isWithinDutyHours(at('2026-03-29T15:00Z'), PARIS), false, 'end is not included');
});

test('an hour that does not exist and an hour that happens twice', () => {
  const night: DutySpec = { timeZone: 'Europe/Paris', start: '02:30', end: '03:30' };
  assert.equal(isWithinDutyHours(at('2026-03-29T00:59Z'), night), false, '01:59, before the jump');
  assert.equal(isWithinDutyHours(at('2026-03-29T01:00Z'), night), true, '03:00, just after it');
  assert.equal(isWithinDutyHours(at('2026-10-25T00:30Z'), night), true, 'the first 02:30');
  assert.equal(isWithinDutyHours(at('2026-10-25T01:30Z'), night), true, 'the second 02:30');
});

test('a night shift belongs to the day it starts on', () => {
  const friday: DutySpec = { timeZone: 'UTC', start: '22:00', end: '06:00', days: [5] };
  assert.equal(isWithinDutyHours(at('2026-01-02T23:00Z'), friday), true, 'Friday night');
  assert.equal(isWithinDutyHours(at('2026-01-03T05:59Z'), friday), true, 'Saturday morning is still that shift');
  assert.equal(isWithinDutyHours(at('2026-01-02T05:00Z'), friday), false, 'Friday morning is the Thursday shift');
  assert.equal(isWithinDutyHours(at('2026-01-03T23:00Z'), friday), false, 'Saturday night');
});

test('a spec that cannot be read throws rather than muting a page', () => {
  for (const wrong of [{ timeZone: 'Mars/Base' }, { start: '9:00' }, { end: '24:00' }, { end: '09:00' }]) {
    assert.throws(() => isWithinDutyHours(0, { ...PARIS, ...wrong }), DutySpecError);
  }
  assert.throws(() => isWithinDutyHours(Number.NaN, PARIS), DutySpecError);
});
