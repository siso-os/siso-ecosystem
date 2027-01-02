import { Refused, count, counted, type Evidence, type Plug, type Ports, type SpendAsk, type StoreRow } from '../app/index.ts';
import { evaluateBudget, type BudgetPolicy, type BudgetReport, type SpendReading } from './budget-circuit-breaker.ts';

type Ask = (statement: string, ...args: (string | number | null)[]) => readonly StoreRow[];
function store(ports: Ports): Ask {
  // With nowhere to add up what was spent, nothing may be spent.
  if (!ports.sql) throw new Refused('Spending', ['budget/no-store']);
  return ports.sql;
}

const tables = `CREATE TABLE IF NOT EXISTS foundation_budget (scope text primary key, cap_minor bigint not null, currency text not null,
  starts_at bigint not null, ends_at bigint not null, set_by text not null, set_at bigint not null);
CREATE TABLE IF NOT EXISTS foundation_spend_turn (scope text primary key, turn bigint not null);
CREATE TABLE IF NOT EXISTS foundation_spend (id text primary key, scope text not null, kind text not null, currency text not null,
  amount_minor bigint not null, asked_at bigint not null, settled_at bigint);
CREATE INDEX IF NOT EXISTS foundation_spend_scope ON foundation_spend (scope, settled_at);`;

export interface Budget { scope: string; capMinor: number; currency: string; startsAt: number; endsAt: number; setBy: string }
/** One budget per scope. Setting it again is how a person raises the cap or opens the next period. */
export function setBudget(ports: Ports, budget: Budget): void {
  const sql = store(ports), at = ports.now();
  const report = evaluateBudget(policyOf(budget.capMinor, budget.currency, budget.startsAt, budget.endsAt), [], budget.startsAt);
  const reasons = report.level === 'HARD_STOP' ? report.reasons.map(one => one.code) : [];
  if (!budget.scope.trim() || !budget.setBy.trim()) reasons.push('budget/incomplete');
  if (reasons.length) throw new Refused('Budget', reasons);
  sql(
    `INSERT INTO foundation_budget (scope,cap_minor,currency,starts_at,ends_at,set_by,set_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(scope) DO UPDATE SET cap_minor=excluded.cap_minor,currency=excluded.currency,starts_at=excluded.starts_at,
      ends_at=excluded.ends_at,set_by=excluded.set_by,set_at=excluded.set_at`,
    budget.scope, budget.capMinor, budget.currency, budget.startsAt, budget.endsAt, budget.setBy.trim(), at,
  );
}

// Amounts come back added up for the whole period, so the burn rate is measured over the whole period too.
const policyOf = (capMinor: number, currency: string, periodStartMs: number, periodEndMs: number): BudgetPolicy => ({
  capMinor, currency, periodStartMs, periodEndMs, warnBps: 8_000, throttleBps: 9_500, egressWarnBps: 5_000, egressThrottleBps: 10_000,
  egressFloorMinor: 1_000, burnWindowMs: Math.max(1, periodEndMs - periodStartMs), reactionMs: 0, maxMeterAgeMs: Number.MAX_SAFE_INTEGER,
});
const kinds = ['compute', 'egress', 'storage', 'model', 'other'] as const;
const kindOf = (value: unknown): SpendReading['kind'] => kinds.find(one => one === value) ?? 'other';

interface Promised { readonly amountMinor: number; readonly currencies: readonly string[] }
/** Spending that was allowed and has no final price yet. It counts as spent until it does. */
function promised(sql: Ask, scope: string): Promised {
  const rows = sql('SELECT currency,SUM(amount_minor) AS total FROM foundation_spend WHERE scope=? AND settled_at IS NULL GROUP BY currency', scope);
  return { amountMinor: rows.reduce((sum, row) => sum + Number(row['total']), 0), currencies: rows.map(row => String(row['currency'])) };
}
/** What the budget of this scope says now, or null when it has none. */
export function budgetReport(ports: Ports, scope: string): (BudgetReport & { readonly capMinor: number; readonly currency: string }) | null {
  const sql = store(ports), row = sql('SELECT * FROM foundation_budget WHERE scope=?', scope)[0], now = ports.now();
  if (!row) return null;
  const capMinor = Number(row['cap_minor']), currency = String(row['currency']), startsAt = Number(row['starts_at']), open = promised(sql, scope);
  const readings = sql(
    `SELECT kind,currency,SUM(amount_minor) AS total,MAX(settled_at) AS at FROM foundation_spend
      WHERE scope=? AND settled_at>=? GROUP BY kind,currency ORDER BY kind,currency`, scope, startsAt,
  ).map(one => ({ kind: kindOf(one['kind']), currency: String(one['currency']), amountMinor: Number(one['total']), atMs: Number(one['at']) }));
  // A promise in another currency cannot be added up, so it is handed over as a reading the breaker refuses.
  const strange = open.currencies.filter(one => one !== currency).map(one => ({ kind: 'other' as const, currency: one, amountMinor: 0, atMs: now }));
  const policy = policyOf(capMinor, currency, startsAt, Number(row['ends_at']));
  return { ...evaluateBudget(policy, [...readings, ...strange], now, { reservedMinor: open.amountMinor }), capMinor, currency };
}

