// Reference OSS Adapter: `commerce` (Medusa MIT unmodified service) with seamless twin -> live switch.
// Enforces capability RBAC, integer-minor-unit pricing (`int-string+iso4217`, no floats), idempotent orders/refunds,
// atomic oversell prevention, and `commerce.order.paid` / `commerce.stock.low` outbox events.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_CENTS, isRecord, parseJson, sha256 } from '../../../../packages/contract/contract.api.ts';
import type { ActorContext, AdapterMode } from '../index.ts';

export type CommerceCapability =
  | 'catalog.read'
  | 'catalog.write'
  | 'orders.read'
  | 'orders.write'
  | 'orders.refund'
  | 'stock.adjust';

export type CommerceErrorCode =
  | 'DENIED'
  | 'NOT_FOUND'
  | 'BAD_INPUT'
  | 'INVALID_MONEY'
  | 'CURRENCY_MISMATCH'
  | 'OUT_OF_STOCK'
  | 'INVALID_STATE'
  | 'REFUND_EXCEEDS_TOTAL'
  | 'IDEMPOTENCY_CONFLICT'
  | 'MISCONFIGURED'
  | 'UPSTREAM'
  | 'TIMEOUT';

export type CommerceOrderStatus = 'pending' | 'paid' | 'partially_refunded' | 'refunded';

/** Money crosses every boundary as an unsigned decimal integer string of minor units plus uppercase ISO 4217 code. */
export interface MinorMoney {
  readonly amount: string;
  readonly currency: string;
}

export interface CommerceProduct {
  readonly id: string;
  readonly sku: string;
  readonly title: string;
  readonly description: string;
  readonly unitPrice: MinorMoney;
  readonly stockOnHand: number;
  readonly lowStockThreshold: number;
  readonly active: boolean;
}

export interface CommerceStockLevel {
  readonly productId: string;
  readonly sku: string;
  readonly onHand: number;
  readonly lowStockThreshold: number;
  readonly lowStock: boolean;
}

export interface CommerceOrderLine {
  readonly productId: string;
  readonly quantity: number;
  readonly unitPrice: MinorMoney;
  readonly lineTotal: MinorMoney;
}

export interface CommerceOrder {
  readonly id: string;
  readonly customerRef: string;
  readonly currency: string;
  readonly lines: readonly CommerceOrderLine[];
  readonly total: MinorMoney;
  readonly refundedTotal: MinorMoney;
  readonly status: CommerceOrderStatus;
  readonly idempotencyKey: string;
  readonly paymentRef: string | null;
  readonly createdAt: string;
  readonly paidAt: string | null;
}

export interface CommerceRefund {
  readonly id: string;
  readonly orderId: string;
  readonly amount: MinorMoney;
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}

export interface CreateOrderLineInput {
  readonly productId: string;
  readonly quantity: number;
  readonly unitPrice?: MinorMoney;
}

export interface CreateOrderInput {
  readonly customerRef: string;
  readonly currency: string;
  readonly lines: readonly CreateOrderLineInput[];
  readonly idempotencyKey: string;
}

export interface RefundOrderInput {
  readonly orderId: string;
  readonly amount: MinorMoney;
  readonly reason: string;
  readonly idempotencyKey: string;
}

export interface CommerceOutboxEvent {
  readonly topic: 'commerce.order.paid' | 'commerce.stock.low';
  readonly idempotencyKey: string;
  readonly payload: Readonly<Record<string, string | number | boolean>>;
}

export interface CommerceTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'commerce';
  readonly version: string;
  readonly syntheticOnly: true;
  readonly upstream: string;
  readonly defaultCurrency: string;
  readonly products: readonly CommerceProduct[];
  readonly orders: readonly CommerceOrder[];
}

export interface CommerceConfig {
  readonly mode: AdapterMode;
  readonly fixturePath?: string;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly timeoutMs?: number;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: CommerceOutboxEvent) => void;
}

export interface CommercePort {
  listProducts(actor: ActorContext): Promise<readonly CommerceProduct[]>;
  getStock(actor: ActorContext, productId: string): Promise<CommerceStockLevel>;
  adjustStock(actor: ActorContext, productId: string, delta: number, reason: string): Promise<CommerceStockLevel>;
  createOrder(actor: ActorContext, input: CreateOrderInput): Promise<CommerceOrder>;
  markOrderPaid(actor: ActorContext, orderId: string, paymentRef: string): Promise<CommerceOrder>;
  refundOrder(actor: ActorContext, input: RefundOrderInput): Promise<CommerceRefund>;
}

export class CommerceAdapterError extends Error {
  readonly code: CommerceErrorCode;
  constructor(code: CommerceErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'CommerceAdapterError';
    this.code = code;
  }
}

