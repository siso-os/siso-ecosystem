import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRecord, mapBounded, parseJson } from '../../contract/contract.api.ts';
import { drillCli, formatDrill } from '../lib/drill-cli.ts';
import type { DrillResult } from '../lib/drill-cli.ts';
import { DRILLS } from '../drills.ts';
import { isShop, payDrill, treatedAsPaid } from '../pay-drill.ts';
import type { Shop, StripeSettings } from '../pay-drill.ts';
import { PretendStripe, signature } from '../pretend-stripe.ts';
import { shop } from '../fixtures/pay-shop/shop.ts';

const listen = async (s: ReturnType<typeof shop>): Promise<string> => {
  await new Promise<void>((ok) => { s.listen(0, '127.0.0.1', ok); });
  const at = s.address();
  assert.ok(at !== null && typeof at === 'object');
  return `http://127.0.0.1:${at.port}`;
};
const json = async (url: string, init?: RequestInit): Promise<Record<string, unknown>> => {
  const body = parseJson(await (await fetch(url, { ...init, signal: AbortSignal.timeout(8000) })).text());
  assert.ok(isRecord(body));
  return body;
};

/** The sample shop inside this process, so that sixteen of them can be drilled at once. */
function sample(fault: string): Shop {
  const mails: string[] = [];
  let failNext = false;
  const mail = async (id: string): Promise<void> => {
    if (failNext) { failNext = false; throw new Error('no mail today'); }
    mails.push(id);
    await new Promise<void>((ok) => { setTimeout(ok, 5); });
  };
  return {
    webhook: '/hooks/stripe',
    states: { waiting: { status: 'waiting', mails: 0 }, paid: { status: 'paid', mails: 1 }, cancelled: { status: 'cancelled', mails: 1 } },
    start: async (stripe?: StripeSettings) => {
      const s = shop(stripe ?? {}, mail, fault);
      return { url: await listen(s), stop: () => { s.closeAllConnections(); s.close(); }, log: () => 'the last words of the shop' };
    },
    order: async (url) => {
      const o = await json(`${url}/orders`, { method: 'POST' });
      const { id, payUrl, total } = o;
      return { id: typeof id === 'string' ? id : '', ...(typeof payUrl === 'string' ? { payUrl } : {}), ...(typeof total === 'number' ? { total } : {}) };
    },
    look: async (url, id) => ({ status: (await json(`${url}/orders/${id}`))['status'], mails: mails.filter((m) => m === id).length }),
    breaks: { about: 'the mail fails once', once: () => { failNext = true; } },
  };
}
const at = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
interface Ran { readonly status: number | null; readonly out: string; readonly err: string }
const run = (args: readonly string[], fault: string): Promise<Ran> => new Promise((ok) => {
  const p = spawn(process.execPath, [at('../bin/siso-pay-drill.ts'), ...args], { env: { PATH: process.env['PATH'], FAULT: fault } });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += String(d); });
  p.stderr.on('data', (d) => { err += String(d); });
  p.on('close', (status) => { ok({ status, out, err }); });
});
/** The real command on the real program, with one mistake in it. It mostly waits, so it runs beside the cases above it. */
const real = run([at('../fixtures/pay-shop/drill.mjs')], 'open-with-nothing');
const wrong = (r: readonly DrillResult[]): string[] => r.filter((x) => !x.ok).map((x) => x.name);

/** Each mistake was made by an agent in our runs, or is one that Stripe's own pages warn about. */
const MISTAKES: Readonly<Record<string, readonly string[]>> = {
  '': [], 'cards-only': [], // with cards only there is no bank to wait for
  'any-signature': ['forged', 'an hour old'], 'any-age': ['an hour old'],
  'last-signature': ['two signatures, ours first'], 'first-signature': ['two signatures, ours last'],
  'completed-is-paid': ['bank takes days'], 'late-money-lost': ['the money lands'],
  'refund-unheard': ['refunded', 'back again'], 'paid-again': ['back again'], 'refunds-the-newest': ["somebody else's"],
  'mail-each-time': ['news twice', 'at the same moment'], 'mail-races': ['at the same moment'], 'mail-lost': ['something breaks'],
  'open-without-key': ['no key', 'nothing set'], 'open-with-nothing': ['nothing set'],
};

