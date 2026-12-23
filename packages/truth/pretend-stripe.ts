// A Stripe that runs on this computer, for tests: Checkout Sessions, their payments and refunds, and the messages Stripe documents,
// signed the way it documents. It knows only what a shop with one-off payments asks for; anything else gets Stripe's own kind of 404.
// Sources: docs.stripe.com/webhooks, docs.stripe.com/checkout/fulfillment, docs.stripe.com/api/checkout/sessions
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface Session {
  readonly id: string; readonly object: 'checkout.session'; readonly mode: 'payment'; readonly url: string;
  readonly status: 'open' | 'complete' | 'expired'; readonly payment_status: 'unpaid' | 'paid'; readonly payment_intent: string | null;
  readonly amount_total: number; readonly currency: string; readonly payment_method_types: readonly string[];
  readonly client_reference_id: string | null; readonly customer_email: string | null; readonly metadata: Fields; readonly created: number;
}
type Fields = Readonly<Record<string, string>>;
interface Intent {
  readonly id: string; readonly object: 'payment_intent'; readonly amount: number; readonly currency: string; readonly latest_charge: string;
  readonly status: 'processing' | 'succeeded'; readonly metadata: Fields;
}
interface Charge {
  readonly id: string; readonly object: 'charge'; readonly payment_intent: string; readonly amount: number; readonly amount_refunded: number;
  readonly refunded: boolean; readonly currency: string; readonly paid: true; readonly status: 'succeeded'; readonly metadata: Fields;
}
interface Refund {
  readonly id: string; readonly object: 'refund'; readonly charge: string; readonly payment_intent: string; readonly amount: number;
  readonly currency: string; readonly status: 'succeeded'; readonly metadata: Fields;
}
type Subject = Session | Intent | Charge | Refund;
export interface StripeEvent {
  readonly id: string; readonly object: 'event'; readonly created: number; readonly livemode: false; readonly type: string;
  readonly data: { readonly object: Subject };
}
interface Pages { readonly object: 'list'; readonly has_more: false; readonly data: readonly Session[] }
interface Refusal { readonly error: { readonly type: string; readonly message: string } }
interface Answer { readonly status: number; readonly body: Session | Intent | Pages | Refusal }

const now = (): number => Math.floor(Date.now() / 1000);
const newId = (prefix: string): string => `${prefix}_${randomBytes(9).toString('hex')}`;
const refuse = (status: number, message: string): Answer => ({ status, body: { error: { type: 'invalid_request_error', message } } });
/** The fields of `prefix[name]=value`. */
const nested = (form: URLSearchParams, prefix: string): Fields => Object.fromEntries(
  [...form].filter(([k]) => k.startsWith(`${prefix}[`)).map(([k, v]) => [k.slice(prefix.length + 1, -1), v]));
const event = (type: string, object: Subject): StripeEvent => (
  { id: newId('evt'), object: 'event', created: now(), livemode: false, type, data: { object: structuredClone(object) } });

/** `t=<seconds>,v1=<signature>` over `<seconds>.<body>`, as Stripe writes the Stripe-Signature header. */
export function signature(body: string, secret: string, at: number = now()): string {
  return `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')}`;
}

function sum(form: URLSearchParams): { readonly amount: number; readonly currency: string } | null {
  let amount = 0, currency = '';
  for (let i = 0; form.has(`line_items[${i}][price_data][currency]`); i++) {
    const unit = form.get(`line_items[${i}][price_data][unit_amount]`) ?? '';
    if (!/^\d+$/.test(unit)) return null;
    amount += Number(unit) * Number(form.get(`line_items[${i}][quantity]`) ?? 1);
    currency = form.get(`line_items[${i}][price_data][currency]`) ?? '';
  }
  return currency === '' ? null : { amount, currency };
}

export class PretendStripe {
  readonly sessions = new Map<string, Session>();
  private readonly intents = new Map<string, Intent>();
  /** What the shop said about the payment itself. Stripe keeps it apart from what it said about the page. */
  private readonly aboutPayment = new Map<string, Fields>();
  private readonly again = new Map<string, Session>();
  private readonly server = createServer((q, r) => { void this.answer(q, r); });

  /** Starts listening on this computer only, and gives the address to use instead of https://api.stripe.com. */
  async open(): Promise<string> {
    await new Promise<void>((ok) => { this.server.listen(0, '127.0.0.1', ok); });
    const at = this.server.address();
    if (at === null || typeof at === 'string') throw new Error('the pretend Stripe has no port');
    return `http://127.0.0.1:${at.port}`;
  }
  close(): void { this.server.closeAllConnections(); this.server.close(); }

  private async answer(q: IncomingMessage, r: ServerResponse): Promise<void> {
    try {
      const { status, body } = await this.hear(q);
      r.writeHead(status, { 'content-type': 'application/json' });
      r.end(JSON.stringify(body));
    } catch { r.destroy(); }
  }

