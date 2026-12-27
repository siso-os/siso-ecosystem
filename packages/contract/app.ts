import { count, counted, type Plug, type Ports } from '../app/index.ts';
import { ONCE_TABLE_SQLITE } from './once-sqlite.ts';
import { findSecrets } from './secret-patterns.ts';
import { emptyLedger, trialBalance } from './horizontal-physics.ts';
export { doOnce } from './do-once.ts';
export { WriteCaps } from './write-guard.ts';
export type { OnceStore } from './do-once.ts';
export { forgetOnce, onceHere, sqliteOnceStore } from './once-sqlite.ts';
export type { OnceRun } from './once-sqlite.ts';
export { findSecrets } from './secret-patterns.ts';
export { emptyLedger, postEntry, trialBalance } from './horizontal-physics.ts';
export type { JournalEntry, Ledger } from './horizontal-physics.ts';

// Keep the retry lane in SQL. The Node-only retry runner cannot go into the
// browser bundle, and the host already owns the attempt loop and idempotency.
// Like the external write guard, each token is perMs units for integer refill.
const retryTable = 'CREATE TABLE IF NOT EXISTS foundation_retry (id text primary key, units bigint not null, at bigint not null, paused bigint not null);';
const usual = { burst: 20, perMs: 60_000, cooldownMs: 60_000, failures: 3 };
const state = (p: Ports, id: string) => p.sql?.('SELECT units,at,paused FROM foundation_retry WHERE id=?', id)[0];
const save = (p: Ports, id: string, units: number, at: number, paused: number) => {
  p.sql?.(
    'INSERT INTO foundation_retry (id,units,at,paused) VALUES (?,?,?,?)'
      + ' ON CONFLICT(id) DO UPDATE SET units=excluded.units,at=excluded.at,paused=excluded.paused',
    id, units, at, paused,
  );
};

/** Inside the host transaction. Zero allows the request. Otherwise wait until
 * the returned time, without claiming an intent or consuming another attempt. */
export function retryWindow(p: Ports, service: string, repeat: boolean, options = usual): number {
  const now = p.now(), key = 'service/' + service, row = state(p, key), paused = Number(row?.['paused'] ?? 0);
  if (paused > now) return paused;
  if (repeat) {
    const { burst, perMs } = options, full = burst * perMs, old = state(p, 'shared');
    const at = Number(old?.['at'] ?? now), elapsed = Math.min(perMs, Math.max(0, now - at));
    const units = Math.min(full, Number(old?.['units'] ?? full) + elapsed * burst);
    if (units < perMs) return Math.max(now, at) + Math.ceil((perMs - units) / burst);
    save(p, 'shared', units - perMs, Math.max(now, at), 0);
  }
  // One trial request after a pause. A lost trial cannot lock the service forever.
  if (paused) save(p, key, Number(row?.['units']), now, now + options.cooldownMs);
  return 0;
}

/** True once when the service first stops. A response closes the incident. */
export function serviceResult(p: Ports, service: string, healthy: boolean, options = usual, retryAfterMs = 0): boolean {
  const key = 'service/' + service, row = state(p, key), now = p.now();
  if (healthy) {
    if (row) p.sql?.('DELETE FROM foundation_retry WHERE id=?', key);
    return false;
  }
  const failures = Number(row?.['units'] ?? 0) + 1;
  const down = failures >= options.failures;
  save(p, key, failures, now, Math.max(Number(row?.['paused'] ?? 0), down ? now + options.cooldownMs : 0, retryAfterMs ? now + retryAfterMs : 0));
  return failures === options.failures;
}

const plugs: Plug[] = [
  {
    id: 'do-once', guard: true,
    does: { en: 'Sending the same order twice keeps just one order.', vi: 'Gửi lại cùng một đơn hàng chỉ tạo một đơn.' },
    tables: [{
      number: 1, sqlite: ONCE_TABLE_SQLITE + ';',
      postgres: ONCE_TABLE_SQLITE.replace(' WITHOUT ROWID', ';').replace('held_until INTEGER', 'held_until bigint'),
    }, { number: 2, sqlite: retryTable, postgres: retryTable }],
    sockets: { action(event, ports) {
      if (event.phase === 'after' && event.replay) count(ports, event.kinds.includes('order') ? 'order-repeat' : 'repeat');
    } },
    evidence: (p) => [...counted(p, 'order-repeat', { en: 'Repeat orders stopped · {n}', vi: 'Đơn trùng đã chặn · {n}' }),
      ...counted(p, 'repeat', { en: 'Other repeats stopped · {n}', vi: 'Lần gửi lại khác đã chặn · {n}' })],
    check: () => ONCE_TABLE_SQLITE.includes('PRIMARY KEY'),
  },
  {
    id: 'secret-patterns', guard: true,
    does: { en: 'Private keys are blocked before an agent sends them.', vi: 'Khóa bí mật bị chặn trước khi trợ lý gửi đi.' },
    sockets: { answer(text, ports) {
      if (findSecrets(text).some((hit) => hit.id !== 'jwt')) {
        count(ports, 'secret-patterns');
        throw Error('Private key in outgoing text');
      }
    } },
    evidence: (p) => counted(p, 'secret-patterns', { en: 'Messages blocked · {n}', vi: 'Tin nhắn đã chặn · {n}' }),
    check: () => findSecrets(['-----BEGIN', 'PRIVATE KEY-----'].join(' ')).length > 0,
  },
  {
    id: 'horizontal-physics', guard: true,
    does: { en: 'The cash book accepts only payments whose two sides balance.', vi: 'Sổ quỹ chỉ nhận giao dịch cân bằng cả hai bên.' },
    sockets: { action(event, ports) {
      if (event.phase === 'after' && !event.replay && event.kinds.includes('payment')) count(ports, 'payments');
    } },
    evidence: (p) => counted(p, 'payments', { en: 'Changes to payments · {n}', vi: 'Lần thay đổi thanh toán · {n}' }),
    check: () => trialBalance(emptyLedger('USD')) === 0,
  },
];
export default plugs;
