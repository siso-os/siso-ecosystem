// Real-artifact unit tests for the Commerce & Inventory OSS Adapter (twin fixture + mocked Medusa live wire).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CommerceAdapterError, DEFAULT_COMMERCE_FIXTURE_PATH, createCommerceAdapter, loadCommerceTwinFixture, parseMinorMoney,
  type CommerceOutboxEvent, type MinorMoney,
} from './index.ts';

const CATALOG_READ = { seatId: 'seat-cat-r', capabilities: ['catalog.read'] };
const STOCK_OPS = { seatId: 'seat-stock', capabilities: ['catalog.read', 'stock.adjust'] };
const ORDER_CLERK = { seatId: 'seat-order', capabilities: ['catalog.read', 'orders.write'] };
const REFUND_AGENT = { seatId: 'seat-refund', capabilities: ['orders.refund'] };
const FULL = {
  seatId: 'seat-full',
  capabilities: ['catalog.read', 'catalog.write', 'orders.read', 'orders.write', 'orders.refund', 'stock.adjust'],
};

const code = (expected: string) => (err: unknown): boolean =>
  err instanceof CommerceAdapterError && err.code === expected;

function makeClock(start = '2026-12-25T10:00:00Z'): () => string {
  let step = 0;
  const base = Date.parse(start);
  return () => new Date(base + step++ * 1_000).toISOString();
}

test('twin fixture loads cleanly as synthetic-only integer-minor-unit catalog and rejects invalid fixtures', (t) => {
  const fixture = loadCommerceTwinFixture(DEFAULT_COMMERCE_FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'commerce');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.products.length, 3);
  assert.equal(fixture.orders.length, 1);

  const dir = mkdtempSync(join(tmpdir(), 'siso-commerce-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const badFloat = join(dir, 'bad-float.json');
  writeFileSync(badFloat, JSON.stringify({
    ...fixture,
    products: [{ ...fixture.products[0], unitPrice: { amount: '24.99', currency: 'USD' } }],
  }));
  assert.throws(() => loadCommerceTwinFixture(badFloat), code('INVALID_MONEY'));

  const badNonSynthetic = join(dir, 'bad-nonsynth.json');
  writeFileSync(badNonSynthetic, JSON.stringify({ ...fixture, syntheticOnly: false }));
  assert.throws(() => loadCommerceTwinFixture(badNonSynthetic), code('BAD_INPUT'));
});

test('strict minor-unit money parser rejects floats, JS numbers, negatives, and malformed ISO 4217 codes', () => {
  assert.deepEqual(parseMinorMoney({ amount: '0', currency: 'USD' }), { amount: '0', currency: 'USD' });
  assert.deepEqual(parseMinorMoney({ amount: '2400', currency: 'EUR' }), { amount: '2400', currency: 'EUR' });

  const badValues: readonly unknown[] = [
    null,
    '2400',
    { amount: 2400, currency: 'USD' },
    { amount: 24.5, currency: 'USD' },
    { amount: '24.50', currency: 'USD' },
    { amount: '24.00', currency: 'USD' },
    { amount: '-100', currency: 'USD' },
    { amount: '+100', currency: 'USD' },
    { amount: '0100', currency: 'USD' },
    { amount: ' 100', currency: 'USD' },
    { amount: '1e3', currency: 'USD' },
    { amount: '100', currency: 'usd' },
    { amount: '100', currency: 'US' },
    { amount: '100', currency: '$' },
    { amount: '99999999999999999', currency: 'USD' },
  ];
  for (const val of badValues) {
    assert.throws(() => parseMinorMoney(val), code('INVALID_MONEY'), `expected INVALID_MONEY for ${JSON.stringify(val)}`);
  }
});

test('twin mode enforces capability denials across all port methods', async () => {
  const twin = createCommerceAdapter({ mode: 'twin', now: makeClock() });
  const noCap = { seatId: 'seat-none', capabilities: [] };

  await assert.rejects(() => twin.listProducts(noCap), code('DENIED'));
  await assert.rejects(() => twin.getStock(noCap, 'prod-synthetic-01'), code('DENIED'));
  await assert.rejects(() => twin.adjustStock(CATALOG_READ, 'prod-synthetic-01', 1, 'restock'), code('DENIED'));
  await assert.rejects(() => twin.createOrder(STOCK_OPS, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 1 }],
    idempotencyKey: 'ord-denied-1',
  }), code('DENIED'));
  await assert.rejects(() => twin.markOrderPaid(CATALOG_READ, 'ord-synthetic-1001', 'pay-1'), code('DENIED'));
  await assert.rejects(() => twin.refundOrder(ORDER_CLERK, {
    orderId: 'ord-synthetic-1001',
    amount: { amount: '100', currency: 'USD' },
    reason: 'damaged',
    idempotencyKey: 'ref-denied-1',
  }), code('DENIED'));
});