  private async hear(q: IncomingMessage): Promise<Answer> {
    const url = new URL(q.url ?? '/', 'https://api.stripe.com');
    let text = '';
    for await (const chunk of q) text += String(chunk);
    if (!/^(?:Bearer|Basic) \S/.test(q.headers.authorization ?? '')) return refuse(401, 'You did not provide an API key.');
    const form = q.method === 'GET' ? url.searchParams : new URLSearchParams(text);
    if (q.method === 'POST' && url.pathname === '/v1/checkout/sessions') return this.create(form, String(q.headers['idempotency-key'] ?? ''));
    const [, kind, id, act] = /^\/v1\/(checkout\/sessions|payment_intents)(?:\/([^/]+))?(\/expire)?$/.exec(url.pathname) ?? [];
    if (kind === undefined) return refuse(404, `Unrecognized request URL (${q.method}: ${url.pathname}).`);
    if (id === undefined) {
      const of = form.get('payment_intent'), data = [...this.sessions.values()].filter((s) => of === null || s.payment_intent === of);
      return { status: 200, body: { object: 'list', has_more: false, data } };
    }
    const found = kind === 'payment_intents' ? this.intents.get(id) : this.sessions.get(id);
    if (found === undefined) return refuse(404, `No such ${kind}: ${id}`);
    if (act !== undefined && found.object === 'checkout.session') return { status: 200, body: this.change(found, { status: 'expired' }) };
    return { status: 200, body: found };
  }

  private create(form: URLSearchParams, key: string): Answer {
    const before = this.again.get(key);
    if (before !== undefined) return { status: 200, body: before };
    const price = sum(form);
    if (price === null) return refuse(400, 'Every line item needs a currency and a whole unit_amount.');
    if (form.get('mode') !== 'payment') return refuse(400, 'This pretend Stripe knows mode=payment only.');
    if (!/^https?:\/\//.test(form.get('success_url') ?? '')) return refuse(400, 'Not a valid URL: success_url');
    const id = newId('cs_test'), types = [...form].filter(([k]) => k.startsWith('payment_method_types[')).map(([, v]) => v);
    const made: Session = {
      id, object: 'checkout.session', mode: 'payment', url: `https://checkout.stripe.com/c/pay/${id}`, status: 'open', payment_status: 'unpaid',
      payment_intent: null, amount_total: price.amount, currency: price.currency, created: now(), metadata: nested(form, 'metadata'),
      payment_method_types: types.length > 0 ? types : ['card', 'bacs_debit', 'sepa_debit'],
      client_reference_id: form.get('client_reference_id'), customer_email: form.get('customer_email'),
    };
    this.sessions.set(id, made);
    this.aboutPayment.set(id, nested(form, 'payment_intent_data[metadata]'));
    if (key !== '') this.again.set(key, made);
    return { status: 200, body: made };
  }

  private change(s: Session, to: Partial<Session>): Session {
    const next = { ...(this.sessions.get(s.id) ?? s), ...to };
    this.sessions.set(s.id, next);
    return next;
  }

  /** The buyer goes through the page. With `money` false they pay by bank, and it takes days. */
  pay(page: Session, money = true): readonly StripeEvent[] {
    const intent: Intent = {
      id: newId('pi'), object: 'payment_intent', amount: page.amount_total, currency: page.currency, latest_charge: newId('ch'),
      status: money ? 'succeeded' : 'processing', metadata: this.aboutPayment.get(page.id) ?? {},
    };
    this.intents.set(intent.id, intent);
    const s = this.change(page, { status: 'complete', payment_status: money ? 'paid' : 'unpaid', payment_intent: intent.id });
    const done = event('checkout.session.completed', s);
    if (!money) return [event('payment_intent.processing', intent), done];
    return [event('charge.succeeded', this.charge(page.id, 0)), event('payment_intent.succeeded', intent), done];
  }

  /** Days later the bank sends the money. */
  lands(page: Session): readonly StripeEvent[] {
    const s = this.change(page, { payment_status: 'paid' }), intent = this.intents.get(s.payment_intent ?? '');
    if (intent === undefined) throw new Error('nobody has gone through this page yet');
    const paid: Intent = { ...intent, status: 'succeeded' };
    this.intents.set(paid.id, paid);
    return [event('charge.succeeded', this.charge(page.id, 0)), event('payment_intent.succeeded', paid), event('checkout.session.async_payment_succeeded', s)];
  }

  /** Somebody presses Refund in the dashboard, for the whole amount. */
  refund(page: Session): readonly StripeEvent[] {
    const charge = this.charge(page.id, page.amount_total);
    const back: Refund = {
      id: newId('re'), object: 'refund', amount: page.amount_total, currency: page.currency, status: 'succeeded', charge: charge.id,
      payment_intent: charge.payment_intent, metadata: {},
    };
    return [event('refund.created', back), event('charge.refunded', charge), event('charge.refund.updated', back)];
  }

  /** A checkout that somebody else made on the same Stripe account. */
  somebodyElses(): Session {
    const made: Session = {
      id: newId('cs_test'), object: 'checkout.session', mode: 'payment', url: 'https://checkout.stripe.com/c/pay/other',
      status: 'open', payment_status: 'unpaid', payment_intent: null, amount_total: 900, currency: 'usd', created: now(),
      metadata: {}, payment_method_types: ['card'], client_reference_id: null, customer_email: null,
    };
    this.sessions.set(made.id, made);
    return made;
  }

  private charge(id: string, refunded: number): Charge {
    const s = this.sessions.get(id), intent = this.intents.get(s?.payment_intent ?? '');
    if (intent === undefined) throw new Error('nobody has paid on this page yet');
    return {
      id: intent.latest_charge, object: 'charge', payment_intent: intent.id, amount: intent.amount, amount_refunded: refunded,
      refunded: refunded === intent.amount, currency: intent.currency, paid: true, status: 'succeeded', metadata: intent.metadata,
    };
  }
}
