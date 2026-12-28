// find-site: which page of a program does what. Its code names the pages, and somebody who tries them on the running program finds out which is which.
// Agents who were asked to write that down gave up, bent the program to a wrong guess, or put excuses there (S19-059). So what can be tried is not asked.
import { Told } from './lib/drill-cli.ts';
import type { Running } from './lib/drill-cli.ts';
import { program } from './lib/program.ts';
import type { Program, Started } from './lib/program.ts';
import { asksElsewhere, keptIn, mainOf, pagesFor, pagesIn, same, samplesIn, settingsOf, valueFor } from './lib/read-code.ts';
import type { Code, Job, Page } from './lib/read-code.ts';
import { linkFor, listIn, tokenIn, Visitor } from './lib/visitor.ts';
import type { Answer, Ask, Person } from './lib/visitor.ts';
import type { SiteFile } from './sign-in-drill.ts';

const FIRST = 'Lemon-tart 4 breakfast!', SECOND = 'Carrot cake & 7 candles', HOME = 'https://site.example';
const MANY = 60, SAMPLES = 5, LOOKS = 20, LOOK_MS = 50, WAIT_MS = 10_000;
const pause = (ms: number): Promise<void> => new Promise((ok) => { setTimeout(ok, ms); });
const named = ({ method, path }: Page): string => `${method} ${path}`;

const ITS_TIME = 'the program asks its database what time it is, and the drill cannot change what that says';

type Sent = Readonly<Record<string, unknown>>;
/** What programs call the old and the new password. */
interface Names { readonly old: readonly string[]; readonly next: readonly string[] }
const ALL: Names = {
  old: ['old', 'oldPassword', 'old_password', 'current', 'currentPassword', 'current_password'],
  next: ['new', 'newPassword', 'new_password', 'next', 'nextPassword'],
};
const EVERY: Names = { ...ALL, next: [...ALL.next, 'password'] };
/** First one name for each that stands in the code, and only then all of them. A page that got more than its ticket says refused exactly that, and the
 * drill was green. `{ password, newPassword }` has the old one there, and `{ oldPassword, password }` the new one. */
function namesIn(code: Code): readonly Names[] {
  const there = (names: readonly string[]): readonly string[] => {
    const all = names.filter((n) => code.some(([, text]) => new RegExp(`\\b${n}\\b`).test(text))), long = all.filter((n) => /password/i.test(n));
    return long.length > 0 ? long : all;
  };
  const olds = [...there(ALL.old), 'password'], nexts = [...there(ALL.next), 'password'];
  const pairs = olds.flatMap((old) => nexts.filter((n) => n !== old).map((n): Names => ({ old: [old], next: [n] })));
  return [...pairs, EVERY, { ...ALL, old: [...ALL.old, 'password'] }];
}
/** What a page insists on: every name that it also works without is left out. */
async function leastOf(names: Names, works: (names: Names) => Promise<boolean>): Promise<Names> {
  let left = names;
  for (const side of ['old', 'next'] as const) {
    for (const name of names[side]) {
      const fewer = { ...left, [side]: left[side].filter((n) => n !== name) };
      if (left[side].length > 1 && await works(fewer)) left = fewer;
    }
  }
  return left;
}
/** `pair` is what somebody sends who does what this page is for. An agent that was told only what is missing let its page take one more name, and left
 * the real mistake in: so this says what to take out. */
