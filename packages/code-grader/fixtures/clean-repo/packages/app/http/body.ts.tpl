// Request bodies are parsed into unknown and narrowed before use.
import { isOrderId } from '@acme/contract';
import type { Order } from '@acme/contract';

export function parseOrder(text: string): Order | null {
  const body: unknown = JSON.parse(text);
  if (typeof body !== 'object' || body === null) return null;
  const id: unknown = Reflect.get(body, 'orderId');
  const minor: unknown = Reflect.get(body, 'amountMinor');
  if (typeof id !== 'string' || !isOrderId(id) || typeof minor !== 'string' || !/^\d+$/.test(minor)) return null;
  return { orderId: id, amountMinor: BigInt(minor) };
}