test('twin mode enforces integer prices, positive quantities, currency match, and atomic oversell rejection', async () => {
  const events: CommerceOutboxEvent[] = [];
  const twin = createCommerceAdapter({ mode: 'twin', now: makeClock(), onOutboxEvent: (ev) => events.push(ev) });

  // Float quantity, zero quantity, and negative quantity rejected
  for (const badQty of [1.5, 0, -2, Number.NaN]) {
    await assert.rejects(() => twin.createOrder(FULL, {
      customerRef: 'cust-1',
      currency: 'USD',
      lines: [{ productId: 'prod-synthetic-01', quantity: badQty }],
      idempotencyKey: `ord-bad-qty-${String(badQty)}`,
    }), code('BAD_INPUT'));
  }

  // Float unitPrice rejected (cast simulates untrusted runtime JSON)
  const floatMoney = { amount: '24.00', currency: 'USD' } as MinorMoney;
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 1, unitPrice: floatMoney }],
    idempotencyKey: 'ord-float-price-1',
  }), code('INVALID_MONEY'));

  // Currency mismatch between order and catalog product (EUR product inside USD order)
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-03', quantity: 1 }],
    idempotencyKey: 'ord-curr-mismatch-1',
  }), code('CURRENCY_MISMATCH'));

  // Tampered unitPrice amount rejected
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 1, unitPrice: { amount: '100', currency: 'USD' } }],
    idempotencyKey: 'ord-price-tamper-1',
  }), code('INVALID_MONEY'));

  // Split-line oversell on prod-synthetic-02 (stock is 3): requesting 2 + 2 must fail atomically with zero deduction
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [
      { productId: 'prod-synthetic-01', quantity: 1 },
      { productId: 'prod-synthetic-02', quantity: 2 },
      { productId: 'prod-synthetic-02', quantity: 2 },
    ],
    idempotencyKey: 'ord-oversell-split-1',
  }), code('OUT_OF_STOCK'));

  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-01')).onHand, 12, 'rollback left prod-01 untouched');
  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-02')).onHand, 3, 'rollback left prod-02 untouched');
  assert.equal(events.length, 0);
});

