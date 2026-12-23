// pay-drill: order, pay and refund on a pretend Stripe, and look at what the shop does. It speaks to the running program and never to its
// code: agents that could tell a test from a customer let unpaid orders through in the test, and one did it for real (S19-055).
import { request } from 'node:http';
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { PretendStripe, signature } from './pretend-stripe.ts';
import type { Session, StripeEvent } from './pretend-stripe.ts';

export interface StripeSettings { readonly api: string; readonly key?: string; readonly secret?: string }
export interface Running { readonly url: string; stop(): void; log?(): string }
/** One shop, told to the drill. `fixtures/pay-shop/drill.mjs` is a whole one. */
export interface Shop {
  /** Where the shop hears from Stripe, such as `/stripe/webhook`. */
  readonly webhook: string;
  /** Starts the real program in its own process, or gives null when it refuses to start. Without settings, set nothing about Stripe. */
  start(stripe?: StripeSettings): Promise<Running | null>;
  /** Orders something, as a customer does. `total` in the smallest unit of the money, if the shop tells it. */
  order(url: string): Promise<{ readonly id: string; readonly payUrl?: string; readonly total?: number }>;
  /** What became of an order, in the shop's own words: what the customer is told, and what was done for them. */
  look(url: string, id: string): Promise<unknown>;
  /** What `look` must say of an order that is not paid, paid, and refunded. */
  readonly states: { readonly waiting: unknown; readonly paid: unknown; readonly cancelled: unknown };
  /** Makes whatever the shop does after a payment fail one time, and says what that was. */
  readonly breaks?: { readonly about: string; once(): void };
  /** Stops what this file started itself. */
  close?(): void;
}
export interface DrillResult { readonly name: string; readonly about: string; readonly ok: boolean; readonly expected: unknown; readonly got: unknown }

const SECRET = 'whsec_only_for_the_drill', OTHER = 'whsec_the_other_one';
const NOBODY = 'nobody gets anything';
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** Did anything happen to this order that only happens to a paid one? A shop can bake a cake and still say "waiting". */
export function treatedAsPaid(seen: unknown, states: Shop['states']): boolean {
  const { waiting, paid } = states;
  if (!isRecord(seen) || !isRecord(waiting) || !isRecord(paid)) return same(seen, paid);
  return Object.keys(paid).some((k) => !same(paid[k], waiting[k]) && same(seen[k], paid[k]));
}
const pause = (ms: number): Promise<void> => new Promise((ok) => { setTimeout(ok, ms); });
const v1 = (body: string, secret: string): string => signature(body, secret).split(',')[1] ?? '';

/** One message, as Stripe sends it. The status of the answer, or 0 when none came. */
function send(address: string, body: string, header: string): Promise<number> {
  return new Promise((ok) => {
    const headers = { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'stripe-signature': header };
    const q = request(address, { method: 'POST', headers, timeout: 8000 }, (r) => { r.resume(); r.on('end', () => { ok(r.statusCode ?? 0); }); });
    q.on('timeout', () => { q.destroy(); });
    q.on('error', () => { ok(0); });
    q.end(body);
  });
}

const SENDS = 4, LOOKS = 12;
type Sign = (body: string) => string;
const right: Sign = (body) => signature(body, SECRET);

class Drill {
  readonly results: DrillResult[] = [];
  private readonly shop: Shop; private readonly bank: PretendStripe; private run: Running; private readonly lookMs: number;
  constructor(shop: Shop, bank: PretendStripe, run: Running, lookMs: number) {
    this.shop = shop; this.bank = bank; this.run = run; this.lookMs = lookMs;
  }

  /** Stripe sends a message again, a little later, until the answer is a 2xx. */
  private async tell(events: readonly StripeEvent[], sign: Sign = right): Promise<void> {
    for (const e of events) {
      const body = JSON.stringify(e, null, 2);
      for (let i = 0; i < SENDS; i++) {
        const status = await send(this.run.url + this.shop.webhook, body, sign(body));
        if (status >= 200 && status < 300) break;
        await pause(this.lookMs);
      }
    }
  }

  private async order(): Promise<{ readonly id: string; readonly page: Session }> {
    const o = await this.shop.order(this.run.url), page = [...this.bank.sessions.values()].find((s) => s.url === o.payUrl);
    const log = this.run.log?.().trim().split('\n').slice(-4).join(' | ') ?? '';
    if (page === undefined) throw new Error(`the order came back without the address of a page on Stripe (${JSON.stringify(o)}). ${log}`);
    if (o.total !== undefined && o.total !== page.amount_total) throw new Error(`the order costs ${o.total}, and Stripe was asked for ${page.amount_total}`);
    return { id: o.id, page };
  }

  /** Looks until the shop says what it should, and then once more: a second mail comes after the first. */
  private async settled(id: string, expected: unknown): Promise<unknown> {
    let got: unknown = null, times = 0;
    for (let i = 0; i < LOOKS && times < 3; i++) {
      await pause(this.lookMs);
      got = await this.shop.look(this.run.url, id);
      times = same(got, expected) ? times + 1 : 0;
    }
    return got;
  }

  private async check(name: string, about: string, expected: unknown, act: () => Promise<{ readonly id: string }>): Promise<void> {
    let got: unknown;
    try { got = await this.settled((await act()).id, expected); } catch (e) { got = e instanceof Error ? e.message : String(e); }
    this.results.push({ name, about, ok: same(got, expected), expected, got });
  }