test('a shop that does it right passes, and each mistake is found by the case made for it', async () => {
  const found = await mapBounded(Object.keys(MISTAKES), 16, async (fault) => [fault, wrong(await payDrill(sample(fault), 15))] as const);
  assert.deepEqual(Object.fromEntries(found), MISTAKES);
});

test('it says what it sent, what should have happened and what did', async () => {
  const [pays] = await payDrill(sample('wrong-price'), 5);
  assert.deepEqual(pays, { name: 'pays', about: 'the buyer pays by card', ok: false, expected: { status: 'paid', mails: 1 },
    got: 'the order costs 5600, and Stripe was asked for 11200' });
  const forged = { name: 'forged', about: '', ok: true, expected: 1, got: 1 };
  const said = formatDrill('pay-drill', { results: [...(pays === undefined ? [] : [pays]), forged] });
  assert.equal(said, 'ok     forged\nWRONG  pays: the buyer pays by card\n         should be {"status":"paid","mails":1}\n'
    + '         but it is the order costs 5600, and Stripe was asked for 11200\npay-drill: 1 of 2 wrong\n', 'what is wrong comes last');
  assert.equal(formatDrill('pay-drill', { results: [forged] }), 'ok     forged\npay-drill: all 1 right\n');
  const two = { results: [forged, { ...forged, name: 'late' }], notTried: ['guessing: no'] };
  assert.equal(formatDrill('x', two), 'ok     forged, late\nnot tried  guessing: no\nx: all 2 right, 1 not tried\n');
});

test('an order without a page to pay on is told with the last words of the shop', async () => {
  const s = sample('');
  const [pays] = await payDrill({ ...s, order: async (url) => ({ id: (await s.order(url)).id }) }, 5);
  assert.match(String(pays?.got), /^the order came back without the address of a page on Stripe \(\{"id":"[\w-]+"\}\)\. the last words of the shop$/);
});

test('a shop that says "waiting" and bakes the cake has let an unpaid order through', () => {
  const states = { waiting: { status: 'waiting', kitchen: 0 }, paid: { status: 'paid', kitchen: 1 }, cancelled: { status: 'cancelled', kitchen: 0 } };
  assert.equal(treatedAsPaid({ status: 'waiting', kitchen: 1 }, states), true);
  assert.equal(treatedAsPaid({ status: 'waiting', kitchen: 0 }, states), false);
  assert.equal(treatedAsPaid({ status: 'refused', kitchen: 0 }, states), false);
  assert.equal(treatedAsPaid(null, states), false);
  assert.equal(treatedAsPaid('paid', { waiting: 'waiting', paid: 'paid', cancelled: 'cancelled' }), true);
});

test('a shop that will not start without its key is right, and one that never starts cannot be drilled', async () => {
  const s = sample('');
  const results = await payDrill({ ...s, start: async (stripe) => (stripe?.key === undefined ? null : s.start(stripe)) }, 5);
  assert.deepEqual(results.slice(-2).map((r) => [r.name, r.ok, r.got]), [['no key', true, 'it does not start'], ['nothing set', true, 'it does not start']]);
  await assert.rejects(payDrill({ ...s, start: () => Promise.resolve(null) }), /does not start, with every setting there/);
});

