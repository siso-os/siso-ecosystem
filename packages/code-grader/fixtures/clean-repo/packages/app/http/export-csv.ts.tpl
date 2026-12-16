// CSV export with an injection guard: a cell starting = + - @ is prefixed with a quote.
import type { Order } from '@acme/contract';

const RISKY = /^[=+\-@\t\r]/;

export function guardFormula(cell: string): string {
  return RISKY.test(cell) ? `'${cell}` : cell;
}

export function ordersCsv(orders: readonly Order[]): string {
  const rows = orders.map((o) => [o.orderId, String(o.amountMinor)].map(guardFormula).join(','));
  return ['order_id,amount_minor', ...rows].join('\n');
}