export const DEFAULT_COMMERCE_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'commerce', 'fixture.json',
);

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_MINOR_BIGINT = BigInt(MAX_CENTS);
const INT_STRING_RE = /^(?:0|[1-9][0-9]*)$/;
const ISO4217_RE = /^[A-Z]{3}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ORDER_STATUSES: readonly CommerceOrderStatus[] = ['pending', 'paid', 'partially_refunded', 'refunded'];

const requireCap = (actor: ActorContext, cap: CommerceCapability): void => {
  if (!actor.capabilities.includes(cap)) {
    throw new CommerceAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
};

const requireNonEmpty = (value: unknown, fieldName: string): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CommerceAdapterError('BAD_INPUT', `${fieldName} must be a non-empty string.`);
  }
  return value.trim();
};

const requireCurrency = (value: unknown, fieldName: string): string => {
  if (typeof value !== 'string' || !ISO4217_RE.test(value)) {
    throw new CommerceAdapterError('INVALID_MONEY', `${fieldName} must be an uppercase ISO 4217 3-letter code.`);
  }
  return value;
};

const requireIdempotencyKey = (value: unknown): string => {
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_RE.test(value)) {
    throw new CommerceAdapterError('BAD_INPUT', 'idempotencyKey must be 1..128 characters of [A-Za-z0-9._:-].');
  }
  return value;
};

const requirePositiveInt = (value: unknown, fieldName: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new CommerceAdapterError('BAD_INPUT', `${fieldName} must be a positive safe integer.`);
  }
  return value;
};

const requireNonNegativeInt = (value: unknown, fieldName: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new CommerceAdapterError('BAD_INPUT', `${fieldName} must be a non-negative safe integer.`);
  }
  return value;
};

const requireNonZeroInt = (value: unknown, fieldName: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value === 0) {
    throw new CommerceAdapterError('BAD_INPUT', `${fieldName} must be a non-zero safe integer.`);
  }
  return value;
};

/** Strictly parses `int-string+iso4217` minor units. Refuses JS numbers, floats, signs, whitespace, and bad codes. */
export function parseMinorMoney(input: unknown, fieldName = 'money'): MinorMoney {
  if (!isRecord(input)) {
    throw new CommerceAdapterError('INVALID_MONEY', `${fieldName} must be an { amount, currency } object.`);
  }
  const amount = input['amount'];
  if (typeof amount !== 'string' || !INT_STRING_RE.test(amount)) {
    throw new CommerceAdapterError(
      'INVALID_MONEY',
      `${fieldName}.amount must be an unsigned integer string (no floats, signs, or decimals).`,
    );
  }
  if (BigInt(amount) > MAX_MINOR_BIGINT) {
    throw new CommerceAdapterError('INVALID_MONEY', `${fieldName}.amount exceeds MAX_CENTS (${MAX_CENTS}).`);
  }
  const currency = requireCurrency(input['currency'], `${fieldName}.currency`);
  return { amount, currency };
}

const checkMinorBounds = (value: bigint, label: string): string => {
  if (value < 0n || value > MAX_MINOR_BIGINT) {
    throw new CommerceAdapterError('INVALID_MONEY', `${label} exceeds integer minor-unit bounds.`);
  }
  return value.toString();
};

const cloneMoney = (m: MinorMoney): MinorMoney => ({ amount: m.amount, currency: m.currency });
const cloneProduct = (p: CommerceProduct): CommerceProduct => ({ ...p, unitPrice: cloneMoney(p.unitPrice) });
const cloneLine = (l: CommerceOrderLine): CommerceOrderLine => ({
  ...l, unitPrice: cloneMoney(l.unitPrice), lineTotal: cloneMoney(l.lineTotal),
});
const cloneOrder = (o: CommerceOrder): CommerceOrder => ({
  ...o,
  lines: o.lines.map(cloneLine),
  total: cloneMoney(o.total),
  refundedTotal: cloneMoney(o.refundedTotal),
});
const cloneRefund = (r: CommerceRefund): CommerceRefund => ({ ...r, amount: cloneMoney(r.amount) });

const stockLevelOf = (p: CommerceProduct): CommerceStockLevel => ({
  productId: p.id,
  sku: p.sku,
  onHand: p.stockOnHand,
  lowStockThreshold: p.lowStockThreshold,
  lowStock: p.stockOnHand <= p.lowStockThreshold,
});

const orderPaidEvent = (o: CommerceOrder, paymentRef: string): CommerceOutboxEvent => ({
  topic: 'commerce.order.paid',
  idempotencyKey: `order-paid:${o.id}:${paymentRef}`,
  payload: {
    orderId: o.id,
    customerRef: o.customerRef,
    amount: o.total.amount,
    currency: o.total.currency,
    paymentRef,
  },
});