test('twin mode: idempotent order creation, stock low & order paid outbox events, and idempotent partial/full refunds', async () => {
  const events: CommerceOutboxEvent[] = [];
  const twin = createCommerceAdapter({ mode: 'twin', now: makeClock(), onOutboxEvent: (ev) => events.push(ev) });

  const orderInput = {
    customerRef: 'cust-synth-42',
    currency: 'USD',
    lines: [
      { productId: 'prod-synthetic-01', quantity: 2 },
      { productId: 'prod-synthetic-02', quantity: 1 },
    ],
    idempotencyKey: 'idem-order-42',
  };
  const o1 = await twin.createOrder(ORDER_CLERK, orderInput);
  const o2 = await twin.createOrder(ORDER_CLERK, orderInput);
  assert.equal(o1.id, o2.id, 'same key returns original order without double-deducting stock');
  assert.deepEqual(o1.total, { amount: '6350', currency: 'USD' });
  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-01')).onHand, 10);
  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-02')).onHand, 2);

  // Reusing same key with different payload is rejected
  await assert.rejects(() => twin.createOrder(ORDER_CLERK, {
    ...orderInput,
    lines: [{ productId: 'prod-synthetic-01', quantity: 3 }],
  }), code('IDEMPOTENCY_CONFLICT'));

  // Low-stock event fired once for prod-synthetic-02 (threshold 3, now 2)
  const lowEvents = events.filter((e) => e.topic === 'commerce.stock.low');
  assert.equal(lowEvents.length, 1);
  assert.equal(lowEvents[0]?.payload['productId'], 'prod-synthetic-02');
  assert.equal(lowEvents[0]?.payload['onHand'], 2);

  // Stock adjustment below zero rejected; adjustment crossing threshold emits commerce.stock.low
  await assert.rejects(() => twin.adjustStock(STOCK_OPS, 'prod-synthetic-02', -5, 'shrinkage'), code('OUT_OF_STOCK'));
  await assert.rejects(() => twin.adjustStock(STOCK_OPS, 'prod-synthetic-01', 1.5, 'bad-float'), code('BAD_INPUT'));
  const adjusted = await twin.adjustStock(STOCK_OPS, 'prod-synthetic-01', -6, 'cycle-count');
  assert.equal(adjusted.onHand, 4);
  assert.equal(adjusted.lowStock, true);
  assert.equal(events.filter((e) => e.topic === 'commerce.stock.low').length, 2);

  // Cannot refund pending order
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id,
    amount: { amount: '100', currency: 'USD' },
    reason: 'too early',
    idempotencyKey: 'ref-early-1',
  }), code('INVALID_STATE'));

  // Mark paid idempotently emits commerce.order.paid once
  const paid1 = await twin.markOrderPaid(ORDER_CLERK, o1.id, 'pay-synth-99');
  const paid2 = await twin.markOrderPaid(ORDER_CLERK, o1.id, 'pay-synth-99');
  assert.equal(paid1.status, 'paid');
  assert.equal(paid2.paidAt, paid1.paidAt);
  const paidEvents = events.filter((e) => e.topic === 'commerce.order.paid');
  assert.equal(paidEvents.length, 1);
  assert.equal(paidEvents[0]?.payload['amount'], '6350');
  assert.equal(paidEvents[0]?.payload['currency'], 'USD');

  // Refund currency mismatch & over-refund rejected
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id,
    amount: { amount: '100', currency: 'EUR' },
    reason: 'wrong currency',
    idempotencyKey: 'ref-eur-1',
  }), code('CURRENCY_MISMATCH'));
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id,
    amount: { amount: '6351', currency: 'USD' },
    reason: 'too much',
    idempotencyKey: 'ref-over-1',
  }), code('REFUND_EXCEEDS_TOTAL'));

  // Partial refund is idempotent; conflict key refused; remaining refund seals state
  const ref1 = await twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id,
    amount: { amount: '2000', currency: 'USD' },
    reason: 'damaged mug',
    idempotencyKey: 'idem-ref-1',
  });
  const ref1Dup = await twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id,
    amount: { amount: '2000', currency: 'USD' },
    reason: 'damaged mug',
    idempotencyKey: 'idem-ref-1',
  });
  assert.equal(ref1.id, ref1Dup.id);
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id,
    amount: { amount: '2500', currency: 'USD' },
    reason: 'damaged mug',
    idempotencyKey: 'idem-ref-1',
  }), code('IDEMPOTENCY_CONFLICT'));

  const ref2 = await twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id,
    amount: { amount: '4350', currency: 'USD' },
    reason: 'returned tote',
    idempotencyKey: 'idem-ref-2',
  });
  assert.equal(ref2.amount.amount, '4350');
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id,
    amount: { amount: '1', currency: 'USD' },
    reason: 'already refunded',
    idempotencyKey: 'idem-ref-3',
  }), code('INVALID_STATE'));
});

