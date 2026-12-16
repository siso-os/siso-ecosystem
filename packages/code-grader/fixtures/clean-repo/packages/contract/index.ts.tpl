// Wire contract: the only types the client and the server share.
export type OrderId = string & { readonly __brand: 'OrderId' };

export interface Order {
  readonly orderId: OrderId;
  readonly amountMinor: bigint;
}

export function isOrderId(raw: string): raw is OrderId {
  return /^ord_[a-z0-9]+$/.test(raw);
}
