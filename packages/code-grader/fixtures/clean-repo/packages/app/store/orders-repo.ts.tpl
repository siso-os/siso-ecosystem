// Orders persistence: parameterised SQL only; the database port is injected by the shell.
import { isOrderId } from '@acme/contract';
import type { Order } from '@acme/contract';

export interface Db {
  readonly query: (text: string, values: readonly unknown[]) => Promise<readonly unknown[]>;
}

const LIST_SQL = 'SELECT order_id, amount_minor FROM orders ORDER BY order_id LIMIT $1';
const INSERT_SQL = 'INSERT INTO orders (order_id, amount_minor) VALUES ($1, $2)';

function toOrder(row: unknown): Order | null {
  if (typeof row !== 'object' || row === null) return null;
  const id: unknown = Reflect.get(row, 'order_id');
  const minor: unknown = Reflect.get(row, 'amount_minor');
  return typeof id === 'string' && isOrderId(id) && typeof minor === 'bigint' ? { orderId: id, amountMinor: minor } : null;
}

export async function listOrders(db: Db, pageSize: number): Promise<readonly Order[]> {
  const rows = await db.query(LIST_SQL, [pageSize]);
  return rows.map(toOrder).filter((o): o is Order => o !== null);
}

export async function insertOrder(db: Db, order: Order): Promise<void> {
  await db.query(INSERT_SQL, [order.orderId, order.amountMinor]);
}

export function memoryDb(): Db {
  const rows: unknown[] = [];
  return {
    query: async (text, values) => {
      if (text.startsWith('INSERT')) rows.push({ order_id: values[0], amount_minor: values[1] });
      return text.startsWith('SELECT') ? rows.slice(0, Number(values[0] ?? 0)) : [];
    },
  };
}