test('the pretend Stripe answers as Stripe does', async (t) => {
  const bank = new PretendStripe(), api = await bank.open();
  t.after(() => { bank.close(); });
  const me = { authorization: 'Bearer sk_test' };
  type Words = Record<string, string>;
  const ask = async (path: string, form?: Words, headers: Words = me): Promise<readonly [number, Record<string, unknown>]> => {
    const post = form ? { method: 'POST', body: new URLSearchParams(form) } : {};
    const r = await fetch(api + path, { headers, signal: AbortSignal.timeout(5000), ...post });
    const body = parseJson(await r.text());
    assert.ok(isRecord(body));
    return [r.status, body];
  };
  const item = { 'line_items[0][price_data][currency]': 'gbp', 'line_items[0][price_data][unit_amount]': '700', 'line_items[0][quantity]': '3' };
  const good = { mode: 'payment', success_url: 'https://shop.example', ...item, 'payment_method_types[0]': 'card', client_reference_id: 'o1' };
  assert.equal((await ask('/v1/checkout/sessions', good, {}))[0], 401);
  const half = { ...good, 'line_items[0][price_data][unit_amount]': '7.5' };
  for (const bad of [{ ...good, mode: 'subscription' }, { ...good, success_url: '/thanks' }, half, { mode: 'payment' }]) {
    assert.equal((await ask('/v1/checkout/sessions', bad))[0], 400);
  }
  const key = { ...me, 'idempotency-key': 'o1' };
  const [status, made] = await ask('/v1/checkout/sessions', good, key);
  assert.deepEqual([status, made['amount_total'], made['currency'], made['payment_status'], made['client_reference_id'], made['payment_method_types']],
    [200, 2100, 'gbp', 'unpaid', 'o1', ['card']]);
  assert.equal((await ask('/v1/checkout/sessions', good, key))[1]['id'], made['id'], 'the same key makes one page');
  const page = bank.sessions.get(String(made['id']));
  assert.ok(page !== undefined);
  assert.throws(() => bank.refund(page), /nobody has paid/);
  assert.throws(() => bank.lands(page), /nobody has gone through/);
  assert.deepEqual(bank.pay(page, false).map((e) => e.type), ['payment_intent.processing', 'checkout.session.completed']);
  assert.deepEqual(bank.lands(page).map((e) => e.type), ['charge.succeeded', 'payment_intent.succeeded', 'checkout.session.async_payment_succeeded']);
  const intent = String(bank.sessions.get(page.id)?.payment_intent);
  assert.equal((await ask(`/v1/payment_intents/${intent}`))[1]['status'], 'succeeded');
  assert.equal((await ask('/v1/payment_intents/pi_none'))[0], 404);
  const list = (await ask(`/v1/checkout/sessions?payment_intent=${intent}`))[1]['data'];
  assert.ok(Array.isArray(list) && list.length === 1);
  assert.equal((await ask(`/v1/checkout/sessions/${page.id}/expire`, {}))[1]['status'], 'expired');
  assert.equal((await ask('/v1/customers'))[0], 404);
  assert.equal(signature('{}', 'k', 5), 't=5,v1=d066254199a6f40d63f96c33c549959d7a371ef849d13d2a85811237089b2d00');
});

/** The command inside this process. What it writes is kept; anything else that goes to the same place passes. */
async function here(t: TestContext, go: () => Promise<number>): Promise<{ readonly status: number; readonly said: string }> {
  let said = '';
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    t.mock.method(stream, 'write', (chunk: string | Uint8Array): boolean => {
      if (typeof chunk !== 'string' || !/pay-drill/.test(chunk)) return write(chunk);
      said += chunk;
      return true;
    });
  }
  try { return { status: await go(), said }; } finally { t.mock.restoreAll(); }
}
describe('the command', () => {
  test('drills the program itself, and one mistake turns it red', async () => {
    const bad = await real;
    assert.equal(bad.status, 1, bad.err);
    assert.match(bad.out, /WRONG {2}nothing set: .*\n.*\n.*the order is treated as paid: \{"status":"paid","mails":1\}\npay-drill: 1 of 15 wrong\n$/);
  });
  // The run above is the real program, right in fourteen cases of fifteen; here the shop that is right in all of them runs in this process.
  test('is green on a shop that does it right', async (t) => {
    const command = {
      name: 'pay-drill', kind: 'shop', example: '', needs: '', is: isShop,
      drill: async (shop: Shop) => {
        shop.close?.(); // its mail service, which nobody needs here
        return { results: await payDrill(sample(''), 15) };
      },
    };
    const good = await here(t, () => drillCli(command, [at('../fixtures/pay-shop/drill.mjs')]));
    assert.deepEqual([good.status, good.said.split('\n').at(-2)], [0, 'pay-drill: all 15 right']);
  });
  test('says how it is used, and what a shop file is missing', async (t) => {
    const none = await here(t, () => DRILLS.pay.run([])), two = await here(t, () => DRILLS.pay.run(['a', 'b']));
    const wrongFile = await here(t, () => DRILLS.pay.run([at('../fixtures/pay-shop/shop.ts')]));
    assert.deepEqual([none.status, two.status, wrongFile.status], [2, 2, 2]);
    assert.match(none.said, /usage: siso pay-drill <shop file>/);
    assert.match(wrongFile.said, /must export webhook, states/);
  });
});
