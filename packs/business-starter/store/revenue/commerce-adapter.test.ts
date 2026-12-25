// Real-artifact unit tests for the Commerce & Inventory OSS Adapter (twin fixture + mocked Medusa live wire).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CommerceAdapterError, DEFAULT_COMMERCE_FIXTURE_PATH, createCommerceAdapter, loadCommerceTwinFixture,
  parseCommerceMinorMoney as parseMinorMoney,
  type CommerceMinorMoney as MinorMoney, type CommerceOutboxEvent,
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
  err instanceof CommerceAdapterError && err.name === 'CommerceAdapterError' && err.code === expected;

const errWith = (expected: string, needle: string) => (err: unknown): boolean =>
  err instanceof CommerceAdapterError
  && err.name === 'CommerceAdapterError'
  && err.code === expected
  && err.message.includes(needle);

function makeClock(start = '2026-12-25T10:00:00Z'): () => string {
  let step = 0;
  const base = Date.parse(start);
  return () => new Date(base + step++ * 1_000).toISOString();
}

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-commerce-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFixture(dir: string, name: string, data: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
  return path;
}

const sampleLiveOrder = {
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
  idempotencyKey: 'ord-k1',
  paymentRef: null,
  createdAt: '2026-12-25T10:00:00Z',
  paidAt: null,
};

const sampleLiveRefund = {
  id: 'ref-live-1',
  orderId: 'ord-live-1',
  amount: { amount: '1000', currency: 'USD' },
  reason: 'partial return',
  idempotencyKey: 'ref-k1',
  createdAt: '2026-12-25T10:02:00Z',
};

test('twin fixture loads cleanly as synthetic-only integer-minor-unit catalog and rejects invalid fixtures', (t) => {
  const fixture = loadCommerceTwinFixture(DEFAULT_COMMERCE_FIXTURE_PATH);
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'commerce');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.products.length, 3);
  assert.equal(fixture.orders.length, 1);

  const dir = makeTempDir(t);
  const p0 = fixture.products[0];
  const o0 = fixture.orders[0];
  assert.ok(p0 !== undefined && o0 !== undefined);

  assert.throws(
    () => loadCommerceTwinFixture(join(dir, 'missing.json')),
    errWith('BAD_INPUT', 'failed reading fixture'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'arr.json', [])),
    errWith('BAD_INPUT', 'JSON object'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-schema.json', { ...fixture, schema: 'wrong' })),
    errWith('BAD_INPUT', 'siso.twin-fixture/1'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-nonsynth.json', { ...fixture, syntheticOnly: false })),
    errWith('BAD_INPUT', 'syntheticOnly'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-ver.json', { ...fixture, version: '' })),
    errWith('BAD_INPUT', 'fixture.version'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-up.json', { ...fixture, upstream: '' })),
    errWith('BAD_INPUT', 'fixture.upstream'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-cur.json', { ...fixture, defaultCurrency: 'usd' })),
    errWith('INVALID_MONEY', 'fixture.defaultCurrency'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'no-prods.json', { ...fixture, products: null })),
    errWith('BAD_INPUT', 'products and orders arrays'),
  );

  // Product decoder validation & defaults
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-float.json', {
      ...fixture, products: [{ ...p0, unitPrice: { amount: '24.99', currency: 'USD' } }],
    })),
    errWith('INVALID_MONEY', 'fixture.products[0].unitPrice.amount'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-pid.json', { ...fixture, products: [{ ...p0, id: '' }] })),
    errWith('BAD_INPUT', 'fixture.products[0].id'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-sku.json', { ...fixture, products: [{ ...p0, sku: '  ' }] })),
    errWith('BAD_INPUT', 'fixture.products[0].sku'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-title.json', { ...fixture, products: [{ ...p0, title: '' }] })),
    errWith('BAD_INPUT', 'fixture.products[0].title'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-stock.json', { ...fixture, products: [{ ...p0, stockOnHand: -1 }] })),
    errWith('BAD_INPUT', 'fixture.products[0].stockOnHand'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'bad-thresh.json', { ...fixture, products: [{ ...p0, lowStockThreshold: -1 }] })),
    errWith('BAD_INPUT', 'fixture.products[0].lowStockThreshold'),
  );
  const defaults = loadCommerceTwinFixture(writeFixture(dir, 'defaults.json', {
    ...fixture, products: [{ ...p0, description: 42, active: 'yes' }],
  }));
  assert.equal(defaults.products[0]?.description, '');
  assert.equal(defaults.products[0]?.active, true);

  // Order & line decoder validation
  const l0 = o0.lines[0];
  assert.ok(l0 !== undefined);
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-id.json', { ...fixture, orders: [{ ...o0, id: '' }] })),
    errWith('BAD_INPUT', 'fixture.orders[0].id'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-cust.json', { ...fixture, orders: [{ ...o0, customerRef: '' }] })),
    errWith('BAD_INPUT', 'fixture.orders[0].customerRef'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-nolines.json', { ...fixture, orders: [{ ...o0, lines: [] }] })),
    errWith('BAD_INPUT', 'fixture.orders[0].lines'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'line-qty.json', {
      ...fixture, orders: [{ ...o0, lines: [{ ...l0, quantity: 0 }] }],
    })),
    errWith('BAD_INPUT', 'fixture.orders[0].lines[0].quantity'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'line-up.json', {
      ...fixture, orders: [{ ...o0, lines: [{ ...l0, unitPrice: { amount: 'bad', currency: 'USD' } }] }],
    })),
    errWith('INVALID_MONEY', 'fixture.orders[0].lines[0].unitPrice'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'line-lt.json', {
      ...fixture, orders: [{ ...o0, lines: [{ ...l0, lineTotal: { amount: 'bad', currency: 'USD' } }] }],
    })),
    errWith('INVALID_MONEY', 'fixture.orders[0].lines[0].lineTotal'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'line-cur.json', {
      ...fixture, orders: [{ ...o0, lines: [{ ...l0, lineTotal: { amount: '2400', currency: 'EUR' } }] }],
    })),
    errWith('CURRENCY_MISMATCH', 'fixture.orders[0].lines[0]'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'line-math.json', {
      ...fixture, orders: [{ ...o0, lines: [{ ...l0, lineTotal: { amount: '2399', currency: 'USD' } }] }],
    })),
    errWith('INVALID_MONEY', 'fixture.orders[0].lines[0].lineTotal'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-tot.json', {
      ...fixture, orders: [{ ...o0, total: { amount: 'bad', currency: 'USD' } }],
    })),
    errWith('INVALID_MONEY', 'fixture.orders[0].total'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-rtot.json', {
      ...fixture, orders: [{ ...o0, refundedTotal: { amount: 'bad', currency: 'USD' } }],
    })),
    errWith('INVALID_MONEY', 'fixture.orders[0].refundedTotal'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-cur.json', {
      ...fixture, orders: [{ ...o0, total: { amount: '2400', currency: 'EUR' } }],
    })),
    errWith('CURRENCY_MISMATCH', 'fixture.orders[0]'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-sum.json', {
      ...fixture, orders: [{ ...o0, total: { amount: '2401', currency: 'USD' } }],
    })),
    errWith('INVALID_MONEY', 'fixture.orders[0].total'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-over.json', {
      ...fixture, orders: [{ ...o0, refundedTotal: { amount: '2401', currency: 'USD' } }],
    })),
    errWith('REFUND_EXCEEDS_TOTAL', 'fixture.orders[0].refundedTotal'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-st.json', { ...fixture, orders: [{ ...o0, status: 'void' }] })),
    errWith('INVALID_STATE', 'fixture.orders[0].status'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-pref.json', { ...fixture, orders: [{ ...o0, paymentRef: ' ' }] })),
    errWith('BAD_INPUT', 'fixture.orders[0].paymentRef'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-cat.json', { ...fixture, orders: [{ ...o0, createdAt: '' }] })),
    errWith('BAD_INPUT', 'fixture.orders[0].createdAt'),
  );
  assert.throws(
    () => loadCommerceTwinFixture(writeFixture(dir, 'ord-pat.json', { ...fixture, orders: [{ ...o0, paidAt: '' }] })),
    errWith('BAD_INPUT', 'fixture.orders[0].paidAt'),
  );
  const fullRef = loadCommerceTwinFixture(writeFixture(dir, 'ord-fullref.json', {
    ...fixture,
    orders: [{
      ...o0,
      status: 'refunded',
      refundedTotal: { amount: '2400', currency: 'USD' },
      paymentRef: 'pay-seed-1',
      paidAt: '2026-12-10T09:00:00Z',
    }],
  }));
  assert.equal(fullRef.orders[0]?.status, 'refunded');
  assert.equal(fullRef.orders[0]?.paymentRef, 'pay-seed-1');
  assert.equal(fullRef.orders[0]?.paidAt, '2026-12-10T09:00:00Z');
});