test('live mode: Medusa-shaped HTTP requests, outbox events, idempotency dedupe, timeout and error handling via mocked fetch', async (t) => {
  assert.throws(() => createCommerceAdapter({ mode: 'live' }), code('MISCONFIGURED'));
  assert.throws(() => createCommerceAdapter({ mode: 'live', liveBaseUrl: 'ftp://invalid.local' }), code('MISCONFIGURED'));
  assert.throws(() => createCommerceAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:9000', timeoutMs: 0 }), code('MISCONFIGURED'));

  const seen: { url: string; method: string; key: string | null; signalPresent: boolean }[] = [];
  const sampleOrder = {
    id: 'ord-live-1',
    customerRef: 'cust-live-1',
    currency: 'USD',
    lines: [{
      productId: 'prod-1',
      quantity: 2,
      unitPrice: { amount: '1500', currency: 'USD' },
      lineTotal: { amount: '3000', currency: 'USD' },
    }],
    total: { amount: '3000', currency: 'USD' },
    refundedTotal: { amount: '0', currency: 'USD' },
    status: 'pending',
    idempotencyKey: 'live-ord-key-1',
    paymentRef: null,
    createdAt: '2026-12-25T10:00:00Z',
    paidAt: null,
  };

  let mode: 'ok' | 'timeout' | 'conflict' | 'float-response' | 'server-error' = 'ok';
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    seen.push({ url, method, key: headers.get('idempotency-key'), signalPresent: init?.signal instanceof AbortSignal });

    if (mode === 'timeout') {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    }
    if (mode === 'conflict') {
      return new Response(JSON.stringify({ code: 'OUT_OF_STOCK', message: 'sold out' }), { status: 409 });
    }
    if (mode === 'server-error') {
      return new Response(JSON.stringify({ message: 'upstream unavailable' }), { status: 502 });
    }
    if (mode === 'float-response') {
      return new Response(JSON.stringify({
        products: [{
          id: 'prod-1', sku: 'SKU-1', title: 'Bad Float', description: '',
          unitPrice: { amount: '15.00', currency: 'USD' }, stockOnHand: 5, lowStockThreshold: 2, active: true,
        }],
      }), { status: 200 });
    }
    if (url.endsWith('/admin/products')) {
      return new Response(JSON.stringify({
        products: [{
          id: 'prod-1', sku: 'SKU-1', title: 'Live Item', description: '',
          unitPrice: { amount: '1500', currency: 'USD' }, stockOnHand: 5, lowStockThreshold: 2, active: true,
        }],
      }), { status: 200 });
    }
    if (url.endsWith('/admin/orders') && method === 'POST') {
      return new Response(JSON.stringify({
        order: sampleOrder,
        lowStockLevels: [{ productId: 'prod-1', sku: 'SKU-1', onHand: 1, lowStockThreshold: 2, lowStock: true }],
      }), { status: 201 });
    }
    if (url.endsWith('/admin/orders/ord-live-1/complete')) {
      return new Response(JSON.stringify({
        order: { ...sampleOrder, status: 'paid', paymentRef: 'pay-live-1', paidAt: '2026-12-25T10:01:00Z' },
      }), { status: 200 });
    }
    if (url.endsWith('/admin/orders/ord-live-1/refunds')) {
      return new Response(JSON.stringify({
        refund: {
          id: 'ref-live-1', orderId: 'ord-live-1', amount: { amount: '1000', currency: 'USD' },
          reason: 'partial return', idempotencyKey: 'live-ref-key-1', createdAt: '2026-12-25T10:02:00Z',
        },
      }), { status: 201 });
    }
    return new Response('{}', { status: 404 });
  });

  const events: CommerceOutboxEvent[] = [];
  const live = createCommerceAdapter({
    mode: 'live',
    liveBaseUrl: 'http://127.0.0.1:9000/',
    timeoutMs: 250,
    onOutboxEvent: (ev) => events.push(ev),
  });

  const prods = await live.listProducts(FULL);
  assert.equal(prods.length, 1);
  assert.equal(prods[0]?.unitPrice.amount, '1500');

  const ordInput = {
    customerRef: 'cust-live-1',
    currency: 'USD',
    lines: [{ productId: 'prod-1', quantity: 2 }],
    idempotencyKey: 'live-ord-key-1',
  };
  const o1 = await live.createOrder(FULL, ordInput);
  const o2 = await live.createOrder(FULL, ordInput);
  assert.equal(o1.id, o2.id);
  assert.equal(seen.filter((s) => s.url.endsWith('/admin/orders')).length, 1, 'idempotent retry skips duplicate POST');
  assert.equal(seen.find((s) => s.url.endsWith('/admin/orders'))?.key, 'live-ord-key-1');
  assert.ok(seen.every((s) => s.signalPresent), 'every live request attaches AbortSignal.timeout');

  await live.markOrderPaid(FULL, 'ord-live-1', 'pay-live-1');
  await live.markOrderPaid(FULL, 'ord-live-1', 'pay-live-1');
  assert.equal(events.filter((e) => e.topic === 'commerce.order.paid').length, 1);
  assert.equal(events.filter((e) => e.topic === 'commerce.stock.low').length, 1);

  const ref = await live.refundOrder(FULL, {
    orderId: 'ord-live-1',
    amount: { amount: '1000', currency: 'USD' },
    reason: 'partial return',
    idempotencyKey: 'live-ref-key-1',
  });
  assert.equal(ref.id, 'ref-live-1');

  mode = 'float-response';
  await assert.rejects(() => live.listProducts(FULL), code('INVALID_MONEY'));

  mode = 'timeout';
  await assert.rejects(() => live.listProducts(FULL), code('TIMEOUT'));

  mode = 'conflict';
  await assert.rejects(() => live.createOrder(FULL, {
    customerRef: 'cust-live-2',
    currency: 'USD',
    lines: [{ productId: 'prod-1', quantity: 9 }],
    idempotencyKey: 'live-ord-key-2',
  }), code('OUT_OF_STOCK'));

  mode = 'server-error';
  await assert.rejects(() => live.getStock(FULL, 'prod-1'), code('UPSTREAM'));
});