const stockLowEvent = (s: CommerceStockLevel, seq: number): CommerceOutboxEvent => ({
  topic: 'commerce.stock.low',
  idempotencyKey: `stock-low:${s.productId}:${s.onHand}:${seq}`,
  payload: {
    productId: s.productId,
    sku: s.sku,
    onHand: s.onHand,
    lowStockThreshold: s.lowStockThreshold,
  },
});

interface ValidatedOrderInput {
  readonly customerRef: string;
  readonly currency: string;
  readonly idempotencyKey: string;
  readonly lines: readonly {
    readonly productId: string;
    readonly quantity: number;
    readonly unitPrice?: MinorMoney;
  }[];
  readonly fingerprint: string;
}

function validateOrderInput(input: CreateOrderInput): ValidatedOrderInput {
  const customerRef = requireNonEmpty(input.customerRef, 'customerRef');
  const currency = requireCurrency(input.currency, 'currency');
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new CommerceAdapterError('BAD_INPUT', 'order must include at least one line item.');
  }
  const lines = input.lines.map((line, idx) => {
    const productId = requireNonEmpty(line.productId, `lines[${idx}].productId`);
    const quantity = requirePositiveInt(line.quantity, `lines[${idx}].quantity`);
    if (line.unitPrice === undefined) return { productId, quantity };
    const unitPrice = parseMinorMoney(line.unitPrice, `lines[${idx}].unitPrice`);
    if (unitPrice.currency !== currency) {
      throw new CommerceAdapterError(
        'CURRENCY_MISMATCH',
        `lines[${idx}].unitPrice currency "${unitPrice.currency}" does not match order currency "${currency}".`,
      );
    }
    return { productId, quantity, unitPrice };
  });
  const fingerprint = sha256(JSON.stringify({ customerRef, currency, lines }));
  return { customerRef, currency, idempotencyKey, lines, fingerprint };
}

interface ValidatedRefundInput {
  readonly orderId: string;
  readonly amount: MinorMoney;
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly fingerprint: string;
}

function validateRefundInput(input: RefundOrderInput): ValidatedRefundInput {
  const orderId = requireNonEmpty(input.orderId, 'orderId');
  const amount = parseMinorMoney(input.amount, 'refund.amount');
  if (BigInt(amount.amount) <= 0n) {
    throw new CommerceAdapterError('INVALID_MONEY', 'refund.amount must be greater than zero minor units.');
  }
  const reason = requireNonEmpty(input.reason, 'reason');
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey);
  const fingerprint = sha256(JSON.stringify({ orderId, amount, reason }));
  return { orderId, amount, reason, idempotencyKey, fingerprint };
}

interface IdemEntry<T> {
  readonly fingerprint: string;
  readonly value: T;
}

function decodeProduct(raw: unknown, label: string): CommerceProduct {
  if (!isRecord(raw)) throw new CommerceAdapterError('BAD_INPUT', `${label} must be an object.`);
  const id = requireNonEmpty(raw['id'], `${label}.id`);
  const sku = requireNonEmpty(raw['sku'], `${label}.sku`);
  const title = requireNonEmpty(raw['title'], `${label}.title`);
  const description = typeof raw['description'] === 'string' ? raw['description'] : '';
  const unitPrice = parseMinorMoney(raw['unitPrice'], `${label}.unitPrice`);
  const stockOnHand = requireNonNegativeInt(raw['stockOnHand'], `${label}.stockOnHand`);
  const lowStockThreshold = requireNonNegativeInt(raw['lowStockThreshold'], `${label}.lowStockThreshold`);
  const active = typeof raw['active'] === 'boolean' ? raw['active'] : true;
  return { id, sku, title, description, unitPrice, stockOnHand, lowStockThreshold, active };
}

function decodeStockLevel(raw: unknown, label: string): CommerceStockLevel {
  if (!isRecord(raw)) throw new CommerceAdapterError('BAD_INPUT', `${label} must be an object.`);
  const productId = requireNonEmpty(raw['productId'], `${label}.productId`);
  const sku = requireNonEmpty(raw['sku'], `${label}.sku`);
  const onHand = requireNonNegativeInt(raw['onHand'], `${label}.onHand`);
  const lowStockThreshold = requireNonNegativeInt(raw['lowStockThreshold'], `${label}.lowStockThreshold`);
  return { productId, sku, onHand, lowStockThreshold, lowStock: onHand <= lowStockThreshold };
}