test('strict minor-unit money parser rejects floats, JS numbers, negatives, and malformed ISO 4217 codes', () => {
  assert.deepEqual(parseMinorMoney({ amount: '0', currency: 'USD' }), { amount: '0', currency: 'USD' });
  assert.deepEqual(parseMinorMoney({ amount: '2400', currency: 'EUR' }), { amount: '2400', currency: 'EUR' });

  const badAmount: readonly unknown[] = [
    { amount: 2400, currency: 'USD' },
    { amount: JSON.parse('24.5') as unknown, currency: 'USD' },
    { amount: '24.50', currency: 'USD' },
    { amount: '24.00', currency: 'USD' },
    { amount: '-100', currency: 'USD' },
    { amount: '+100', currency: 'USD' },
    { amount: '0100', currency: 'USD' },
    { amount: ' 100', currency: 'USD' },
    { amount: '1e3', currency: 'USD' },
    { amount: '99999999999999999', currency: 'USD' },
  ];
  for (const val of badAmount) {
    assert.throws(() => parseMinorMoney(val, 'price'), errWith('INVALID_MONEY', 'price.amount'));
  }
  for (const val of [null, '2400']) {
    assert.throws(() => parseMinorMoney(val, 'price'), errWith('INVALID_MONEY', 'price'));
  }
  for (const currency of ['usd', 'US', '$']) {
    assert.throws(
      () => parseMinorMoney({ amount: '100', currency }, 'price'),
      errWith('INVALID_MONEY', 'price.currency'),
    );
  }
});