const tooMuch = (page: Page, pair: readonly string[], all: readonly string[]): Told => new Told(
  `${named(page)} refuses ${pair.join(' and ')}: it wants ${all.filter((n) => !pair.includes(n)).join(' and ')} besides`,
  `Let ${named(page)} take ${pair.join(' and ')} and nothing else: that is what somebody sends who calls it. Take the other one out of its code.`,
);
const notPlain = (names: readonly string[]): readonly string[] => names.filter((n) => n !== 'password').slice(0, 1);
const each = (names: readonly string[], value: string): Sent => Object.fromEntries(names.map((n) => [n, value]));
const changing = ({ old, next }: Names, was: string, now: string): Sent => ({ ...each(old, was), ...each(next, now) });
const renewing = (names: readonly string[], token: string, now: string): Sent => ({ token, ...each(names, now) });
/** A page such as /reset/:token has the token in its address. */
const filled = ({ method, path }: Page, token: string): Page => ({ method, path: path.replace(/:\w+/, encodeURIComponent(token)) });
const queried = ({ method, path }: Page, email: string): Page =>
  ({ method, path: `${path}${path.includes('?') ? '&' : '?'}email=${encodeURIComponent(email)}` });

/** What somebody wrote in a test, as a thing. It is only words and numbers (read-code.ts), so loading it runs nothing. */
async function told(object: string | undefined): Promise<Readonly<Record<string, unknown>>> {
  if (object === undefined) return {};
  const loaded: { readonly default: Readonly<Record<string, unknown>> } = await import(`data:text/javascript,export default ${encodeURIComponent(object)}`);
  return loaded.default;
}

type Act = (ask: Ask, who: Person) => Promise<Answer>;
/** One way to do a thing: on a page that was found, or as somebody wrote it down. */
interface Does { readonly act: Act; readonly page?: Page }
interface Ways { readonly first: Does | undefined; readonly every: readonly Does[] }
interface Kept { readonly left: Page; readonly shown: Page; readonly sends: Sent }
/** How everything is done here, as far as it was found. */
interface Way {
  /** The first three were seen to work together, and are not only called that. */
  readonly works?: true;
  readonly signUp?: Does | undefined; readonly signIn?: Does | undefined; readonly whoAmI?: Does | undefined; readonly signOut?: Page | undefined;
  /** `names`: what the page insists on, once it was seen to work. */
  readonly change?: { readonly page: Page; readonly names: Names | undefined } | undefined; readonly forgot?: Page | undefined;
  readonly reset?: { readonly page: Page; readonly names: Names | undefined } | undefined; readonly kept?: Kept | undefined;
}
type Entry = Required<{ readonly [K in 'signUp' | 'signIn' | 'whoAmI']: Does }>;
export type Known = Partial<Pick<SiteFile, 'signUp' | 'signIn' | 'whoAmI'> & Program>;

const DEAD: Answer = { status: 0, ok: false, body: '' };
const shows = ({ ok, body }: Answer, who: Person): boolean => ok && JSON.stringify(body).toLowerCase().includes(who.email);

class Finder {
  private people = 0; private readonly run: Running; private readonly started: Started; private readonly tests: Code; private readonly known: Known;
  private readonly all: readonly Page[]; private readonly names: readonly Names[];
  constructor(run: Running, started: Started, code: Code, tests: Code, known: Known) {
    this.run = run; this.started = started; this.tests = tests; this.known = known; this.all = pagesIn(code); this.names = namesIn(code);
  }

  private visitor(): Visitor {
    this.people += 1;
    return new Visitor({ url: this.run.url, home: HOME, waitMs: WAIT_MS }, `203.0.113.${1 + (this.people % 250)}`);
  }
  private somebody(): Person { this.people += 1; return { email: `bea${this.people}@example.com`, password: FIRST }; }
  /** Does it, and takes a page that never answers for one that says no. */
  private async does({ act }: Does, v: Visitor, who: Person): Promise<Answer> { try { return await act(v.ask, who); } catch { return DEAD; } }
  private asks(page: Page, v: Visitor, body?: unknown): Promise<Answer> {
    return this.does({ act: (ask) => ask(page.method, page.path, body) }, v, { email: '', password: '' });
  }

  /** The ways to do one of the first three things: as somebody wrote it down, or else on each page that could be it. */
  private ways(job: 'signUp' | 'signIn' | 'whoAmI', sends: (who: Person) => Sent | undefined): Ways {
    const act = this.known[job], { likely, others } = pagesFor(job, this.all);
    if (act !== undefined) return { first: { act }, every: [{ act }] };
    const on = (page: Page): Does => ({ page, act: (ask, who) => ask(page.method, page.path, sends(who)) });
    return { first: likely[0] && on(likely[0]), every: [...likely, ...others.slice(0, MANY)].map(on) };
  }

