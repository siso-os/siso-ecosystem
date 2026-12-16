// Money as integer minor units (bigint): adding and splitting never lose a unit.
import type { Order } from '@acme/contract';

export function addMinor(a: bigint, b: bigint): bigint {
  return a + b;
}

export function sumMinor(orders: readonly Order[]): bigint {
  return orders.reduce((n, o) => n + o.amountMinor, 0n);
}

export function splitMinor(whole: bigint, parts: number): readonly bigint[] {
  const n = BigInt(parts);
  const base = whole / n;
  const rest = whole % n;
  return Array.from({ length: parts }, (_, i) => base + (BigInt(i) < rest ? 1n : 0n));
}

export function assertNever(x: never): never {
  throw new Error(`unexpected value: ${String(x)}`);
}