test('twin mode enforces capability denials across all port methods', async () => {
  const twin = createCommerceAdapter({ mode: 'twin', now: makeClock() });
  const noCap = { seatId: 'seat-none', capabilities: [] };

  await assert.rejects(() => twin.listProducts(noCap), errWith('DENIED', 'catalog.read'));
  await assert.rejects(() => twin.getStock(noCap, 'prod-synthetic-01'), errWith('DENIED', 'catalog.read'));
  await assert.rejects(() => twin.adjustStock(CATALOG_READ, 'prod-synthetic-01', 1, 'restock'), errWith('DENIED', 'stock.adjust'));
  await assert.rejects(() => twin.createOrder(STOCK_OPS, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 1 }],
    idempotencyKey: 'ord-d1',
  }), errWith('DENIED', 'orders.write'));
  await assert.rejects(() => twin.markOrderPaid(CATALOG_READ, 'ord-synthetic-1001', 'pay-1'), errWith('DENIED', 'orders.write'));
  await assert.rejects(() => twin.refundOrder(ORDER_CLERK, {
    orderId: 'ord-synthetic-1001',
    amount: { amount: '100', currency: 'USD' },
    reason: 'damaged',
    idempotencyKey: 'ref-d1',
  }), errWith('DENIED', 'orders.refund'));
});

test('twin mode enforces input guards, inactive/overflow bounds, currency match, and atomic oversell rejection', async (t) => {
  const events: CommerceOutboxEvent[] = [];
  const twin = createCommerceAdapter({ mode: 'twin', now: makeClock(), onOutboxEvent: (ev) => events.push(ev) });

  // Input guards
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: '', currency: 'USD', lines: [{ productId: 'prod-synthetic-01', quantity: 1 }], idempotencyKey: 'ok-1',
  }), errWith('BAD_INPUT', 'customerRef'));
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1', currency: 'us', lines: [{ productId: 'prod-synthetic-01', quantity: 1 }], idempotencyKey: 'ok-1',
  }), errWith('INVALID_MONEY', 'currency'));
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1', currency: 'USD', lines: [{ productId: 'prod-synthetic-01', quantity: 1 }], idempotencyKey: 'bad key!',
  }), errWith('BAD_INPUT', 'idempotencyKey'));
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1', currency: 'USD', lines: [], idempotencyKey: 'ok-2',
  }), errWith('BAD_INPUT', 'at least one line'));
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1', currency: 'USD', lines: [{ productId: '', quantity: 1 }], idempotencyKey: 'ok-3',
  }), errWith('BAD_INPUT', 'lines[0].productId'));

  for (const badQty of [1.5, 0, -2, Number.NaN]) {
    await assert.rejects(() => twin.createOrder(FULL, {
      customerRef: 'cust-1',
      currency: 'USD',
      lines: [{ productId: 'prod-synthetic-01', quantity: badQty }],
      idempotencyKey: `oq-${String(badQty)}`,
    }), errWith('BAD_INPUT', 'lines[0].quantity'));
  }

  // Float & mismatched-currency unitPrice rejected on input
  const floatMoney = { amount: '24.00', currency: 'USD' } as MinorMoney;
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 1, unitPrice: floatMoney }],
    idempotencyKey: 'ord-float-1',
  }), errWith('INVALID_MONEY', 'lines[0].unitPrice'));
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 1, unitPrice: { amount: '2400', currency: 'EUR' } }],
    idempotencyKey: 'ord-lcur-1',
  }), errWith('CURRENCY_MISMATCH', 'lines[0].unitPrice'));

  // Currency mismatch between order and catalog product (EUR product inside USD order)
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-03', quantity: 1 }],
    idempotencyKey: 'ord-curr-1',
  }), errWith('CURRENCY_MISMATCH', 'prod-synthetic-03'));

  // Tampered unitPrice amount rejected
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 1, unitPrice: { amount: '100', currency: 'USD' } }],
    idempotencyKey: 'ord-tamp-1',
  }), errWith('INVALID_MONEY', 'prod-synthetic-01'));

  // Split-line oversell on prod-synthetic-02 (stock is 3): requesting 2 + 2 must fail atomically with zero deduction
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'cust-1',
    currency: 'USD',
    lines: [
      { productId: 'prod-synthetic-01', quantity: 1 },
      { productId: 'prod-synthetic-02', quantity: 2 },
      { productId: 'prod-synthetic-02', quantity: 2 },
    ],
    idempotencyKey: 'ord-ov-1',
  }), code('OUT_OF_STOCK'));

  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-01')).onHand, 12, 'rollback left prod-01 untouched');
  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-02')).onHand, 3, 'rollback left prod-02 untouched');
  assert.equal(events.length, 0);

  // Seeded fixture order idempotency replay & conflict
  const seedReplay = await twin.createOrder(FULL, {
    customerRef: 'customer-synthetic-01',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 1 }],
    idempotencyKey: 'seed-order-1001',
  });
  assert.equal(seedReplay.id, 'ord-synthetic-1001');
  await assert.rejects(() => twin.createOrder(FULL, {
    customerRef: 'customer-synthetic-01',
    currency: 'USD',
    lines: [{ productId: 'prod-synthetic-01', quantity: 2 }],
    idempotencyKey: 'seed-order-1001',
  }), errWith('IDEMPOTENCY_CONFLICT', 'seed-order-1001'));

  // Custom fixture: inactive product, zero-price order (minor-unit bound 0n), and MAX_CENTS overflow
  const base = loadCommerceTwinFixture(DEFAULT_COMMERCE_FIXTURE_PATH);
  const p0 = base.products[0];
  assert.ok(p0 !== undefined);
  const dir = makeTempDir(t);
  const customPath = writeFixture(dir, 'custom.json', {
    ...base,
    orders: [],
    products: [
      { ...p0, id: 'p-off', sku: 'S-OFF', active: false },
      { ...p0, id: 'p-free', sku: 'S-FREE', unitPrice: { amount: '0', currency: 'USD' }, stockOnHand: 5, lowStockThreshold: 1 },
      { ...p0, id: 'p-big', sku: 'S-BIG', unitPrice: { amount: '100000000000000', currency: 'USD' }, stockOnHand: 5, lowStockThreshold: 1 },
    ],
  });
  const custom = createCommerceAdapter({ mode: 'twin', fixturePath: customPath, now: makeClock() });
  const listed = await custom.listProducts(CATALOG_READ);
  assert.equal(listed.length, 3);
  await assert.rejects(() => custom.createOrder(FULL, {
    customerRef: 'c-1', currency: 'USD', lines: [{ productId: 'p-off', quantity: 1 }], idempotencyKey: 'c-off',
  }), errWith('INVALID_STATE', 'p-off'));
  await assert.rejects(() => custom.createOrder(FULL, {
    customerRef: 'c-1', currency: 'USD', lines: [{ productId: 'p-big', quantity: 2 }], idempotencyKey: 'c-big',
  }), errWith('INVALID_MONEY', 'lineTotal'));
  const freeOrder = await custom.createOrder(FULL, {
    customerRef: 'c-1', currency: 'USD', lines: [{ productId: 'p-free', quantity: 1 }], idempotencyKey: 'c-free',
  });
  assert.equal(freeOrder.id, 'ord-twin-0001');
  assert.deepEqual(freeOrder.total, { amount: '0', currency: 'USD' });
  assert.deepEqual(freeOrder.lines[0]?.lineTotal, { amount: '0', currency: 'USD' });
});