function decodeOrderLine(raw: unknown, orderCurrency: string, label: string): CommerceOrderLine {
  if (!isRecord(raw)) throw new CommerceAdapterError('BAD_INPUT', `${label} must be an object.`);
  const productId = requireNonEmpty(raw['productId'], `${label}.productId`);
  const quantity = requirePositiveInt(raw['quantity'], `${label}.quantity`);
  const unitPrice = parseMinorMoney(raw['unitPrice'], `${label}.unitPrice`);
  const lineTotal = parseMinorMoney(raw['lineTotal'], `${label}.lineTotal`);
  if (unitPrice.currency !== orderCurrency || lineTotal.currency !== orderCurrency) {
    throw new CommerceAdapterError('CURRENCY_MISMATCH', `${label} currency does not match order currency "${orderCurrency}".`);
  }
  if (BigInt(unitPrice.amount) * BigInt(quantity) !== BigInt(lineTotal.amount)) {
    throw new CommerceAdapterError('INVALID_MONEY', `${label}.lineTotal does not equal unitPrice * quantity.`);
  }
  return { productId, quantity, unitPrice, lineTotal };
}

function decodeOrder(raw: unknown, label: string): CommerceOrder {
  if (!isRecord(raw)) throw new CommerceAdapterError('BAD_INPUT', `${label} must be an object.`);
  const id = requireNonEmpty(raw['id'], `${label}.id`);
  const customerRef = requireNonEmpty(raw['customerRef'], `${label}.customerRef`);
  const currency = requireCurrency(raw['currency'], `${label}.currency`);
  const rawLines = raw['lines'];
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new CommerceAdapterError('BAD_INPUT', `${label}.lines must be a non-empty array.`);
  }
  const lines = rawLines.map((l, idx) => decodeOrderLine(l, currency, `${label}.lines[${idx}]`));
  const total = parseMinorMoney(raw['total'], `${label}.total`);
  const refundedTotal = parseMinorMoney(raw['refundedTotal'], `${label}.refundedTotal`);
  if (total.currency !== currency || refundedTotal.currency !== currency) {
    throw new CommerceAdapterError('CURRENCY_MISMATCH', `${label} money currency mismatch with "${currency}".`);
  }
  const expectedTotal = lines.reduce((sum, l) => sum + BigInt(l.lineTotal.amount), 0n);
  if (BigInt(total.amount) !== expectedTotal) {
    throw new CommerceAdapterError('INVALID_MONEY', `${label}.total does not equal sum of line totals.`);
  }
  if (BigInt(refundedTotal.amount) > BigInt(total.amount)) {
    throw new CommerceAdapterError('REFUND_EXCEEDS_TOTAL', `${label}.refundedTotal exceeds order total.`);
  }
  const status = ORDER_STATUSES.find((s) => s === raw['status']);
  if (status === undefined) {
    throw new CommerceAdapterError('INVALID_STATE', `${label}.status "${String(raw['status'])}" is invalid.`);
  }
  const idempotencyKey = requireIdempotencyKey(raw['idempotencyKey']);
  const paymentRef = raw['paymentRef'] === null || raw['paymentRef'] === undefined
    ? null : requireNonEmpty(raw['paymentRef'], `${label}.paymentRef`);
  const createdAt = requireNonEmpty(raw['createdAt'], `${label}.createdAt`);
  const paidAt = raw['paidAt'] === null || raw['paidAt'] === undefined
    ? null : requireNonEmpty(raw['paidAt'], `${label}.paidAt`);
  return { id, customerRef, currency, lines, total, refundedTotal, status, idempotencyKey, paymentRef, createdAt, paidAt };
}

function decodeRefund(raw: unknown, label: string): CommerceRefund {
  if (!isRecord(raw)) throw new CommerceAdapterError('BAD_INPUT', `${label} must be an object.`);
  return {
    id: requireNonEmpty(raw['id'], `${label}.id`),
    orderId: requireNonEmpty(raw['orderId'], `${label}.orderId`),
    amount: parseMinorMoney(raw['amount'], `${label}.amount`),
    reason: requireNonEmpty(raw['reason'], `${label}.reason`),
    idempotencyKey: requireIdempotencyKey(raw['idempotencyKey']),
    createdAt: requireNonEmpty(raw['createdAt'], `${label}.createdAt`),
  };
}

