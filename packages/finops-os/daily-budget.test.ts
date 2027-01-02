import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp } from '../../test-support/harness.ts';
import { main } from './bin/siso-finops.ts';
import { BudgetExceeded, dailyBudget } from './index.ts';

const DAY = 86_400_000;
const clock = (start: number) => {
  let t = start;
  return { now: () => t, set: (ms: number) => { t = ms; } };
};

test('dailyBudget admits up to the limit, refuses before the paid call, and a refusal counts nothing', () => {
  const c = clock(Date.UTC(2027, 0, 2, 10));
  const b = dailyBudget({ limit: 100, what: 'The voice provider', code: 'voice.daily_limit', nowMs: c.now });
  b.admit(60);
  b.admit(40);
  assert.equal(b.used(), 100);
  assert.equal(b.left(), 0);
  assert.throws(() => { b.admit(1); }, (e: unknown) => e instanceof BudgetExceeded && e.status === 429 && e.code === 'voice.daily_limit'
    && /The voice provider has reached today's spend limit; it resets at 00:00 UTC/.test(e.message));
  assert.equal(b.used(), 100, 'the refused admission counted nothing');
  b.admit(0);
  assert.equal(b.used(), 100);
});

test('a key admitted today is free: the same subject asked again is the provider session, not a second charge', () => {
  const c = clock(Date.UTC(2027, 0, 2, 10));
  const b = dailyBudget({ limit: 10, what: 'ID checks', code: 'kyc.daily_limit', nowMs: c.now });
  b.admit(10, 'subject-1');
  b.admit(10, 'subject-1');
  assert.equal(b.used(), 10);
  assert.throws(() => { b.admit(1, 'subject-2'); }, BudgetExceeded);
  // A refused key was never admitted: asking again after the day turns is charged.
  c.set(Date.UTC(2027, 0, 3, 0, 0, 0, 1));
  b.admit(4, 'subject-1');
  assert.equal(b.used(), 4, 'yesterday\'s keys are forgotten with yesterday\'s count');
});

test('the count resets at 00:00 UTC, not on a 24 h sliding window or the host time zone', () => {
  const c = clock(Date.UTC(2027, 0, 2, 23, 59, 59, 999));
  const b = dailyBudget({ limit: 5, what: 'SMS', code: 'sms.daily_limit', nowMs: c.now });
  b.admit(5);
  assert.throws(() => { b.admit(1); }, BudgetExceeded);
  c.set(Date.UTC(2027, 0, 3));
  assert.equal(b.used(), 0);
  b.admit(5);
  c.set(Date.UTC(2027, 0, 3) + DAY - 1);
  assert.throws(() => { b.admit(1); }, BudgetExceeded, 'still the same UTC day');
});

test('planted bugs: float units, negative units and a zero or fractional limit are refused, never silently admitted', () => {
  assert.throws(() => dailyBudget({ limit: 0, what: 'x', code: 'x.limit' }), RangeError);
  assert.throws(() => dailyBudget({ limit: 1.5, what: 'x', code: 'x.limit' }), RangeError);
  assert.throws(() => dailyBudget({ limit: 10, what: 'x', code: ' ' }), RangeError);
  const b = dailyBudget({ limit: 10, what: 'Model calls', code: 'llm.daily_limit' });
  for (const bad of [0.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => { b.admit(bad); }, RangeError);
  assert.equal(b.used(), 0);
  // A negative admission would have been a refund that reopens the ceiling; a retry loop must still hit the wall.
  let calls = 0;
  const paid = (): void => { b.admit(1); calls++; };
  assert.throws(() => { for (let i = 0; i < 1_000; i++) paid(); }, BudgetExceeded);
  assert.equal(calls, 10, 'a runaway retry loop made exactly the ceiling\'s worth of paid calls');
});

test('siso-finops daily replays a call log through the ceiling: red on the first refused call, day by UTC day', (t) => {
  const dir = makeTmp(t, 'finops-daily');
  const run = (config: unknown, ...more: string[]): readonly [number, string] => {
    const p = join(dir, 'log.json'), out: string[] = [];
    writeFileSync(p, JSON.stringify(config));
    return [main(['daily', '--config', p, ...more], (s) => { out.push(s); }), out.join('')];
  };
  const at = (h: number, m = 0): number => Date.UTC(2027, 0, 2, h, m);
  const base = { limit: 10, what: 'The voice provider', code: 'voice.daily_limit' };
  // Out of order on purpose: the replay goes by time, and the key asked again the same day is free.
  const calls = [{ atMs: at(12), units: 4, key: 's1' }, { atMs: at(9), units: 6, key: 's1' }, { atMs: at(10), units: 4, key: 's2' }];
  assert.deepEqual(run({ ...base, calls }), [0, 'daily: clean, ceiling 10 units a UTC day\n  2027-01-02  admitted 3 calls, 10 units, refused 0\n']);
  const runaway = [...calls, { atMs: at(13), units: 1 }, { atMs: at(14), units: 1, key: 's3' }, { atMs: at(24, 1), units: 10 }];
  const [code, text] = run({ ...base, calls: runaway });
  assert.equal(code, 1, 'a refused call is red');
  assert.match(text, /^daily: 2 calls refused, ceiling 10 units a UTC day$/m);
  assert.match(text, /2027-01-02 {2}admitted 3 calls, 10 units, refused 2/);
  assert.match(text, /2027-01-03 {2}admitted 1 calls, 10 units, refused 0/, 'the count starts again at 00:00 UTC');
  assert.match(text, /refused 2027-01-02T14:00:00\.000Z 1 units \(s3\): voice\.daily_limit/);
  const json = run({ ...base, calls: runaway }, '--json')[1];
  assert.match(json, /"check": "daily"[\s\S]*"refused": 2[\s\S]*"ok": false/);
  // Planted bugs in the log are refused whole, never replayed half-read.
  assert.equal(run({ ...base, calls: [{ atMs: at(9), units: 1.5 }] })[0], 1, 'a fractional unit is a config problem');
  assert.equal(run({ ...base, limit: 0, calls })[0], 1, 'a zero ceiling is a config problem');
  assert.match(run({ ...base, calls: [{ atMs: at(9), units: 1, cost: 3 }] })[1], /config: /, 'an unknown field is named');
  assert.equal(main(['daily'], () => undefined), 2, 'no --config is bad usage');
});