test('twin mode: idempotent order creation, stock low & order paid outbox events, and idempotent partial/full refunds', async () => {
  const events: CommerceOutboxEvent[] = [];
  const twin = createCommerceAdapter({ mode: 'twin', now: makeClock(), onOutboxEvent: (ev) => events.push(ev) });

  // Exact equality lowStockThreshold (prod-synthetic-02 starts at onHand 3 === threshold 3)
  assert.deepEqual(await twin.getStock(CATALOG_READ, 'prod-synthetic-02'), {
    productId: 'prod-synthetic-02',
    sku: 'SKU-SYN-200',
    onHand: 3,
    lowStockThreshold: 3,
    lowStock: true,
  });

  const orderInput = {
    customerRef: 'cust-synth-42',
    currency: 'USD',
    lines: [
      { productId: 'prod-synthetic-01', quantity: 2 },
      { productId: 'prod-synthetic-02', quantity: 1 },
    ],
    idempotencyKey: 'ord-42',
  };
  const o1 = await twin.createOrder(ORDER_CLERK, orderInput);
  const o2 = await twin.createOrder(ORDER_CLERK, orderInput);
  assert.equal(o1.id, 'ord-twin-0002');
  assert.equal(o1.id, o2.id, 'same key returns original order without double-deducting stock');
  assert.deepEqual(o1.lines, [
    {
      productId: 'prod-synthetic-01',
      quantity: 2,
      unitPrice: { amount: '2400', currency: 'USD' },
      lineTotal: { amount: '4800', currency: 'USD' },
    },
    {
      productId: 'prod-synthetic-02',
      quantity: 1,
      unitPrice: { amount: '1550', currency: 'USD' },
      lineTotal: { amount: '1550', currency: 'USD' },
    },
  ]);
  assert.deepEqual(o1.total, { amount: '6350', currency: 'USD' });
  assert.deepEqual(o1.refundedTotal, { amount: '0', currency: 'USD' });
  assert.equal(o1.idempotencyKey, 'ord-42');
  assert.equal(o1.paymentRef, null);
  assert.equal(o1.createdAt, '2026-12-25T10:00:00.000Z');
  assert.equal(o1.paidAt, null);

  // Clone isolation: mutating returned order does not corrupt stored idempotent copy
  const firstLine = o1.lines[0];
  assert.ok(firstLine !== undefined);
  Object.assign(firstLine, { quantity: 999 });
  Object.assign(o1.total, { amount: '1' });
  Object.assign(o1.refundedTotal, { amount: '1' });
  const o3 = await twin.createOrder(ORDER_CLERK, orderInput);
  assert.equal(o3.lines[0]?.quantity, 2);
  assert.equal(o3.total.amount, '6350');
  assert.equal(o3.refundedTotal.amount, '0');

  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-01')).onHand, 10);
  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-02')).onHand, 2);

  // Reusing same key with different payload is rejected
  await assert.rejects(() => twin.createOrder(ORDER_CLERK, {
    ...orderInput,
    lines: [{ productId: 'prod-synthetic-01', quantity: 3 }],
  }), errWith('IDEMPOTENCY_CONFLICT', 'ord-42'));

  // Low-stock event fired once for prod-synthetic-02 (threshold 3, now 2) with full payload & key
  const lowEvents = events.filter((e) => e.topic === 'commerce.stock.low');
  assert.equal(lowEvents.length, 1);
  assert.deepEqual(lowEvents[0], {
    topic: 'commerce.stock.low',
    idempotencyKey: 'stock-low:prod-synthetic-02:2:1',
    payload: { productId: 'prod-synthetic-02', sku: 'SKU-SYN-200', onHand: 2, lowStockThreshold: 3 },
  });

  // Stock adjustment guards & persistence
  await assert.rejects(() => twin.adjustStock(STOCK_OPS, 'prod-synthetic-02', -5, 'shrinkage'), errWith('OUT_OF_STOCK', 'prod-synthetic-02'));
  await assert.rejects(() => twin.adjustStock(STOCK_OPS, 'prod-synthetic-01', 1.5, 'bad-float'), errWith('BAD_INPUT', 'delta'));
  await assert.rejects(() => twin.adjustStock(STOCK_OPS, 'prod-synthetic-01', 1, ' '), errWith('BAD_INPUT', 'reason'));
  const adjusted = await twin.adjustStock(STOCK_OPS, 'prod-synthetic-01', -6, 'cycle-count');
  assert.equal(adjusted.onHand, 4);
  assert.equal(adjusted.lowStock, true);
  assert.equal((await twin.getStock(CATALOG_READ, 'prod-synthetic-01')).onHand, 4);
  assert.equal(events.filter((e) => e.topic === 'commerce.stock.low')[1]?.idempotencyKey, 'stock-low:prod-synthetic-01:4:2');

  // Cannot refund pending order or pass invalid refund inputs
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: ' ', amount: { amount: '100', currency: 'USD' }, reason: 'bad', idempotencyKey: 'ref-e0',
  }), errWith('BAD_INPUT', 'orderId'));
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '0', currency: 'USD' }, reason: 'zero', idempotencyKey: 'ref-e1',
  }), errWith('INVALID_MONEY', 'refund.amount'));
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '100', currency: 'USD' }, reason: '', idempotencyKey: 'ref-e2',
  }), errWith('BAD_INPUT', 'reason'));
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '100', currency: 'USD' }, reason: 'too early', idempotencyKey: 'ref-e3',
  }), errWith('INVALID_STATE', o1.id));

  // Mark paid validation, idempotent event, and invalid transition
  await assert.rejects(() => twin.markOrderPaid(ORDER_CLERK, '', 'pay-1'), errWith('BAD_INPUT', 'orderId'));
  await assert.rejects(() => twin.markOrderPaid(ORDER_CLERK, o1.id, ''), errWith('BAD_INPUT', 'paymentRef'));
  const paid1 = await twin.markOrderPaid(ORDER_CLERK, o1.id, 'pay-synth-99');
  const paid2 = await twin.markOrderPaid(ORDER_CLERK, o1.id, 'pay-synth-99');
  assert.equal(paid1.status, 'paid');
  assert.equal(paid2.paidAt, paid1.paidAt);
  await assert.rejects(() => twin.markOrderPaid(ORDER_CLERK, o1.id, 'pay-other'), errWith('INVALID_STATE', o1.id));
  const paidEvents = events.filter((e) => e.topic === 'commerce.order.paid');
  assert.equal(paidEvents.length, 1);
  assert.deepEqual(paidEvents[0], {
    topic: 'commerce.order.paid',
    idempotencyKey: 'order-paid:ord-twin-0002:pay-synth-99',
    payload: { orderId: 'ord-twin-0002', customerRef: 'cust-synth-42', amount: '6350', currency: 'USD', paymentRef: 'pay-synth-99' },
  });

  // Refund currency mismatch & over-refund rejected
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '100', currency: 'EUR' }, reason: 'wrong currency', idempotencyKey: 'ref-eur',
  }), errWith('CURRENCY_MISMATCH', 'EUR'));
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '6351', currency: 'USD' }, reason: 'too much', idempotencyKey: 'ref-over',
  }), errWith('REFUND_EXCEEDS_TOTAL', '6350'));

  // Partial refund is idempotent; conflict key refused; remaining refund seals state
  const ref1 = await twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '2000', currency: 'USD' }, reason: 'damaged mug', idempotencyKey: 'ref-1',
  });
  assert.deepEqual(ref1, {
    id: 'ref-twin-0001',
    orderId: o1.id,
    amount: { amount: '2000', currency: 'USD' },
    reason: 'damaged mug',
    idempotencyKey: 'ref-1',
    createdAt: '2026-12-25T10:00:02.000Z',
  });
  const ref1Dup = await twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '2000', currency: 'USD' }, reason: 'damaged mug', idempotencyKey: 'ref-1',
  });
  assert.equal(ref1.id, ref1Dup.id);
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '2500', currency: 'USD' }, reason: 'damaged mug', idempotencyKey: 'ref-1',
  }), errWith('IDEMPOTENCY_CONFLICT', 'ref-1'));

  const ref2 = await twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '4350', currency: 'USD' }, reason: 'returned tote', idempotencyKey: 'ref-2',
  });
  assert.equal(ref2.id, 'ref-twin-0002');
  assert.equal(ref2.amount.amount, '4350');
  await assert.rejects(() => twin.refundOrder(REFUND_AGENT, {
    orderId: o1.id, amount: { amount: '1', currency: 'USD' }, reason: 'already refunded', idempotencyKey: 'ref-3',
  }), errWith('INVALID_STATE', 'refunded'));
});