  /** The three that everything else needs, found together: an account is made, it gets in elsewhere, and a page says who that is. */
  private async entry(extra: Sent): Promise<Way> {
    const up = this.ways('signUp', (who) => ({ name: 'Ann', ...extra, ...who })), into = this.ways('signIn', (who) => ({ ...who }));
    const me = this.ways('whoAmI', () => undefined);
    for (const signUp of up.every) {
      if (!(await this.does(signUp, this.visitor(), this.somebody())).ok) continue;
      for (const signIn of into.every.filter((d) => d.page === undefined || d.page !== signUp.page)) {
        // Somebody new for every page: the one before may have made them an account. And a page that lets in who has none makes one, or lets in everybody.
        const who = this.somebody(), v = this.visitor(), none = this.somebody(), w = this.visitor();
        await this.does(signUp, this.visitor(), who);
        if (!(await this.does(signIn, v, who)).ok || v.cookies.size === 0) continue;
        await this.does(signIn, w, none);
        for (const whoAmI of me.every) {
          if (shows(await this.does(whoAmI, v, who), who) && !shows(await this.does(whoAmI, w, none), none)) return { signUp, signIn, whoAmI, works: true };
        }
      }
    }
    return { signUp: up.first, signIn: into.first, whoAmI: me.first };
  }

  private async getsIn({ signIn, whoAmI }: Entry, who: Person, v = this.visitor()): Promise<boolean> {
    await this.does(signIn, v, who);
    return shows(await this.does(whoAmI, v, who), who);
  }
  private async joined(by: Entry): Promise<{ readonly who: Person; readonly v: Visitor }> {
    const who = this.somebody(), v = this.visitor();
    await this.does(by.signUp, v, who);
    if (!shows(await this.does(by.whoAmI, v, who), who)) await this.does(by.signIn, v, who);
    return { who, v };
  }

  /** The first page that really does it. Where one is called that and none does it, the one that is called that: the drill tells what is wrong with it. */
  private async pick(job: Job, used: readonly (Page | undefined)[], does: (p: Page) => Promise<boolean>): Promise<Page | undefined> {
    const { likely, others } = pagesFor(job, this.all.filter((p) => !used.some((u) => u !== undefined && same(u)(p))));
    for (const p of likely.length > 0 ? likely : others.slice(0, MANY)) if (await does(p)) return p;
    return likely[0];
  }

  async find(): Promise<Way> {
    const way = await this.entry(await told(samplesIn(this.tests, true)[0])), { signUp, signIn, whoAmI } = way;
    if (signUp === undefined || signIn === undefined || whoAmI === undefined) return way;
    const by: Entry = { signUp, signIn, whoAmI }, used: (Page | undefined)[] = [signUp.page, signIn.page, whoAmI.page];
    if (!(await this.getsIn(by, (await this.joined(by)).who))) return way;
    const next = async (job: Job, does: (p: Page) => Promise<boolean>): Promise<Page | undefined> => {
      const p = await this.pick(job, used, does);
      used.push(p);
      return p;
    };
    const signOut = await next('signOut', async (p) => {
      const { who, v } = await this.joined(by);
      await this.asks(p, v);
      return !shows(await this.does(whoAmI, v, who), who) && await this.getsIn(by, who);
    });
    const forgot = await next('forgot', async (p) => (await this.link(p, (await this.joined(by)).who)) !== undefined);
    let owner: Person | undefined, resets: Names | undefined, changes: Names | undefined;
    const renews = (p: Page) => async (names: Names): Promise<boolean> => {
      const { who } = await this.joined(by), link = forgot && await this.link(forgot, who), renewed = { ...who, password: SECOND };
      if (link === undefined) return false;
      await this.asks(filled(p, tokenIn(link)), this.visitor(), renewing(names.next, tokenIn(link), SECOND));
      if (!(await this.getsIn(by, renewed))) return false;
      owner = renewed;
      return true;
    };
    const reset = forgot && await next('reset', async (p) => {
      // The old one is not asked for here, so names that differ only in that are the same.
      const nexts = this.names.map(({ next: names }) => names.join()), once = this.names.filter((_, i) => nexts.indexOf(nexts[i] ?? '') === i);
      for (const names of once) if (await renews(p)(names)) { resets = await leastOf({ old: [], next: names.next }, renews(p)); return true; }
      return false;
    });
    const changed = (p: Page) => async (names: Names): Promise<boolean> => {
      const { who, v } = await this.joined(by);
      await this.asks(p, v, changing(names, FIRST, SECOND));
      return this.getsIn(by, { ...who, password: SECOND });
    };
    const change = await next('change', async (p) => {
      for (const names of this.names) if (await changed(p)(names)) { changes = await leastOf(names, changed(p)); return true; }
      return false;
    });
    const kept = await this.left(by, owner ?? (await this.joined(by)).who, used);
    return { ...way, signOut, forgot, reset: reset && { page: reset, names: resets }, change: change && { page: change, names: changes }, kept };
  }