function walletProblems(ask: SpendAsk, wallet: () => { availableMinor: number; currency: string }, open: Promised): string[] {
  const held = wallet();
  if (!Number.isSafeInteger(held.availableMinor)) return ['wallet/unreadable'];
  if (held.currency !== ask.currency || open.currencies.some(one => one !== ask.currency)) return ['wallet/other-currency'];
  return ask.amountMinor > held.availableMinor - open.amountMinor ? ['wallet/empty'] : [];
}
/** The reasons this spending may not start. None means it may. */
function problems(ask: SpendAsk, ports: Ports): readonly string[] {
  if (!ask.id.trim() || !ask.scope.trim()) return ['budget/incomplete'];
  // An estimate of 0 would let any number of calls through, so the smallest is 1.
  if (!Number.isSafeInteger(ask.amountMinor) || ask.amountMinor < 1) return ['budget/bad-estimate'];
  const sql = store(ports);
  if (sql('SELECT id FROM foundation_spend WHERE id=?', ask.id).length) return ['budget/already-asked'];
  const report = budgetReport(ports, ask.scope), out: string[] = [];
  if (!report && !ask.wallet) return ['budget/none-set'];
  if (report?.level === 'HARD_STOP') out.push(...report.reasons.filter(one => one.level === 'HARD_STOP').map(one => one.code));
  else if (report) {
    const open = promised(sql, ask.scope).amountMinor;
    if (report.currency !== ask.currency) out.push('budget/mixed-currency');
    else if (ask.amountMinor > report.capMinor - report.spentMinor - open) out.push('budget/over-cap');
  }
  if (ask.wallet) out.push(...walletProblems(ask, ask.wallet, promised(sql, ask.scope)));
  return out;
}
function before(ask: SpendAsk, ports: Ports): void {
  // Writing this row first makes two requests for one scope take turns, so they cannot both spend the last of it.
  store(ports)('INSERT INTO foundation_spend_turn (scope,turn) VALUES (?,1) ON CONFLICT(scope) DO UPDATE SET turn=foundation_spend_turn.turn+1', ask.scope);
  const reasons = problems(ask, ports);
  if (reasons.length) throw new Refused('Spending', reasons);
  store(ports)(
    'INSERT INTO foundation_spend (id,scope,kind,currency,amount_minor,asked_at) VALUES (?,?,?,?,?,?)',
    ask.id, ask.scope, ask.kind, ask.currency, ask.amountMinor, ports.now(),
  );
}
function after(id: string, amountMinor: number, ports: Ports): void {
  const sql = store(ports), row = sql('SELECT amount_minor,settled_at FROM foundation_spend WHERE id=?', id)[0];
  if (!row) throw new Refused('Spending record', ['budget/never-allowed']);
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new Refused('Spending record', ['budget/bad-amount']);
  if (row['settled_at'] !== null) {
    if (Number(row['amount_minor']) !== amountMinor) throw new Refused('Spending record', ['budget/already-settled']);
    return;
  }
  // The true price is kept even above the estimate. The next request is the one that is stopped.
  sql('UPDATE foundation_spend SET amount_minor=?,settled_at=? WHERE id=?', amountMinor, ports.now(), id);
  count(ports, 'spend-settled');
}

const HOUR = 3_600_000;
const plug: Plug = {
  id: 'spend-breaker', guard: true, optional: true,
  does: {
    en: 'AI and computer time stop before they cost more than the budget or the prepaid wallet.',
    vi: 'AI và máy tính dừng lại trước khi chi quá ngân sách hoặc số dư trả trước.',
  },
  tables: [{ number: 1, sqlite: tables, postgres: tables }],
  sockets: { spend(event, ports) {
    if (event.phase === 'before') before(event, ports);
    else after(event.id, event.amountMinor, ports);
  } },
  evidence(ports) {
    const sql = store(ports), out: Evidence[] = counted(ports, 'spend-settled', { en: 'Paid jobs recorded · {n}', vi: 'Việc trả phí đã ghi · {n}' });
    const reports = sql('SELECT scope FROM foundation_budget ORDER BY scope LIMIT 200').map(row => budgetReport(ports, String(row['scope'])));
    const tell = (n: number, en: string, vi: string) => { if (n) out.push({ en: `${en} · ${n}`, vi: `${vi} · ${n}`, alert: true }); };
    tell(reports.filter(one => one?.level === 'HARD_STOP').length, 'Budgets stopped', 'Ngân sách đã dừng');
    tell(reports.filter(one => one?.level === 'WARN' || one?.level === 'THROTTLE').length, 'Budgets nearly used up', 'Ngân sách sắp hết');
    const waiting = sql('SELECT COUNT(*) AS n FROM foundation_spend WHERE settled_at IS NULL AND asked_at<?', ports.now() - HOUR)[0];
    tell(Number(waiting?.['n'] ?? 0), 'Paid jobs with no final price', 'Việc trả phí chưa có giá cuối');
    return out;
  },
  check() {
    const policy = policyOf(1_000, 'USD', 0, 10 * HOUR);
    const level = (amountMinor: number, currency = 'USD') => evaluateBudget(policy, [{ kind: 'model', atMs: HOUR, amountMinor, currency }], HOUR).level;
    return level(10) === 'OK' && level(1_000) === 'HARD_STOP' && level(10, 'VND') === 'HARD_STOP';
  },
};
export default plug;