test('live mode: Medusa-shaped HTTP requests, outbox events, idempotency dedupe, timeout and error handling via mocked fetch', async (t) => {
  assert.throws(() => createCommerceAdapter({ mode: 'live' }), code('MISCONFIGURED'));
  assert.throws(() => createCommerceAdapter({ mode: 'live', liveBaseUrl: 'ftp://invalid.local' }), code('MISCONFIGURED'));
  assert.throws(() => createCommerceAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:9000', timeoutMs: 0 }), code('MISCONFIGURED'));

  const envName = 'TEST_COMMERCE_TOKEN_VAR';
  process.env[envName] = 'test-token-1';
  t.after(() => { delete process.env[envName]; });

  interface SeenReq {
    readonly url: string;
    readonly method: string;
    readonly contentType: string | null;
    readonly auth: string | null;
    readonly key: string | null;
    readonly body: string | null;
    readonly signalPresent: boolean;
  }
  const seen: SeenReq[] = [];

  let responder: (url: string, method: string) => Promise<Response> | Response = (url, method) => {
    if (url.endsWith('/admin/products')) {
      return new Response(JSON.stringify({
        products: [{
          id: 'prod-1', sku: 'SKU-1', title: 'Live Item', description: '',
          unitPrice: { amount: '1500', currency: 'USD' }, stockOnHand: 5, lowStockThreshold: 2, active: true,
        }],
      }), { status: 200 });
    }
    if (url.endsWith('/admin/inventory-items/prod-1')) {
      return new Response(JSON.stringify({
        productId: 'prod-1', sku: 'SKU-1', onHand: 5, lowStockThreshold: 2,
      }), { status: 200 });
    }
    if (url.endsWith('/admin/inventory-items/prod-1/location-levels') && method === 'POST') {
      return new Response(JSON.stringify({
        productId: 'prod-1', sku: 'SKU-1', onHand: 2, lowStockThreshold: 2,
      }), { status: 200 });
    }
    if (url.endsWith('/admin/orders') && method === 'POST') {
      return new Response(JSON.stringify({
        ...sampleLiveOrder,
      }), { status: 201 });
    }
    if (url.endsWith('/admin/orders/ord-live-1/complete')) {
      return new Response(JSON.stringify({
        ...sampleLiveOrder, status: 'paid', paymentRef: 'pay-live-1', paidAt: '2026-12-25T10:01:00Z',
      }), { status: 200 });
    }
    if (url.endsWith('/admin/orders/ord-live-1/refunds')) {
      return new Response(JSON.stringify({ ...sampleLiveRefund }), { status: 201 });
    }
    return new Response('{}', { status: 404 });
  };

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    seen.push({
      url,
      method,
      contentType: headers.get('content-type'),
      auth: headers.get('authorization'),
      key: headers.get('idempotency-key'),
      body: typeof init?.body === 'string' ? init.body : null,
      signalPresent: init?.signal instanceof AbortSignal,
    });
    return responder(url, method);
  });

  const events: CommerceOutboxEvent[] = [];
  const live = createCommerceAdapter({
    mode: 'live',
    liveBaseUrl: 'http://127.0.0.1:9000/',
    apiTokenEnv: envName,
    timeoutMs: 250,
    onOutboxEvent: (ev) => events.push(ev),
  });

  // Live capability & input guards
  await assert.rejects(() => live.listProducts({ seatId: 's0', capabilities: [] }), errWith('DENIED', 'catalog.read'));
  await assert.rejects(() => live.adjustStock(CATALOG_READ, 'prod-1', -1, 'x'), errWith('DENIED', 'stock.adjust'));
  await assert.rejects(() => live.getStock(FULL, ''), errWith('BAD_INPUT', 'productId'));
  await assert.rejects(() => live.adjustStock(FULL, '', -1, 'x'), errWith('BAD_INPUT', 'productId'));
  await assert.rejects(() => live.adjustStock(FULL, 'prod-1', 0, 'x'), errWith('BAD_INPUT', 'delta'));
  await assert.rejects(() => live.adjustStock(FULL, 'prod-1', -1, ''), errWith('BAD_INPUT', 'reason'));
  await assert.rejects(() => live.markOrderPaid(FULL, '', 'p'), errWith('BAD_INPUT', 'orderId'));
  await assert.rejects(() => live.markOrderPaid(FULL, 'ord-live-1', ''), errWith('BAD_INPUT', 'paymentRef'));

  const prods = await live.listProducts(FULL);
  assert.equal(prods.length, 1);
  assert.equal(prods[0]?.unitPrice.amount, '1500');
  assert.equal(seen[0]?.url, 'http://127.0.0.1:9000/admin/products');
  assert.equal(seen[0]?.contentType, 'application/json');
  assert.equal(seen[0]?.auth, 'Bearer test-token-1');

  const stock = await live.getStock(FULL, 'prod-1');
  assert.deepEqual(stock, { productId: 'prod-1', sku: 'SKU-1', onHand: 5, lowStockThreshold: 2, lowStock: false });
  assert.equal(seen.at(-1)?.url, 'http://127.0.0.1:9000/admin/inventory-items/prod-1');

  const adjLow = await live.adjustStock(FULL, 'prod-1', -3, 'damage');
  assert.deepEqual(adjLow, { productId: 'prod-1', sku: 'SKU-1', onHand: 2, lowStockThreshold: 2, lowStock: true });
  assert.equal(seen.at(-1)?.method, 'POST');
  assert.equal(seen.at(-1)?.body, JSON.stringify({ delta: -3, reason: 'damage' }));
  assert.equal(events.filter((e) => e.topic === 'commerce.stock.low').length, 1);

  await live.adjustStock(FULL, 'prod-1', 1, 'restock');
  assert.equal(events.filter((e) => e.topic === 'commerce.stock.low').length, 1, 'positive delta does not emit stock low');

  // Unwrapped order response + idempotent replay
  const ordInput = {
    customerRef: 'cust-live-1', currency: 'USD', lines: [{ productId: 'prod-1', quantity: 2 }], idempotencyKey: 'ord-k1',
  };
  const o1 = await live.createOrder(FULL, ordInput);
  const o2 = await live.createOrder(FULL, ordInput);
  assert.equal(o1.id, o2.id);
  const orderReqs = seen.filter((s) => s.url === 'http://127.0.0.1:9000/admin/orders');
  assert.equal(orderReqs.length, 1, 'idempotent retry skips duplicate POST');
  assert.equal(orderReqs[0]?.key, 'ord-k1');
  assert.equal(orderReqs[0]?.body, JSON.stringify({ customerRef: 'cust-live-1', currency: 'USD', lines: ordInput.lines }));

  // Wrapped order response with lowStockLevels containing one false and one true
  responder = () => new Response(JSON.stringify({
    order: { ...sampleLiveOrder, id: 'ord-live-2', idempotencyKey: 'ord-k2' },
    lowStockLevels: [
      { productId: 'prod-ok', sku: 'S-OK', onHand: 10, lowStockThreshold: 2, lowStock: false },
      { productId: 'prod-lo', sku: 'S-LO', onHand: 1, lowStockThreshold: 2, lowStock: true },
    ],
  }), { status: 201 });
  const oWrap = await live.createOrder(FULL, { ...ordInput, idempotencyKey: 'ord-k2' });
  assert.equal(oWrap.id, 'ord-live-2');
  const lowAfterWrap = events.filter((e) => e.topic === 'commerce.stock.low');
  assert.equal(lowAfterWrap.length, 2, 'only lowStock=true emits event');
  assert.equal(lowAfterWrap[1]?.payload['productId'], 'prod-lo');

  // Unwrapped markOrderPaid returns order & emits event once
  responder = () => new Response(JSON.stringify({
    ...sampleLiveOrder, status: 'paid', paymentRef: 'pay-live-1', paidAt: '2026-12-25T10:01:00Z',
  }), { status: 200 });
  const paid1 = await live.markOrderPaid(FULL, 'ord-live-1', 'pay-live-1');
  assert.equal(paid1.status, 'paid');
  assert.equal(seen.at(-1)?.body, JSON.stringify({ paymentRef: 'pay-live-1' }));
  await live.markOrderPaid(FULL, 'ord-live-1', 'pay-live-1');
  const paidEvents = events.filter((e) => e.topic === 'commerce.order.paid');
  assert.equal(paidEvents.length, 1);
  assert.equal(paidEvents[0]?.payload['paymentRef'], 'pay-live-1');

  // Unwrapped refundOrder + replay + conflict
  responder = () => new Response(JSON.stringify({ ...sampleLiveRefund }), { status: 201 });
  const refInput = {
    orderId: 'ord-live-1', amount: { amount: '1000', currency: 'USD' }, reason: 'partial return', idempotencyKey: 'ref-k1',
  };
  const ref1 = await live.refundOrder(FULL, refInput);
  const ref2 = await live.refundOrder(FULL, refInput);
  assert.equal(ref1.id, 'ref-live-1');
  assert.equal(ref2.id, 'ref-live-1');
  const refReqs = seen.filter((s) => s.url === 'http://127.0.0.1:9000/admin/orders/ord-live-1/refunds');
  assert.equal(refReqs.length, 1);
  assert.equal(refReqs[0]?.method, 'POST');
  assert.equal(refReqs[0]?.key, 'ref-k1');
  assert.equal(refReqs[0]?.body, JSON.stringify({ amount: refInput.amount, reason: refInput.reason }));
  await assert.rejects(
    () => live.refundOrder(FULL, { ...refInput, reason: 'different reason' }),
    errWith('IDEMPOTENCY_CONFLICT', 'ref-k1'),
  );
  assert.ok(seen.every((s) => s.signalPresent), 'every live request attaches AbortSignal.timeout');

  // Malformed live payloads check field labels in error messages
  responder = () => new Response(JSON.stringify({}), { status: 200 });
  await assert.rejects(() => live.listProducts(FULL), errWith('UPSTREAM', 'listing products failed'));
  responder = () => new Response(JSON.stringify({
    products: [{ id: 'p', sku: 's', title: 't', unitPrice: { amount: '1.5', currency: 'USD' }, stockOnHand: 1, lowStockThreshold: 0 }],
  }), { status: 200 });
  await assert.rejects(() => live.listProducts(FULL), errWith('INVALID_MONEY', 'products[0].unitPrice'));
  responder = () => new Response(JSON.stringify({ productId: 'p', sku: 's', onHand: -1, lowStockThreshold: 0 }), { status: 200 });
  await assert.rejects(() => live.getStock(FULL, 'p'), errWith('BAD_INPUT', 'stock.onHand'));
  responder = () => new Response(JSON.stringify({ productId: 'p', sku: '', onHand: 1, lowStockThreshold: 0 }), { status: 200 });
  await assert.rejects(() => live.getStock(FULL, 'p'), errWith('BAD_INPUT', 'stock.sku'));
  responder = () => new Response(JSON.stringify({ productId: '', sku: 's', onHand: 1, lowStockThreshold: 0 }), { status: 200 });
  await assert.rejects(() => live.getStock(FULL, 'p'), errWith('BAD_INPUT', 'stock.productId'));
  responder = () => new Response(JSON.stringify({ productId: 'p', sku: 's', onHand: 1, lowStockThreshold: -1 }), { status: 200 });
  await assert.rejects(() => live.getStock(FULL, 'p'), errWith('BAD_INPUT', 'stock.lowStockThreshold'));
  responder = () => new Response(JSON.stringify({ ...sampleLiveRefund, id: '' }), { status: 201 });
  await assert.rejects(() => live.refundOrder(FULL, { ...refInput, idempotencyKey: 'rf-bad1' }), errWith('BAD_INPUT', 'refund.id'));
  responder = () => new Response(JSON.stringify({ ...sampleLiveRefund, amount: { amount: 'x', currency: 'USD' } }), { status: 201 });
  await assert.rejects(() => live.refundOrder(FULL, { ...refInput, idempotencyKey: 'rf-bad2' }), errWith('INVALID_MONEY', 'refund.amount'));
  responder = () => new Response(JSON.stringify({ ...sampleLiveRefund, reason: '' }), { status: 201 });
  await assert.rejects(() => live.refundOrder(FULL, { ...refInput, idempotencyKey: 'rf-bad3' }), errWith('BAD_INPUT', 'refund.reason'));
  responder = () => new Response(JSON.stringify({ ...sampleLiveRefund, idempotencyKey: 'bad key!' }), { status: 201 });
  await assert.rejects(() => live.refundOrder(FULL, { ...refInput, idempotencyKey: 'rf-bad4' }), errWith('BAD_INPUT', 'idempotencyKey'));
  responder = () => new Response(JSON.stringify({ ...sampleLiveRefund, createdAt: '' }), { status: 201 });
  await assert.rejects(() => live.refundOrder(FULL, { ...refInput, idempotencyKey: 'rf-bad5' }), errWith('BAD_INPUT', 'refund.createdAt'));
  responder = () => new Response(JSON.stringify({
    order: { ...sampleLiveOrder, id: 'ord-live-3', idempotencyKey: 'ord-k3' },
    lowStockLevels: [{ productId: 'p', sku: 's', onHand: -1, lowStockThreshold: 1, lowStock: true }],
  }), { status: 201 });
  await assert.rejects(() => live.createOrder(FULL, { ...ordInput, idempotencyKey: 'ord-k3' }), errWith('BAD_INPUT', 'lowStockLevels[0].onHand'));
  responder = () => new Response(JSON.stringify({ stock: 'bad' }), { status: 200 });
  await assert.rejects(() => live.adjustStock(FULL, 'prod-1', -1, 'x'), errWith('BAD_INPUT', 'stock.productId'));
  responder = () => new Response('not-json', { status: 200 });
  await assert.rejects(() => live.getStock(FULL, 'prod-1'), errWith('UPSTREAM', 'fetching stock failed'));

  // Network & timeout failures
  responder = () => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    throw err;
  };
  await assert.rejects(() => live.listProducts(FULL), errWith('TIMEOUT', 'listing products failed'));
  responder = () => { throw new TypeError('connection refused'); };
  await assert.rejects(() => live.getStock(FULL, 'prod-1'), errWith('UPSTREAM', 'fetching stock failed'));

  // HTTP error mapping matrix
  const errCases: readonly [number, Record<string, string> | string, string, string][] = [
    [401, { message: 'bad auth' }, 'DENIED', 'bad auth'],
    [404, { error: 'no item' }, 'NOT_FOUND', 'no item'],
    [408, {}, 'TIMEOUT', 'HTTP 408'],
    [409, { code: 'OUT_OF_STOCK', message: 'sold out' }, 'OUT_OF_STOCK', 'sold out'],
    [409, { code: 'INVALID_STATE', message: 'closed' }, 'INVALID_STATE', 'closed'],
    [409, { message: 'dup key' }, 'IDEMPOTENCY_CONFLICT', 'dup key'],
    [400, { code: 'INVALID_MONEY', message: 'bad amt' }, 'INVALID_MONEY', 'bad amt'],
    [400, { code: 'CURRENCY_MISMATCH', message: 'cur' }, 'CURRENCY_MISMATCH', 'cur'],
    [422, { code: 'OUT_OF_STOCK', message: 'none' }, 'OUT_OF_STOCK', 'none'],
    [422, { code: 'REFUND_EXCEEDS_TOTAL', message: 'over' }, 'REFUND_EXCEEDS_TOTAL', 'over'],
    [400, 'plain-text-fail', 'BAD_INPUT', 'HTTP 400'],
    [502, { message: 'upstream unavailable' }, 'UPSTREAM', 'upstream unavailable'],
  ];
  for (const [status, body, expectedCode, expectedMsg] of errCases) {
    responder = () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    await assert.rejects(() => live.getStock(FULL, 'prod-1'), errWith(expectedCode, expectedMsg));
  }
  responder = () => new Response(JSON.stringify({ message: 'x' }), { status: 400 });
  await assert.rejects(() => live.adjustStock(FULL, 'prod-1', -1, 'x'), errWith('BAD_INPUT', 'adjusting stock failed'));
  await assert.rejects(() => live.createOrder(FULL, { ...ordInput, idempotencyKey: 'ord-err' }), errWith('BAD_INPUT', 'creating order failed'));
  await assert.rejects(() => live.markOrderPaid(FULL, 'ord-live-1', 'p'), errWith('BAD_INPUT', 'marking order paid failed'));
  await assert.rejects(() => live.refundOrder(FULL, { ...refInput, idempotencyKey: 'rf-err' }), errWith('BAD_INPUT', 'refunding order failed'));
});
