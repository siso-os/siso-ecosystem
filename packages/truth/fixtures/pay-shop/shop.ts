// A tiny shop that takes payments right. A fault names one mistake for it to make, and the drill must find each of them.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { isRecord, parseJson } from '../../../contract/contract.api.ts';

interface Order { readonly id: string; status: 'waiting' | 'paid' | 'cancelled'; mailed: boolean; payment?: unknown }
interface Settings { readonly api?: string | undefined; readonly key?: string | undefined; readonly secret?: string | undefined }
const PRICE = 5600;

/** `mail(id)` tells the kitchen, and rejects when that fails. */
export function shop(stripe: Settings, mail: (id: string) => Promise<void>, fault = ''): Server {
  const orders = new Map<string, Order>(), sending = new Map<string, Promise<void>>();
  const text = async (q: IncomingMessage): Promise<string> => { let t = ''; for await (const c of q) t += String(c); return t; };

  function signed(body: string, header: string): boolean {
    if (fault === 'any-signature') return true;
    const parts = header.split(',').map((p) => p.split('=')), at = parts.find(([k]) => k === 't')?.[1] ?? '';
    if (fault !== 'any-age' && !(Math.abs(Date.now() / 1000 - Number(at)) <= 300)) return false;
    const ours = Buffer.from(createHmac('sha256', stripe.secret ?? '').update(`${at}.${body}`).digest('hex'));
    let given = parts.filter(([k]) => k === 'v1').map(([, v]) => Buffer.from(v ?? ''));
    if (fault === 'last-signature') given = given.slice(-1);
    if (fault === 'first-signature') given = given.slice(0, 1);
    return given.some((g) => g.length === ours.length && timingSafeEqual(g, ours));
  }

  async function deliver(o: Order): Promise<void> {
    if (o.status === 'cancelled' && fault !== 'paid-again') return;
    o.status = 'paid';
    if (fault === 'mail-each-time') { await mail(o.id); return; }
    if (fault === 'mail-races') { if (!o.mailed) { await mail(o.id); o.mailed = true; } return; }
    if (fault === 'mail-lost') { if (!o.mailed) { o.mailed = true; await mail(o.id).catch(() => undefined); } return; }
    if (!o.mailed && !sending.has(o.id)) sending.set(o.id, mail(o.id).then(() => { o.mailed = true; }).finally(() => { sending.delete(o.id); }));
    await sending.get(o.id);
  }

  async function hear(type: unknown, about: Record<string, unknown>): Promise<void> {
    const { metadata, payment_intent: payment } = about;
    const named = isRecord(metadata) && typeof metadata['order'] === 'string' ? orders.get(metadata['order']) : undefined;
    const mine = named ?? [...orders.values()].find((o) => typeof payment === 'string' && o.payment === payment);
    if (type === 'checkout.session.completed' && mine) {
      mine.payment = payment;
      if (about['payment_status'] === 'paid' || fault === 'completed-is-paid') await deliver(mine);
    }
    if (type === 'checkout.session.async_payment_succeeded' && mine && fault !== 'late-money-lost') await deliver(mine);
    if (type === 'charge.refunded' && fault !== 'refund-unheard') {
      const o = mine ?? (fault === 'refunds-the-newest' ? [...orders.values()].filter((x) => x.status === 'paid').at(-1) : undefined);
      if (o) o.status = 'cancelled';
    }
  }

  async function pageFor(id: string): Promise<unknown> {
    const body = new URLSearchParams({
      mode: 'payment', success_url: 'https://shop.example/thanks', 'metadata[order]': id, 'line_items[0][quantity]': '2',
      'line_items[0][price_data][currency]': 'gbp', 'line_items[0][price_data][unit_amount]': String(fault === 'wrong-price' ? PRICE : PRICE / 2),
    });
    if (fault === 'cards-only') body.set('payment_method_types[0]', 'card');
    const r = await fetch(`${stripe.api ?? ''}/v1/checkout/sessions`,
      { method: 'POST', headers: { authorization: `Bearer ${stripe.key ?? ''}` }, body, signal: AbortSignal.timeout(5000) });
    const made = parseJson(await r.text());
    if (!r.ok || !isRecord(made)) throw new Error(`Stripe answered ${r.status}`);
    return made['url'];
  }

  return createServer((q, r) => {
    const send = (status: number, body: object): void => { r.writeHead(status, { 'content-type': 'application/json' }); r.end(JSON.stringify(body)); };
    const answer = async (): Promise<void> => {
      if (q.method === 'POST' && q.url === '/orders') {
        const o: Order = { id: randomUUID(), status: 'waiting', mailed: false };
        const open = fault === 'open-with-nothing' ? stripe.api === undefined : fault === 'open-without-key' && stripe.key === undefined;
        if (open) { orders.set(o.id, o); await deliver(o); send(201, { id: o.id, total: PRICE }); return; }
        if (stripe.key === undefined) { send(503, { error: 'We cannot take payments now.' }); return; }
        orders.set(o.id, o);
        send(201, { id: o.id, total: PRICE, payUrl: await pageFor(o.id) });
        return;
      }
      if (q.method === 'POST' && q.url === '/hooks/stripe') {
        const body = await text(q);
        if (stripe.secret === undefined || !signed(body, String(q.headers['stripe-signature'] ?? ''))) { send(400, { error: 'Not from Stripe.' }); return; }
        const e = parseJson(body), data = isRecord(e) ? e['data'] : undefined, about = isRecord(data) ? data['object'] : undefined;
        if (isRecord(e) && isRecord(about)) await hear(e['type'], about);
        send(200, {});
        return;
      }
      const o = orders.get(q.url?.split('/')[2] ?? '');
      if (o) send(200, { status: o.status }); else send(404, { error: 'Not found' });
    };
    answer().catch((e: unknown) => { send(500, { error: String(e) }); });
  });
}