  /** Asks for a link and looks whether it comes. */
  private async link(page: Page, who: Person): Promise<string | undefined> {
    if (!(await this.asks(page, this.visitor(), { email: who.email })).ok) return undefined;
    for (let i = 0; i < LOOKS; i++) {
      const link = linkFor(this.started.mails(), who.email);
      if (link !== undefined) return link;
      await pause(LOOK_MS);
    }
    return undefined;
  }

  /** Where a visitor leaves something under an address: whoever has proven that it is theirs is shown one more, and a stranger is not. */
  private async left(by: Entry, owner: Person, used: readonly (Page | undefined)[]): Promise<Kept | undefined> {
    const free = this.all.filter((p) => !p.path.includes(':') && !used.some((u) => u !== undefined && same(u)(p))), byName = keptIn(free);
    const lists = free.filter((p) => p.method === 'GET').slice(0, MANY), v = this.visitor(), stranger = this.visitor(), samples = samplesIn(this.tests, false);
    const tries: readonly (string | undefined)[] = samples.length > 0 ? samples.slice(0, SAMPLES) : [undefined];
    const count = async (who: Visitor, page: Page): Promise<number> => {
      const { ok, body } = await this.asks(page, who);
      return ok ? listIn(body)?.length ?? 0 : 0;
    };
    await this.does(by.signIn, v, owner);
    for (const object of tries) {
      const sends = await told(object);
      for (const left of free.filter((p) => p.method === 'POST').slice(0, MANY)) {
        const before = new Map<Page, readonly [number, number]>();
        for (const l of lists) before.set(l, [await count(v, l), await count(stranger, l)]);
        if (!(await this.asks(left, this.visitor(), { name: 'Ann', ...sends, email: owner.email })).ok) continue;
        for (const shown of lists) {
          const [vBefore, sBefore] = before.get(shown) ?? [0, 0];
          if (await count(v, shown) > vBefore && await count(stranger, shown) === sBefore) return { left, shown, sends };
          if (sBefore === 0 && await count(stranger, queried(shown, owner.email)) > 0) return { left, shown, sends };
        }
        // It was left, and its owner is not shown it: then the names say where it should be, unless that page is for everybody.
        if (byName !== undefined && same(byName.left)(left) && await count(stranger, byName.shown) === 0) return { ...byName, sends };
      }
    }
    // Nothing could be left: then the drill has to be told how.
    return byName === undefined || await count(stranger, byName.shown) > 0 ? undefined : { ...byName, sends: await told(samples[0]) };
  }
}

export interface FoundSite {
  readonly site: SiteFile;
  /** The pages it uses, in words. */
  readonly pages: string;
  /** Whether somebody was seen to make an account and to get in with it. */
  readonly able: boolean;
}

