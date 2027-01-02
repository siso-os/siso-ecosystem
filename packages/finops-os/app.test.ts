import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { connect, counts, Refused, type Ports, type SpendAsk } from '../app/index.ts';
import breaker, { budgetReport, setBudget } from './app.ts';

const START = Date.UTC(2026, 0, 1), HOUR = 3_600_000, MONTH = 31 * 24 * HOUR;
function shop(): { app: ReturnType<typeof connect>; ports: Ports; go: (ms: number) => void } {
  const db = new DatabaseSync(':memory:');
  db.exec(counts);
  for (const step of breaker.tables ?? []) db.exec(step.sqlite);
  let now = START + HOUR;
  const sql: NonNullable<Ports['sql']> = (text, ...args) => db.prepare(text).all(...args);
  const ports: Ports = { now: () => now, random: () => 'unique', report: () => {}, sql };
  return { app: connect([breaker], ports), ports, go: (ms) => { now += ms; } };
}
const ask = (id: string, amountMinor: number, change: Partial<SpendAsk> = {}) =>
  ({ phase: 'before' as const, id, scope: 'one', kind: 'model' as const, amountMinor, currency: 'USD', ...change });
const month = { scope: 'one', capMinor: 1_000, currency: 'USD', startsAt: START, endsAt: START + MONTH, setBy: 'Owner' };
const refused = (reason: string) => (error: unknown): boolean => error instanceof Refused && error.reasons.includes(reason);

test('spending is held at its estimate, settled at its true price, and stops at the cap', () => {
  const at = shop();
  setBudget(at.ports, month);
  at.app.run('spend', ask('a', 600));
  assert.throws(() => at.app.run('spend', ask('b', 401)), refused('budget/over-cap'));
  at.app.run('spend', { phase: 'after', id: 'a', amountMinor: 100 });
  at.app.run('spend', ask('b', 900));
  assert.throws(() => at.app.run('spend', ask('c', 1)), refused('budget/cap-reached'));
  // Above the estimate is still the truth, so it is kept and the next one is stopped.
  at.app.run('spend', { phase: 'after', id: 'b', amountMinor: 950 });
  assert.equal(budgetReport(at.ports, 'one')?.spentMinor, 1_050);
  assert.throws(() => at.app.run('spend', ask('c', 1)), refused('budget/cap-reached'));
  setBudget(at.ports, { ...month, capMinor: 2_000 });
  at.app.run('spend', ask('c', 1));
});

test('PLANTED: every budget that cannot be trusted stops spending instead of letting it through', () => {
  const planted: [string, SpendAsk, (ports: Ports) => void][] = [
    ['budget/none-set', ask('a', 1), () => {}],
    ['budget/none-set', ask('a', 1, { scope: 'two' }), (ports) => { setBudget(ports, month); }],
    ['budget/wrong-period', ask('a', 1), (ports) => { setBudget(ports, { ...month, startsAt: START - MONTH, endsAt: START }); }],
    ['budget/mixed-currency', ask('a', 1, { currency: 'VND' }), (ports) => { setBudget(ports, month); }],
    ['budget/mixed-currency', ask('a', 1, { currency: 'VND' }), (ports) => {
      setBudget(ports, month);
      connect([breaker], ports).run('spend', ask('old', 1));
      setBudget(ports, { ...month, currency: 'VND' });
    }],
    ['budget/already-asked', ask('a', 1), (ports) => { setBudget(ports, month); connect([breaker], ports).run('spend', ask('a', 1)); }],
    ...[0, -5, 1.5, Number.NaN, Infinity].map((n): [string, SpendAsk, (ports: Ports) => void] =>
      ['budget/bad-estimate', ask('a', n), (ports) => { setBudget(ports, month); }]),
    ['budget/incomplete', ask(' ', 1), (ports) => { setBudget(ports, month); }],
  ];
  for (const [reason, wanted, prepare] of planted) {
    const at = shop();
    prepare(at.ports);
    assert.throws(() => at.app.run('spend', { phase: 'before', ...wanted }), refused(reason), reason);
  }
  const at = shop();
  const bare: Ports = { now: at.ports.now, random: at.ports.random, report: at.ports.report };
  assert.throws(() => connect([breaker], bare).run('spend', ask('a', 1)), refused('budget/no-store'));
  for (const wrong of [{ capMinor: 0 }, { capMinor: 1.5 }, { endsAt: START }, { currency: 'dollars' }, { setBy: '' }]) {
    assert.throws(() => { setBudget(at.ports, { ...month, ...wrong }); }, Refused, JSON.stringify(wrong));
  }
});