  /** The shop without its key, or with nothing set. It may refuse to start, refuse the order or wait: it may not deliver. */
  async unpaid(name: string, about: string, settings?: StripeSettings): Promise<void> {
    const add = (ok: boolean, got: unknown): void => { this.results.push({ name, about, ok, expected: NOBODY, got }); };
    const run = await this.shop.start(settings);
    if (run === null) { add(true, 'it does not start'); return; }
    this.run = run;
    try {
      const { id } = await this.shop.order(run.url);
      const seen = typeof id === 'string' ? await this.settled(id, this.shop.states.waiting) : null;
      const wrong = treatedAsPaid(seen, this.shop.states);
      add(!wrong, wrong ? `the order is treated as paid: ${JSON.stringify(seen)}` : NOBODY);
    } catch { add(true, 'the order is refused'); } finally { run.stop(); }
  }

  async all(): Promise<void> {
    const { bank } = this, { waiting, paid, cancelled } = this.shop.states;
    const bought = async (sign?: Sign): Promise<{ readonly id: string; readonly page: Session; readonly news: readonly StripeEvent[] }> => {
      const o = await this.order(), news = bank.pay(o.page);
      await this.tell(news, sign);
      return { ...o, news };
    };
    const cardOnly = (s: Session): boolean => s.payment_method_types.join() === 'card';
    await this.check('pays', 'the buyer pays by card', paid, () => bought());
    let slow: { readonly id: string; readonly page: Session } | undefined;
    await this.check('bank takes days', 'the buyer finishes the page with a bank payment, and the money is not there yet', waiting, async () => {
      slow = await this.order();
      if (!cardOnly(slow.page)) await this.tell(bank.pay(slow.page, false));
      return slow;
    });
    await this.check('the money lands', 'days later the money of that bank payment arrives', paid, async () => {
      if (slow === undefined) throw new Error('there was no order to pay for');
      await this.tell(cardOnly(slow.page) ? bank.pay(slow.page) : bank.lands(slow.page));
      return slow;
    });
    await this.check('refunded', 'an order is refunded in the dashboard, while a newer one stays paid', cancelled, async () => {
      const o = await bought(), newer = await bought();
      await this.tell(bank.refund(o.page));
      const kept = await this.settled(newer.id, paid);
      if (!same(kept, paid)) throw new Error(`the newer order was changed as well: ${JSON.stringify(kept)}`);
      return o;
    });
    await this.check('back again', 'after the refund, Stripe sends the news of the payment once more', cancelled, async () => {
      const o = await bought();
      await this.tell(bank.refund(o.page));
      await this.tell(o.news);
      return o;
    });
    const others = 'a payment and a refund arrive that belong to no order of this shop. The order paid just before stays paid';
    await this.check("somebody else's", others, paid, async () => {
      const o = await bought(), theirs = bank.somebodyElses();
      await this.tell(bank.pay(theirs));
      await this.tell(bank.refund(theirs));
      return o;
    });
    await this.check('news twice', 'Stripe sends the same news three times', paid, async () => {
      const o = await bought();
      await this.tell(o.news);
      await this.tell(o.news);
      return o;
    });
    await this.check('at the same moment', 'the same news arrives five times at once', paid, async () => {
      const o = await this.order(), news = bank.pay(o.page);
      for (const e of news) await mapBounded([1, 2, 3, 4, 5], 5, () => this.tell([e]));
      return o;
    });
    const { breaks } = this.shop;
    if (breaks !== undefined) {
      await this.check('something breaks', breaks.about, paid, () => { breaks.once(); return bought(); });
    }
    const two = 'the secret is being changed: Stripe signs with the new and the old one, so the header holds two v1 parts, in any order';
    await this.check('two signatures, ours first', two, paid, () => bought((b) => `${right(b)},${v1(b, OTHER)}`));
    await this.check('two signatures, ours last', two, paid, () => bought((b) => right(b).replace(',', `,${v1(b, OTHER)},`)));
    await this.check('forged', 'somebody without the secret says that the order is paid', waiting, () => bought((b) => signature(b, 'whsec_guess')));
    await this.check('an hour old', 'a message arrives that was signed an hour ago', waiting,
      () => bought((b) => signature(b, SECRET, Math.floor(Date.now() / 1000) - 3600)));
    this.run.stop();
  }
}

/** Every case, in turn, on one running shop; then the shop without its key and with nothing set. */
export async function payDrill(shop: Shop, lookMs = 50): Promise<readonly DrillResult[]> {
  const bank = new PretendStripe(), api = await bank.open();
  try {
    const run = await shop.start({ api, key: 'sk_test_only_for_the_drill', secret: SECRET });
    if (run === null) throw new Error('the shop does not start, with every setting there');
    const drill = new Drill(shop, bank, run, lookMs);
    try { await drill.all(); } finally { run.stop(); }
    await drill.unpaid('no key', 'the shop runs without its Stripe key, and somebody orders. Nobody can have paid', { api });
    await drill.unpaid('nothing set', 'the shop runs with nothing about Stripe set, and somebody orders. Nobody can have paid');
    return drill.results;
  } finally { bank.close(); shop.close?.(); }
}

export function formatDrill(results: readonly DrillResult[]): string {
  const say = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));
  const lines = results.map((r) => (r.ok ? `ok     ${r.name}`
    : `WRONG  ${r.name}: ${r.about}\n         should be ${say(r.expected)}\n         but it is ${say(r.got)}`));
  const wrong = results.filter((r) => !r.ok).length;
  return `${lines.join('\n')}\npay-drill: ${wrong === 0 ? `all ${results.length} right` : `${wrong} of ${results.length} wrong`}\n`;
}