/** The site of a repo, found by trying. `known` is what somebody wrote down about it: the rest is found with that. */
export async function findSite(code: Code, tests: Code, start: string | undefined, root: string, known: Known = {}): Promise<FoundSite> {
  const names = settingsOf(code), sends = pagesIn(code).filter((p) => p.method !== 'GET').map(named).join(', ');
  const how: Program = {
    start: known.start ?? start ?? mainOf(code) ?? 'npm start',
    settings: known.settings ?? ((here) => Object.fromEntries(names.flatMap((n) => { const v = valueFor(n, here); return v === null ? [] : [[n, v]]; }))),
  };
  const started = program(how, root, HOME);
  let way: Way;
  try { way = await new Finder(await started.start(), started, code, tests, known).find(); } finally { started.close(); }
  const nothing = (what: string) => (): Promise<never> =>
    Promise.reject(new Error(`no page was found that ${what}. The code has ${sends === '' ? 'no page that takes anything' : sends}`));
  const to = (ask: Ask, { method, path }: Page, body?: unknown): Promise<Answer> => ask(method, path, body), { signOut, change, forgot, reset, kept } = way;
  const site: SiteFile = {
    ...how, signUp: way.signUp?.act ?? nothing('makes an account'), signIn: way.signIn?.act ?? nothing('signs in'),
    signOut: signOut === undefined ? nothing('signs out') : (ask) => to(ask, signOut),
    whoAmI: way.whoAmI === undefined ? nothing('says who is signed in') : (ask) => way.whoAmI?.act(ask, { email: '', password: '' }) ?? Promise.resolve(DEAD),
    ...(change && { change: (ask, old, password) => {
      const { page } = change, wants = change.names ?? EVERY, all = [...wants.old, ...wants.next];
      if (change.names !== undefined && all.length > 2) return Promise.reject(tooMuch(page, [...notPlain(wants.old), ...notPlain(wants.next)], all));
      return to(ask, page, changing(wants, old, password));
    } }),
    ...(forgot && { forgot: {
      ask: (ask, email) => to(ask, forgot, { email }),
      use: reset === undefined ? nothing('takes the link and a new password')
        : (ask, token, password) => {
          const { page } = reset, { next } = reset.names ?? EVERY;
          if (reset.names !== undefined && next.length > 1) return Promise.reject(tooMuch(page, ['token', ...notPlain(next)], ['token', ...next]));
          return to(ask, filled(page, token), renewing(next, token, password));
        },
    } }),
    ...(kept && { kept: { make: (ask, email) => to(ask, kept.left, { name: 'Ann', ...kept.sends, email }), list: (ask) => to(ask, kept.shown) } }),
    elsewhere: {
      ...(change === undefined && { change: 'the code names no page for it' }), ...(forgot === undefined && { forgot: 'the code names no page for it' }),
      ...(kept === undefined && { kept: 'no page was found where a visitor leaves something that somebody signed in is shown' }),
      ...(asksElsewhere(code) && { 'an old link': ITS_TIME, 'how long': ITS_TIME }),
    },
  };
  const sent = (all: readonly string[]): string => (all.length === 0 ? '' : ` with ${all.join(' and ')}`);
  const uses: readonly (readonly [Page | undefined, string])[] = [
    [way.signUp?.page, 'makes an account'], [way.signIn?.page, 'signs in'], [signOut, 'signs out'], [way.whoAmI?.page, 'says who is signed in'],
    [change?.page, `changes the password${sent([...change?.names?.old ?? [], ...change?.names?.next ?? []])}`],
    [forgot, 'mails a link'], [reset?.page, `takes the link${sent(reset?.names?.next ?? [])}`], [kept?.left, 'takes something from a visitor'],
    [kept?.shown, 'shows it to them'],
  ];
  return { site, pages: uses.flatMap(([p, what]) => (p === undefined ? [] : [`${named(p)} ${what}`])).join(', '), able: way.works === true };
}