/** Loads and strictly validates a synthetic `twins/commerce/fixture.json` file. */
export function loadCommerceTwinFixture(fixturePath = DEFAULT_COMMERCE_FIXTURE_PATH): CommerceTwinFixture {
  let raw: unknown;
  try {
    raw = parseJson(readFileSync(fixturePath, 'utf8'));
  } catch (err) {
    throw new CommerceAdapterError('BAD_INPUT', `failed reading fixture "${fixturePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(raw)) throw new CommerceAdapterError('BAD_INPUT', 'commerce twin fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1' || raw['block'] !== 'commerce') {
    throw new CommerceAdapterError('BAD_INPUT', 'commerce twin fixture must have schema "siso.twin-fixture/1" and block "commerce".');
  }
  if (raw['syntheticOnly'] !== true) {
    throw new CommerceAdapterError('BAD_INPUT', 'commerce twin fixture must declare syntheticOnly: true.');
  }
  const version = requireNonEmpty(raw['version'], 'fixture.version');
  const upstream = requireNonEmpty(raw['upstream'], 'fixture.upstream');
  const defaultCurrency = requireCurrency(raw['defaultCurrency'], 'fixture.defaultCurrency');
  if (!Array.isArray(raw['products']) || !Array.isArray(raw['orders'])) {
    throw new CommerceAdapterError('BAD_INPUT', 'commerce twin fixture requires products and orders arrays.');
  }
  const products = raw['products'].map((p, i) => decodeProduct(p, `fixture.products[${i}]`));
  const orders = raw['orders'].map((o, i) => decodeOrder(o, `fixture.orders[${i}]`));
  return { schema: 'siso.twin-fixture/1', block: 'commerce', version, syntheticOnly: true, upstream, defaultCurrency, products, orders };
}

/** Deterministic offline twin backed by `twins/commerce/fixture.json` (100% synthetic, zero network). */
export function createCommerceTwin(
  cfg: Pick<CommerceConfig, 'fixturePath' | 'now' | 'onOutboxEvent'> = {},
): CommercePort {
  const fixture = loadCommerceTwinFixture(cfg.fixturePath);
  const now = cfg.now ?? (() => new Date().toISOString());
  const products = new Map<string, CommerceProduct>(fixture.products.map((p) => [p.id, cloneProduct(p)]));
  const orders = new Map<string, CommerceOrder>(fixture.orders.map((o) => [o.id, cloneOrder(o)]));
  const orderKeys = new Map<string, IdemEntry<CommerceOrder>>(
    fixture.orders.map((o) => [
      o.idempotencyKey,
      {
        fingerprint: sha256(JSON.stringify({
          customerRef: o.customerRef,
          currency: o.currency,
          lines: o.lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
        })),
        value: cloneOrder(o),
      },
    ]),
  );
  const refundKeys = new Map<string, IdemEntry<CommerceRefund>>();
  let orderSeq = fixture.orders.length + 1;
  let refundSeq = 1;
  let stockSeq = 1;

  const getProductOrThrow = (productId: string): CommerceProduct => {
    const id = requireNonEmpty(productId, 'productId');
    const product = products.get(id);
    if (product === undefined) throw new CommerceAdapterError('NOT_FOUND', `product "${id}" not found.`);
    return product;
  };

  return {
    async listProducts(actor) {
      requireCap(actor, 'catalog.read');
      return [...products.values()].map(cloneProduct);
    },
    async getStock(actor, productId) {
      requireCap(actor, 'catalog.read');
      return stockLevelOf(getProductOrThrow(productId));
    },
    async adjustStock(actor, productId, delta, reason) {
      requireCap(actor, 'stock.adjust');
      const d = requireNonZeroInt(delta, 'delta');
      requireNonEmpty(reason, 'reason');
      const product = getProductOrThrow(productId);
      const nextOnHand = product.stockOnHand + d;
      if (!Number.isSafeInteger(nextOnHand) || nextOnHand < 0) {
        throw new CommerceAdapterError(
          'OUT_OF_STOCK',
          `cannot adjust stock for "${product.id}" by ${d}; available ${product.stockOnHand}.`,
        );
      }
      const updated: CommerceProduct = { ...product, stockOnHand: nextOnHand };
      products.set(product.id, updated);
      const stock = stockLevelOf(updated);
      if (d < 0 && stock.lowStock) {
        cfg.onOutboxEvent?.(stockLowEvent(stock, stockSeq++));
      }
      return stock;
    },
    async createOrder(actor, input) {
      requireCap(actor, 'orders.write');
      const v = validateOrderInput(input);
      const prior = orderKeys.get(v.idempotencyKey);
      if (prior !== undefined) {
        if (prior.fingerprint !== v.fingerprint) {
          throw new CommerceAdapterError('IDEMPOTENCY_CONFLICT', `key "${v.idempotencyKey}" already used for a different order.`);
        }
        return cloneOrder(prior.value);
      }

      // Phase 1: validate every line and aggregate stock demands before mutating anything (atomic oversell guard).
      const demand = new Map<string, number>();
      const builtLines: CommerceOrderLine[] = [];
      let totalMinor = 0n;
      for (const line of v.lines) {
        const product = getProductOrThrow(line.productId);
        if (!product.active) {
          throw new CommerceAdapterError('INVALID_STATE', `product "${product.id}" is inactive.`);
        }
        if (product.unitPrice.currency !== v.currency) {
          throw new CommerceAdapterError(
            'CURRENCY_MISMATCH',
            `product "${product.id}" is priced in ${product.unitPrice.currency}, not ${v.currency}.`,
          );
        }
        if (line.unitPrice !== undefined && line.unitPrice.amount !== product.unitPrice.amount) {
          throw new CommerceAdapterError(
            'INVALID_MONEY',
            `unit price mismatch for "${product.id}": expected ${product.unitPrice.amount}, got ${line.unitPrice.amount}.`,
          );
        }
        const qtyNeeded = (demand.get(product.id) ?? 0) + line.quantity;
        if (qtyNeeded > product.stockOnHand) {
          throw new CommerceAdapterError(
            'OUT_OF_STOCK',
            `insufficient stock for "${product.id}": requested ${qtyNeeded}, available ${product.stockOnHand}.`,
          );
        }
        demand.set(product.id, qtyNeeded);
        const lineMinor = BigInt(product.unitPrice.amount) * BigInt(line.quantity);
        totalMinor += lineMinor;
        builtLines.push({
          productId: product.id,
          quantity: line.quantity,
          unitPrice: cloneMoney(product.unitPrice),
          lineTotal: { amount: checkMinorBounds(lineMinor, 'lineTotal'), currency: v.currency },
        });
      }
      const totalAmount = checkMinorBounds(totalMinor, 'order.total');

      // Phase 2: commit stock deductions and order together.
      const lowStocks: CommerceStockLevel[] = [];
      for (const [productId, qty] of demand.entries()) {
        const current = getProductOrThrow(productId);
        const updated: CommerceProduct = { ...current, stockOnHand: current.stockOnHand - qty };
        products.set(productId, updated);
        const stock = stockLevelOf(updated);
        if (stock.lowStock) lowStocks.push(stock);
      }

      const order: CommerceOrder = {
        id: `ord-twin-${String(orderSeq++).padStart(4, '0')}`,
        customerRef: v.customerRef,
        currency: v.currency,
        lines: builtLines,
        total: { amount: totalAmount, currency: v.currency },
        refundedTotal: { amount: '0', currency: v.currency },
        status: 'pending',
        idempotencyKey: v.idempotencyKey,
        paymentRef: null,
        createdAt: now(),
        paidAt: null,
      };
      orders.set(order.id, cloneOrder(order));
      orderKeys.set(v.idempotencyKey, { fingerprint: v.fingerprint, value: cloneOrder(order) });
      for (const stock of lowStocks) {
        cfg.onOutboxEvent?.(stockLowEvent(stock, stockSeq++));
      }
      return cloneOrder(order);
    },
    async markOrderPaid(actor, orderId, paymentRef) {
      requireCap(actor, 'orders.write');
      const id = requireNonEmpty(orderId, 'orderId');
      const ref = requireNonEmpty(paymentRef, 'paymentRef');
      const order = orders.get(id);
      if (order === undefined) throw new CommerceAdapterError('NOT_FOUND', `order "${id}" not found.`);
      if (order.status === 'paid' && order.paymentRef === ref) {
        return cloneOrder(order);
      }
      if (order.status !== 'pending') {
        throw new CommerceAdapterError('INVALID_STATE', `order "${id}" cannot transition from "${order.status}" to "paid".`);
      }
      const paid: CommerceOrder = { ...order, status: 'paid', paymentRef: ref, paidAt: now() };
      orders.set(id, cloneOrder(paid));
      cfg.onOutboxEvent?.(orderPaidEvent(paid, ref));
      return cloneOrder(paid);
    },
    async refundOrder(actor, input) {
      requireCap(actor, 'orders.refund');
      const v = validateRefundInput(input);
      const prior = refundKeys.get(v.idempotencyKey);
      if (prior !== undefined) {
        if (prior.fingerprint !== v.fingerprint) {
          throw new CommerceAdapterError('IDEMPOTENCY_CONFLICT', `key "${v.idempotencyKey}" already used for a different refund.`);
        }
        return cloneRefund(prior.value);
      }
      const order = orders.get(v.orderId);
      if (order === undefined) throw new CommerceAdapterError('NOT_FOUND', `order "${v.orderId}" not found.`);
      if (order.status !== 'paid' && order.status !== 'partially_refunded') {
        throw new CommerceAdapterError('INVALID_STATE', `order "${v.orderId}" in state "${order.status}" cannot be refunded.`);
      }
      if (v.amount.currency !== order.currency) {
        throw new CommerceAdapterError(
          'CURRENCY_MISMATCH',
          `refund currency "${v.amount.currency}" does not match order currency "${order.currency}".`,
        );
      }
      const nextRefunded = BigInt(order.refundedTotal.amount) + BigInt(v.amount.amount);
      const total = BigInt(order.total.amount);
      if (nextRefunded > total) {
        throw new CommerceAdapterError(
          'REFUND_EXCEEDS_TOTAL',
          `refund of ${v.amount.amount} exceeds remaining balance ${total - BigInt(order.refundedTotal.amount)}.`,
        );
      }
      const updatedOrder: CommerceOrder = {
        ...order,
        refundedTotal: { amount: checkMinorBounds(nextRefunded, 'refundedTotal'), currency: order.currency },
        status: nextRefunded === total ? 'refunded' : 'partially_refunded',
      };
      orders.set(order.id, cloneOrder(updatedOrder));
      const refund: CommerceRefund = {
        id: `ref-twin-${String(refundSeq++).padStart(4, '0')}`,
        orderId: order.id,
        amount: cloneMoney(v.amount),
        reason: v.reason,
        idempotencyKey: v.idempotencyKey,
        createdAt: now(),
      };
      refundKeys.set(v.idempotencyKey, { fingerprint: v.fingerprint, value: cloneRefund(refund) });
      return cloneRefund(refund);
    },
  };
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

function validateTimeoutMs(value: number | undefined): number {
  const ms = value ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_TIMEOUT_MS) {
    throw new CommerceAdapterError('MISCONFIGURED', `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}.`);
  }
  return ms;
}

function validateBaseUrl(rawUrl: string | undefined): string {
  const base = rawUrl?.replace(/\/+$/, '');
  if (base === undefined || base === '') {
    throw new CommerceAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl pointing to the Medusa service.');
  }
  if (!/^https?:\/\/[^/\s]+/i.test(base)) {
    throw new CommerceAdapterError('MISCONFIGURED', 'liveBaseUrl must be an http:// or https:// URL.');
  }
  return base;
}

async function failFromResponse(res: Response, what: string): Promise<never> {
  let text = '';
  try { text = await res.text(); } catch (err) { text = err instanceof Error ? err.message : ''; }
  let parsed: unknown = null;
  try { parsed = parseJson(text); } catch { parsed = null; }
  const codeField = isRecord(parsed) && typeof parsed['code'] === 'string' ? parsed['code'] : '';
  const detail = isRecord(parsed) && typeof parsed['message'] === 'string'
    ? parsed['message']
    : isRecord(parsed) && typeof parsed['error'] === 'string' ? parsed['error'] : '';
  const msg = `${what} (HTTP ${res.status}${detail === '' ? '' : `: ${detail}`})`;
  if (res.status === 401 || res.status === 403) throw new CommerceAdapterError('DENIED', msg);
  if (res.status === 404) throw new CommerceAdapterError('NOT_FOUND', msg);
  if (res.status === 408 || res.status === 504) throw new CommerceAdapterError('TIMEOUT', msg);
  if (res.status === 409) {
    if (codeField === 'OUT_OF_STOCK') throw new CommerceAdapterError('OUT_OF_STOCK', msg);
    if (codeField === 'INVALID_STATE') throw new CommerceAdapterError('INVALID_STATE', msg);
    throw new CommerceAdapterError('IDEMPOTENCY_CONFLICT', msg);
  }
  if (res.status === 400 || res.status === 422) {
    if (codeField === 'INVALID_MONEY') throw new CommerceAdapterError('INVALID_MONEY', msg);
    if (codeField === 'CURRENCY_MISMATCH') throw new CommerceAdapterError('CURRENCY_MISMATCH', msg);
    if (codeField === 'OUT_OF_STOCK') throw new CommerceAdapterError('OUT_OF_STOCK', msg);
    if (codeField === 'REFUND_EXCEEDS_TOTAL') throw new CommerceAdapterError('REFUND_EXCEEDS_TOTAL', msg);
    throw new CommerceAdapterError('BAD_INPUT', msg);
  }
  throw new CommerceAdapterError('UPSTREAM', msg);
}

/** Unified adapter factory: flips seamlessly from twin -> live HTTP against a Medusa-shaped API. */
export function createCommerceAdapter(cfg: CommerceConfig): CommercePort {
  if (cfg.mode === 'twin') return createCommerceTwin(cfg);
  const base = validateBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = validateTimeoutMs(cfg.timeoutMs);
  const token = cfg.apiTokenEnv === undefined ? '' : (process.env[cfg.apiTokenEnv] ?? '');
  const orderKeys = new Map<string, IdemEntry<CommerceOrder>>();
  const refundKeys = new Map<string, IdemEntry<CommerceRefund>>();
  const announcedPaid = new Set<string>();
  let stockSeq = 1;

  const headers = (idempotencyKey?: string): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
    ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
  });

  const requestJson = async (url: string, init: RequestInit, what: string): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (isTimeoutError(err)) {
        throw new CommerceAdapterError('TIMEOUT', `${what}: timed out after ${timeoutMs}ms.`);
      }
      throw new CommerceAdapterError('UPSTREAM', `${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) return failFromResponse(res, what);
    try {
      return parseJson(await res.text());
    } catch (err) {
      throw new CommerceAdapterError('UPSTREAM', `${what}: invalid JSON response (${err instanceof Error ? err.message : String(err)})`);
    }
  };

  return {
    async listProducts(actor) {
      requireCap(actor, 'catalog.read');
      const data = await requestJson(`${base}/admin/products`, { headers: headers() }, 'listing products failed');
      const list = isRecord(data) ? data['products'] : undefined;
      if (!Array.isArray(list)) throw new CommerceAdapterError('UPSTREAM', 'listing products failed: missing products array.');
      return list.map((p, idx) => decodeProduct(p, `products[${idx}]`));
    },
    async getStock(actor, productId) {
      requireCap(actor, 'catalog.read');
      const id = requireNonEmpty(productId, 'productId');
      const data = await requestJson(
        `${base}/admin/inventory-items/${encodeURIComponent(id)}`,
        { headers: headers() },
        'fetching stock failed',
      );
      return decodeStockLevel(data, 'stock');
    },
    async adjustStock(actor, productId, delta, reason) {
      requireCap(actor, 'stock.adjust');
      const id = requireNonEmpty(productId, 'productId');
      const d = requireNonZeroInt(delta, 'delta');
      const why = requireNonEmpty(reason, 'reason');
      const data = await requestJson(
        `${base}/admin/inventory-items/${encodeURIComponent(id)}/location-levels`,
        { method: 'POST', headers: headers(), body: JSON.stringify({ delta: d, reason: why }) },
        'adjusting stock failed',
      );
      const stock = decodeStockLevel(data, 'stock');
      if (d < 0 && stock.lowStock) {
        cfg.onOutboxEvent?.(stockLowEvent(stock, stockSeq++));
      }
      return stock;
    },
    async createOrder(actor, input) {
      requireCap(actor, 'orders.write');
      const v = validateOrderInput(input);
      const prior = orderKeys.get(v.idempotencyKey);
      if (prior !== undefined) {
        if (prior.fingerprint !== v.fingerprint) {
          throw new CommerceAdapterError('IDEMPOTENCY_CONFLICT', `key "${v.idempotencyKey}" already used for a different order.`);
        }
        return cloneOrder(prior.value);
      }
      const data = await requestJson(
        `${base}/admin/orders`,
        {
          method: 'POST',
          headers: headers(v.idempotencyKey),
          body: JSON.stringify({ customerRef: v.customerRef, currency: v.currency, lines: v.lines }),
        },
        'creating order failed',
      );
      const order = decodeOrder(isRecord(data) && 'order' in data ? data['order'] : data, 'order');
      orderKeys.set(v.idempotencyKey, { fingerprint: v.fingerprint, value: cloneOrder(order) });
      const lowLevels = isRecord(data) && Array.isArray(data['lowStockLevels']) ? data['lowStockLevels'] : [];
      for (const [idx, rawLevel] of lowLevels.entries()) {
        const level = decodeStockLevel(rawLevel, `lowStockLevels[${idx}]`);
        if (level.lowStock) cfg.onOutboxEvent?.(stockLowEvent(level, stockSeq++));
      }
      return cloneOrder(order);
    },
    async markOrderPaid(actor, orderId, paymentRef) {
      requireCap(actor, 'orders.write');
      const id = requireNonEmpty(orderId, 'orderId');
      const ref = requireNonEmpty(paymentRef, 'paymentRef');
      const data = await requestJson(
        `${base}/admin/orders/${encodeURIComponent(id)}/complete`,
        { method: 'POST', headers: headers(), body: JSON.stringify({ paymentRef: ref }) },
        'marking order paid failed',
      );
      const order = decodeOrder(isRecord(data) && 'order' in data ? data['order'] : data, 'order');
      const eventKey = `order-paid:${order.id}:${ref}`;
      if (order.status === 'paid' && !announcedPaid.has(eventKey)) {
        announcedPaid.add(eventKey);
        cfg.onOutboxEvent?.(orderPaidEvent(order, ref));
      }
      return cloneOrder(order);
    },
    async refundOrder(actor, input) {
      requireCap(actor, 'orders.refund');
      const v = validateRefundInput(input);
      const prior = refundKeys.get(v.idempotencyKey);
      if (prior !== undefined) {
        if (prior.fingerprint !== v.fingerprint) {
          throw new CommerceAdapterError('IDEMPOTENCY_CONFLICT', `key "${v.idempotencyKey}" already used for a different refund.`);
        }
        return cloneRefund(prior.value);
      }
      const data = await requestJson(
        `${base}/admin/orders/${encodeURIComponent(v.orderId)}/refunds`,
        {
          method: 'POST',
          headers: headers(v.idempotencyKey),
          body: JSON.stringify({ amount: v.amount, reason: v.reason }),
        },
        'refunding order failed',
      );
      const refund = decodeRefund(isRecord(data) && 'refund' in data ? data['refund'] : data, 'refund');
      refundKeys.set(v.idempotencyKey, { fingerprint: v.fingerprint, value: cloneRefund(refund) });
      return cloneRefund(refund);
    },
  };
}