test('a prepaid wallet plugs in on its own or beside a budget, and money already promised is not spent twice', () => {
  const at = shop();
  let availableMinor = 100;
  const wallet = () => ({ availableMinor, currency: 'USD' });
  at.app.run('spend', ask('a', 70, { wallet }));
  assert.throws(() => at.app.run('spend', ask('b', 31, { wallet })), refused('wallet/empty'));
  at.app.run('spend', ask('b', 30, { wallet }));
  availableMinor = 30;
  at.app.run('spend', { phase: 'after', id: 'a', amountMinor: 70 });
  assert.throws(() => at.app.run('spend', ask('c', 1, { wallet })), refused('wallet/empty'));
  // A job that failed gives its money back.
  at.app.run('spend', { phase: 'after', id: 'b', amountMinor: 0 });
  at.app.run('spend', ask('c', 30, { wallet }));
  for (const [reason, bad] of [
    ['wallet/other-currency', () => ({ availableMinor: 9_999, currency: 'VND' })],
    ['wallet/unreadable', () => ({ availableMinor: Number.NaN, currency: 'USD' })],
  ] as const) assert.throws(() => at.app.run('spend', ask('d', 1, { wallet: bad })), refused(reason));
  assert.throws(() => at.app.run('spend', ask('d', 1, { wallet: () => { throw Error('wallet is down'); } })), /wallet is down/);
  setBudget(at.ports, { ...month, capMinor: 101 });
  availableMinor = 10_000;
  assert.throws(() => at.app.run('spend', ask('d', 2, { wallet })), refused('budget/over-cap'));
});

test('a final price is kept once, and only for a job that was allowed', () => {
  const at = shop();
  setBudget(at.ports, month);
  const settle = (id: string, amountMinor: number) => at.app.run('spend', { phase: 'after', id, amountMinor });
  assert.throws(() => settle('ghost', 5), refused('budget/never-allowed'));
  at.app.run('spend', ask('a', 10));
  assert.throws(() => settle('a', -1), refused('budget/bad-amount'));
  settle('a', 5);
  settle('a', 5);
  assert.throws(() => settle('a', 6), refused('budget/already-settled'));
  assert.equal(budgetReport(at.ports, 'one')?.spentMinor, 5);
});

test('the owner sees budgets that stopped or are close, and jobs that never came back with a price', () => {
  const at = shop();
  assert.equal(budgetReport(at.ports, 'one'), null);
  setBudget(at.ports, month);
  setBudget(at.ports, { ...month, scope: 'two' });
  at.app.run('spend', ask('a', 1_000));
  at.app.run('spend', ask('b', 850, { scope: 'two' }));
  at.app.run('spend', { phase: 'after', id: 'b', amountMinor: 850 });
  at.go(2 * HOUR);
  assert.deepEqual(at.app.describe()[0]?.evidence.map((one) => one.en), [
    'Paid jobs recorded · 1', 'Budgets stopped · 1', 'Budgets nearly used up · 1', 'Paid jobs with no final price · 1',
  ]);
  // What was promised last month is still owed this month.
  at.go(MONTH);
  setBudget(at.ports, { ...month, startsAt: START + MONTH, endsAt: START + 2 * MONTH });
  assert.throws(() => at.app.run('spend', ask('c', 1)), refused('budget/cap-reached'));
  assert.equal(breaker.check?.(), true);
});
