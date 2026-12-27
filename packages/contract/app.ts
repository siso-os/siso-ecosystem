import { count, counted, type Plug } from '../app/index.ts';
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

const plugs: Plug[] = [
  {
    id: 'do-once', guard: true,
    does: { en: 'Sending the same order twice keeps just one order.', vi: 'Gửi lại cùng một đơn hàng chỉ tạo một đơn.' },
    tables: [{
      number: 1, sqlite: ONCE_TABLE_SQLITE + ';',
      postgres: ONCE_TABLE_SQLITE.replace(' WITHOUT ROWID', ';').replace('held_until INTEGER', 'held_until bigint'),
    }],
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
