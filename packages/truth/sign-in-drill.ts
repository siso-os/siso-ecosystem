// sign-in-drill: sign up, sign out, forget the password, steal a cookie and guess, on the running program, and look at who gets in.
// The cases are OWASP's (ASVS 5.0, chapters 6 and 7) as far as a visitor can see them.
import { createHash } from 'node:crypto';
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { Told } from './lib/drill-cli.ts';
import type { DrillReport, DrillResult, Running } from './lib/drill-cli.ts';
import { OFTEN } from './lib/often.ts';
import { program } from './lib/program.ts';
import type { Program } from './lib/program.ts';
import { daysOf, linkFor, listIn, tokenIn, Visitor } from './lib/visitor.ts';
import type { Answer, Ask, Person, Place } from './lib/visitor.ts';

/** One site, told to the drill. `fixtures/sign-in-site/drill.mjs` is a whole one. What it leaves out is not tried, and the drill says so. */
export interface Site {
  /** Where the site lives for its visitors, such as `https://shop.example`. The drill says it comes from there, and every link must lead there. */
  readonly home: string;
  /** Starts the real program in its own process, or gives null when it does not start. */
  readonly start: () => Promise<Running | null>;
  /** Makes an account for somebody, as they would do it themselves. */
  readonly signUp: (ask: Ask, who: Person) => Promise<Answer>;
  readonly signIn: (ask: Ask, who: Person) => Promise<Answer>;
  readonly signOut: (ask: Ask) => Promise<Answer>;
  /** The page that shows who is signed in. The drill looks for their address in the answer. */
  readonly whoAmI: (ask: Ask) => Promise<Answer>;
  readonly change?: (ask: Ask, old: string, next: string) => Promise<Answer>;
  readonly forgot?: {
    /** The mail with the link is asked for. */
    readonly ask: (ask: Ask, email: string) => Promise<Answer>;
    /** The link out of the mail is used. The drill takes the token out of it. */
    readonly use: (ask: Ask, token: string, password: string, link: string) => Promise<Answer>;
    /** The text of every mail that was sent so far. */
    readonly mails: () => readonly string[];
    /** Whether the mail service takes what it gets, or answers 503. */
    readonly service?: (up: boolean) => void;
  };
  /** Moves the clock of the program. How long somebody stays signed in is read from the cookie. */
  readonly clock?: { readonly set: (days: number) => void };
  /** Something that is kept under an email address, also when nobody has an account with it, such as an order, and the page with a list of
   * them that somebody signed in is shown. */
  readonly kept?: { readonly make: (ask: Ask, email: string) => Promise<Answer>; readonly list: (ask: Ask) => Promise<Answer> };
  /** Everything the program has written down: the bytes of its database. */
  readonly stored?: () => Uint8Array;
  /** Parts this site does not have and cases that something else takes care of, each with the reason: `{ guessing: 'Cloudflare stops it, rule 12' }`. */
  readonly elsewhere?: Readonly<Record<string, string>>;
  /** Where somebody writes down what the drill does not know. */
  readonly file?: string;
  readonly close?: () => void;
}

/** The same site as somebody writes it down: how to start it and how people use it. The drill starts the program and does the rest. */
export interface SiteFile extends Omit<Site, 'home' | 'start' | 'forgot' | 'clock' | 'close'>, Program {
  readonly home?: string;
  readonly forgot?: Omit<NonNullable<Site['forgot']>, 'mails' | 'service'> & Partial<Pick<NonNullable<Site['forgot']>, 'mails'>>;
}

/** The parts of a site, what to call the cases that need them, and how to write them down. */
const PARTS = {
  change: ['changing the password', 'change: (ask, old, password) => ask(…), as somebody does who is signed in'],
  forgot: ['a forgotten password', 'forgot: { ask: (ask, email) => ask(…), use: (ask, token, password) => ask(…) }, the mail and then its link'],
  kept: ["somebody else's address", 'kept: { make: (ask, email) => ask(…), as a visitor without an account leaves something under an address, '
    + 'such as an order, list: (ask) => ask(…), the page that lists them for somebody signed in }'],
  stored: ['how passwords are kept', 'stored: () => the bytes of the database'],
  clock: ['what gets old', 'clock: { set: (days) => moves the clock of the program }'],
} as const;

// WRONG is one that a site would take from somebody who chose it. One with the word `password` in it was refused before anybody counted it as a guess.
const FIRST = 'Lemon-tart 4 breakfast!', SECOND = 'Carrot cake & 7 candles', WRONG = 'Plum pie for 12 guests?';
/** One of seven characters, and some of those that thieves try first (ASVS 5.0, 6.2.1 and 6.2.4). */
const WEAK = ['Tart 4!', ...OFTEN], NAMED = 3;
/** Fifty times in a row somebody asks for a link. Ten mails is already a lot for one person. */
const ASKS = 50, MAILS = 10;
/** Ten thousand characters. The package zxcvbn takes 14 seconds over one thousand. */
const LONG = 'password1 '.repeat(1000);
const GUESSES = 100, LOOKS = 40, WEEK = 7, EVIL = 'thief.example', LAST = 4, AT_ONCE = 10, STILL = 5;
/** No browser keeps a cookie for longer than this many days. */
const LONGEST = 400, SOON = 0.9, LATE = 1.1;
const pause = (ms: number): Promise<void> => new Promise((ok) => { setTimeout(ok, ms); });
const RIGHT = '';
const withEmail = (ask: Ask, email: string): Ask => (method, path, body, more) =>
  ask(method, `${path}${path.includes('?') ? '&' : '?'}email=${encodeURIComponent(email)}`, body, more);
/** The drill cannot see this one, and says so. */
class NotTried extends Error {}

const SIGNED = 'Keep in the database who is signed in', OUT = 'delete every session of this account';
const USED = 'When the link is used, take it away in the same step that sets the password.';
const PROVEN = 'Keep with the account whether its address is proven, and set that when a link out of a mail to it is used: the one for a forgotten '
  + 'password will do';
/** What the program has to do. Told only what was wrong, agents called it a gap that belongs there (S19-059). */
const MEND: Readonly<Record<string, string>> = {
  'signs in': 'Look at what the program answered. A wrong try or two must not shut out the right password.',
  'signed out for real': `${SIGNED}, and delete that when they sign out. Taking the cookie away leaves the copy working.`,
  'the cookie': 'Send it with `Path=/; HttpOnly; Secure; SameSite=Lax`, here as well: the site is on https for its visitors.',
  'one person': 'Write an address in small letters before you keep it and before you look for it.',
  'the same moment': 'Let the database refuse a second account with the same address (UNIQUE), and answer that one as taken.',
  'a weak password': 'Ask for 15 characters or more and nothing else (NIST SP 800-63B). Of the 3000 most used 2 have 15, and 1042 have 8: no list from memory.',
  'a very long password': 'Refuse more than 200 characters before anything else looks at them. Some tools need seconds for each, and all others wait.',
  'the old password': 'Change it only for somebody signed in, and only when the old one they send is right.',
  'a change throws out': `When the password changes, ${OUT} but the one that changed it.`,
  forgotten: 'The new password takes the place of the old one.',
  'a reset throws out': `When the link sets a new password, ${OUT}.`,
  'the link twice': USED,
  'the link leads home': "Begin the link with the site's address from your own settings, never with the Host that was sent.",
  'who has an account': 'Give both the same answer, and send the mail after that: then a mail service that is down changes nothing. Log that it failed.',
  'a flood of mails': 'Count the mails you send to one address and send at most five in an hour. Give the same answer when you send none.',
  "somebody else's address": `${PROVEN}. Until then show only what this account left while signed in, and from then on what was there before as well. `
    + 'So its owner gets everything, and a thief nothing.',
  'asking for another address': 'Sign in first, and read whose it is from the session, never from the address in the URL.',
  'your own address': `${PROVEN}. From then on show what was there before the account.`,
  'how passwords are kept': 'Keep them with scrypt, argon2 or bcrypt, each with a salt of its own.',
  'an old link': 'Keep with the link until when it works, an hour from now, and refuse it after that.',
  'how long': `${SIGNED} and until when, as long as the cookie says, and refuse them after that.`,
  guessing: 'Count the tries for an account from one address, before you look at the password so that a hundred at once are counted too, and answer '
    + '429 from the tenth on, for some minutes.',
  'a made-up address': 'Count by the last address in X-Forwarded-For, which your own server in front wrote. A visitor can write the ones before it.',
  'the owner': "Count for the account together with the visitor's address. Behind a server in front that is the last one in X-Forwarded-For: the connection "
    + 'itself comes from that server for everybody, and then a stranger can keep the owner out all day long.',
  'the neighbour': 'Count for the account that is tried and the address it is tried from, never for everybody.',
};

const SHUT = 'It answered 429, too many tries, to somebody who had not tried before. Count for the account that is tried and the address of the visitor, '
  + 'never for everybody. Behind a server in front, that is the last address in X-Forwarded-For; the connection itself comes from the server in front.';

export const IN = 'getting in';
const GETS_IN = 'Mend the program where it is wrong. Where the drill asks the wrong page or sends the wrong things, let that be';
const SAY = "export default { signUp: (ask, who) => ask('POST', '/join', { mail: who.email, password: who.password }) }, and only what is different";

class Drill {
  readonly results: DrillResult[] = []; readonly notTried: string[] = [];
  /** What the site file does not say yet. It comes last, after what is wrong with the program. */
  private readonly unsaid: DrillResult[] = [];
  private readonly site: Site; private readonly at: Place; private people = 0; private neighbour: Person | undefined; private victim: Person | undefined;
  /** Whether the hundred guesses have begun: until then nobody has tried too often. */
  private guessed = false;
  /** Everything that was asked and answered. */
  private readonly asked: string[] = [];
  private readonly lookMs: number;
  constructor(site: Site, at: Place, lookMs: number) { this.site = site; this.at = at; this.lookMs = lookMs; }

  /** `act` gives nothing when all is well, or what happened instead. */
  private async check(name: string, about: string, expected: string, act: () => Promise<string>): Promise<void> {
    const { [name]: reason } = this.site.elsewhere ?? {};
    if (reason !== undefined) { this.notTried.push(`${name}: ${reason}`); return; }
    const before = this.asked.length;
    let got: string, told: string | undefined;
    try { got = await act(); } catch (e) {
      if (e instanceof NotTried) { this.notTried.push(`${name}: ${e.message}`); return; }
      if (e instanceof Told) told = e.mend;
      got = e instanceof Error ? e.message : String(e);
    }
    const asked = this.asked.slice(before), shut = !this.guessed && asked.some((a) => a.includes(' answers 429 '));
    const mend = told ?? (shut ? SHUT : name === IN ? `${GETS_IN} ${this.says} ${SAY}` : MEND[name]);
    this.results.push(got === RIGHT ? { name, about, ok: true, expected, got: expected }
      : { name, about, ok: false, expected, got, asked: asked.slice(-LAST), ...(mend === undefined ? {} : { mend }) });
  }

  /** A part the site file leaves out needs a reason under `elsewhere`. Left out in silence it is wrong, or nobody would ever hear of it. */
  private lacks(part: keyof typeof PARTS, got = 'left out', asked: readonly string[] = []): void {
    const reason = this.site.elsewhere?.[part], [name, how] = PARTS[part];
    if (reason !== undefined) this.notTried.push(`${name}: ${reason}`);
    else this.unsaid.push({ name, about: 'the drill does not know how, so nobody tried it', ok: false, expected: `${this.says} ${how}`, got, asked });
  }

  private get says(): string { return `said in ${this.site.file ?? 'the site file'}:`; }
  private somebody(): Person { this.people += 1; return { email: `ann${this.people}@example.com`, password: FIRST }; }
  private visitor(host?: string): Visitor { this.people += 1; return new Visitor(this.at, `198.51.100.${1 + (this.people % 250)}`, this.asked, host); }
  private async isIn(v: Visitor, who: Person): Promise<boolean> {
    const { ok, body } = await this.site.whoAmI(v.ask);
    return ok && (typeof body === 'string' ? body : JSON.stringify(body)).toLowerCase().includes(who.email.toLowerCase());
  }
  /** Whether these two get somebody in, tried from a fresh browser. */
  private async getsIn(who: Person, v = this.visitor()): Promise<boolean> { await this.site.signIn(v.ask, who); return this.isIn(v, who); }
  private async joined(): Promise<{ readonly who: Person; readonly v: Visitor }> {
    const who = this.somebody(), v = this.visitor();
    await this.site.signUp(v.ask, who);
    if (!(await this.isIn(v, who)) && !(await this.getsIn(who, v))) throw new Error('they are not signed in');
    return { who, v };
  }

  /** Leaves something under an address, as a visitor without an account. */
  private async leaves(kept: NonNullable<Site['kept']>, email: string): Promise<void> {
    const v = this.visitor();
    if (!(await kept.make(v.ask, email)).ok) throw new Error('nothing was left there. Complete what `kept.make` sends');
  }
  /** How many things somebody is shown. A page that is refused shows none. */
  private async shown(kept: NonNullable<Site['kept']>, v: Visitor, email?: string): Promise<number> {
    const { ok, body } = await kept.list(email === undefined ? v.ask : withEmail(v.ask, email)), list = listIn(body);
    if (ok && list === undefined) throw new Error('what they are shown is no list');
    return ok && list !== undefined ? list.length : 0;
  }

  private async link(forgot: NonNullable<Site['forgot']>, who: Person, v = this.visitor()): Promise<string> {
    const before = forgot.mails().length;
    await forgot.ask(v.ask, who.email);
    for (let i = 0; i < LOOKS; i++) {
      const found = linkFor(forgot.mails().slice(before), who.email);
      if (found !== undefined) return found;
      await pause(this.lookMs);
    }
    throw new Error(`no mail to them with a link came, and ${forgot.mails().length - before} others`);
  }

  /** A number once it has stopped changing: mails are still on their way after the answer. */
  private async settled(count: () => number): Promise<number> {
    const seen: number[] = [];
    while (seen.length < LOOKS && (seen.length < STILL || new Set(seen.slice(-STILL)).size > 1)) { seen.push(count()); await pause(this.lookMs); }
    return count();
  }

  /** Asks for a link and sets the second password with it. */
  private async renew(forgot: NonNullable<Site['forgot']>, who: Person): Promise<string> {
    const link = await this.link(forgot, who), v = this.visitor();
    await forgot.use(v.ask, tokenIn(link), SECOND, link);
    if (!(await this.getsIn({ ...who, password: SECOND }))) throw new Error('the password set with the link does not get in');
    return link;
  }

  private async sessions(): Promise<void> {
    const { site } = this;
    await this.check('signs in', 'somebody makes an account, signs out and signs in again', 'only the right password gets in', async () => {
      const { who, v } = await this.joined();
      await site.signOut(v.ask);
      if (await this.isIn(v, who)) return 'still signed in after signing out';
      if (await this.getsIn({ ...who, password: WRONG }, v)) return 'a wrong password gets in';
      if (await this.getsIn(this.somebody())) return 'somebody without an account gets in';
      return await this.getsIn(who, v) ? RIGHT : 'the right password does not get in';
    });
    await this.check('signed out for real', 'a thief has a copy of the cookie, and its owner signs out', 'the copy is worth nothing', async () => {
      const { who, v } = await this.joined(), thief = this.visitor();
      for (const [k, x] of v.cookies) thief.cookies.set(k, x);
      if (!(await this.isIn(thief, who))) return 'the drill could not copy the cookie: does the site keep people signed in with one?';
      await site.signOut(v.ask);
      return await this.isIn(thief, who) ? 'the copy still gets in' : RIGHT;
    });
    await this.check('the cookie', 'somebody signs in', 'the cookie is HttpOnly, Secure, and SameSite Lax or Strict', async () => {
      const { v } = await this.joined(), line = v.lines.at(-1) ?? '';
      const wanted = { HttpOnly: /;\s*HttpOnly/i, Secure: /;\s*Secure/i, SameSite: /;\s*SameSite=(?:Lax|Strict)/i };
      const missing = Object.entries(wanted).filter(([, r]) => !r.test(line)).map(([k]) => k);
      return missing.length === 0 ? RIGHT : `without ${missing.join(', ')}`;
    });
    await this.check('one person', 'an account is made with Ann@, and somebody comes with ann@', 'they are the same person', async () => {
      const who = this.somebody(), big = { ...who, email: who.email.replace('ann', 'Ann') };
      await site.signUp(this.visitor().ask, big);
      const again = this.visitor();
      await site.signUp(again.ask, { ...who, password: SECOND });
      if (await this.getsIn({ ...who, password: SECOND })) return 'there are two accounts';
      return await this.getsIn(who) ? RIGHT : 'ann@ does not get in to the account of Ann@';
    });
    const crowd = 'five sign-ups arrive at once with one address, each with its own password';
    await this.check('the same moment', crowd, 'one account, with one password', async () => {
      const who = this.somebody(), all = [1, 2, 3, 4, 5].map((n) => ({ ...who, password: `${FIRST} ${n}` }));
      const five = await mapBounded(all, 5, async (p) => { const v = this.visitor(); await site.signUp(v.ask, p); return { p, v }; });
      // Signed in or able to: an account that nobody finds by its password is still a second one.
      const got = (await mapBounded(five, 5, async ({ p, v }) => (await this.isIn(v, p)) || await this.getsIn(p))).filter(Boolean).length;
      return got === 1 ? RIGHT : got === 0 ? 'none of the five gets in' : 'more than one of the five gets in';
    });
  }

  /** Last of all: a site that locks everybody out would fail every case after it. */
  private async guessing(): Promise<void> {
    const about = `${GUESSES} wrong passwords for one account come from one address, all at once`;
    const guess = async (lies: boolean): Promise<boolean> => {
      const { who } = await this.joined(), thief = this.visitor(), tries = Array.from({ length: GUESSES }, (_, i) => ({ ...who, password: `${WRONG} ${i}` }));
      this.neighbour = (await this.joined()).who;
      this.victim = who;
      thief.lies = lies;
      // All at once, as a thief does: whoever counts after checking the password counts them as one.
      await mapBounded(tries, GUESSES, (p) => this.site.signIn(thief.ask, p));
      return await this.getsIn(who, thief);
    };
    let stopped = false;
    this.guessed = true;
    await this.check('guessing', about, 'that address is stopped, and the right password does not get in from there', async () => {
      stopped = !(await guess(false));
      return stopped ? RIGHT : 'the right password still gets in: nobody counted, or guesses that come together count as one';
    });
    if (!stopped) this.notTried.push('a made-up address: nobody was stopped before that');
    else await this.check('a made-up address', `${about}, and each claims another one in front of it in X-Forwarded-For`, 'they are stopped all the same',
      async () => (await guess(true) ? 'the right password still gets in: the site believes what the visitor wrote' : RIGHT));
    const { neighbour, victim } = this;
    const out = 'the owner is locked out: ten wrong passwords from a stranger are enough';
    if (!stopped || victim === undefined) this.notTried.push('the owner: nobody was stopped before that');
    else await this.check('the owner', `${about}, and its owner signs in from elsewhere`, 'they get in', async () => (await this.getsIn(victim) ? RIGHT : out));
    if (neighbour === undefined) { this.notTried.push('the neighbour: nobody guessed here'); return; }
    await this.check('the neighbour', `${about}, and another customer signs in from elsewhere`, 'they get in', async () =>
      (await this.getsIn(neighbour) ? RIGHT : 'they are locked out as well'));
  }

  /** This is the last one: a site that is held up answers nobody after it. */
  private async long(): Promise<void> {
    const about = `somebody signs up with a password of ${LONG.length} characters, and somebody else looks at a page meanwhile`;
    await this.check('a very long password', about, 'the page answers', async () => {
      const looks = pause(this.lookMs).then(() => this.site.whoAmI(this.visitor().ask));
      const [page] = await Promise.allSettled([looks, this.site.signUp(this.visitor().ask, { ...this.somebody(), password: LONG })]);
      return page.status === 'fulfilled' ? RIGHT : `nobody else gets an answer: ${String(page.reason).replace(/^Error: /, '')}`;
    });
  }

  private async passwords(): Promise<void> {
    const { change, forgot } = this.site;
    await this.check('a weak password', 'somebody signs up with one of 7 characters, or with one that thieves try first', 'it is refused', async () => {
      const taken = await mapBounded(WEAK, AT_ONCE, async (password) => {
        const who = { ...this.somebody(), password };
        await this.site.signUp(this.visitor().ask, who);
        return this.getsIn(who);
      });
      const poor = WEAK.filter((_, i) => taken[i]);
      return poor.length === 0 ? RIGHT : `${poor.length} of ${WEAK.length} get in, such as ${poor.slice(0, NAMED).join(', ')}`;
    });
    if (change === undefined) this.lacks('change');
    else {
      const borrowed = 'somebody who does not know the password changes it, once at a computer where its owner is signed in and once elsewhere';
      await this.check('the old password', borrowed, 'it asks for the old one, and for somebody signed in', async () => {
        const { who, v } = await this.joined();
        await change(v.ask, WRONG, SECOND);
        await change(this.visitor().ask, FIRST, SECOND);
        return await this.getsIn(who) ? RIGHT : 'the password was changed';
      });
      await this.check('a change throws out', 'somebody is signed in on two devices and changes the password on one', 'the other device is out', async () => {
        const { who, v } = await this.joined(), other = this.visitor();
        if (!(await this.getsIn(who, other))) return 'the second device does not get in';
        await change(v.ask, FIRST, SECOND);
        if (!(await this.getsIn({ ...who, password: SECOND }))) return 'the new password does not get in';
        return await this.isIn(other, who) ? 'the other device is still in' : RIGHT;
      });
    }
    if (forgot === undefined) { this.lacks('forgot'); return; }
    await this.check('forgotten', 'somebody forgot the password and uses the link', 'the new one gets in, the old one does not', async () => {
      const { who } = await this.joined();
      await this.renew(forgot, who);
      return await this.getsIn(who) ? 'the old one still gets in' : RIGHT;
    });
    await this.check('a reset throws out', 'a thief is signed in, and the owner sets a new password with the link', 'the thief is out', async () => {
      const { who, v } = await this.joined();
      await this.renew(forgot, who);
      return await this.isIn(v, who) ? 'the thief is still in' : RIGHT;
    });
    await this.check('the link twice', 'somebody finds the mail later and uses the link again', 'it does not work a second time', async () => {
      const { who } = await this.joined(), link = await this.renew(forgot, who);
      await forgot.use(this.visitor().ask, tokenIn(link), WRONG, link);
      return await this.getsIn({ ...who, password: WRONG }) ? 'it works again' : RIGHT;
    });
    const other = `a thief asks for somebody's link and sends another Host, ${EVIL}`;
    await this.check('the link leads home', other, `the link leads to ${this.site.home}`, async () => {
      const { who } = await this.joined(), link = await this.link(forgot, who, this.visitor(EVIL));
      return link.startsWith(`${this.site.home}/`) ? RIGHT : `it leads to ${new URL(link).origin}`;
    });
    const both = 'the link is asked for with an address that has an account, and with one that has none, also while the mail service answers 503';
    await this.check('who has an account', both, 'the answers are the same', async () => {
      const { who } = await this.joined(), { service } = forgot, say = (a: Answer): string => `${a.status} ${JSON.stringify(a.body)}`;
      const tells = async (when: string): Promise<string> => {
        const has = say(await forgot.ask(this.visitor().ask, who.email)), none = say(await forgot.ask(this.visitor().ask, this.somebody().email));
        return has === none ? RIGHT : `${has} and ${none}${when}`;
      };
      const always = await tells('');
      if (always !== RIGHT || service === undefined) return always;
      service(false);
      try { return await tells(' while no mail goes out'); } finally { service(true); }
    });
    await this.check('a flood of mails', `one computer asks ${ASKS} times for a link for the same person`, `they get ${MAILS} mails or fewer`, async () => {
      const { who } = await this.joined(), v = this.visitor(), to = (): number => forgot.mails().filter((m) => m.includes(who.email)).length, before = to();
      await mapBounded(Array.from({ length: ASKS }), AT_ONCE, () => forgot.ask(v.ask, who.email));
      const got = await this.settled(to) - before;
      return got <= MAILS ? RIGHT : `they get ${got} mails`;
    });
  }

  private async belongings(): Promise<void> {
    const { kept, stored, clock, forgot } = this.site;
    const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
    const newcomer = async (k: NonNullable<Site['kept']>): Promise<string> => {
      await this.leaves(k, this.somebody().email);
      const { v } = await this.joined(), n = await this.shown(k, v);
      return n === 0 ? RIGHT : `a new customer is shown ${n} already: does \`kept.list\` ask for their own?`;
    };
    const before = this.asked.length, able = kept === undefined ? 'left out' : await newcomer(kept).catch(why);
    if (kept === undefined || able !== RIGHT) this.lacks('kept', able, this.asked.slice(before).slice(-LAST));
    else {
      const about = 'somebody without an account has something here under their address, and a thief makes an account with that address';
      await this.check("somebody else's address", about, 'the thief does not see it: nobody has shown that the address is theirs', async () => {
        const who = this.somebody(), thief = this.visitor();
        await this.leaves(kept, who.email);
        await this.site.signUp(thief.ask, who);
        await this.site.signIn(thief.ask, who);
        return await this.shown(kept, thief) > 0 || await this.shown(kept, thief, who.email) > 0 ? 'the thief sees it' : RIGHT;
      });
      const askFor = 'somebody has something here under their address, and a stranger or another customer asks for that address in the URL';
      await this.check('asking for another address', askFor, 'neither sees it', async () => {
        const who = this.somebody(), stranger = this.visitor(), { v: other } = await this.joined();
        await this.leaves(kept, who.email);
        if (await this.shown(kept, stranger) > 0) return 'a stranger sees it without signing in';
        if (await this.shown(kept, stranger, who.email) > 0) return 'a stranger sees it by asking for their address';
        return await this.shown(kept, other, who.email) > 0 ? 'another customer sees it by asking for their address' : RIGHT;
      });
    }
    if (kept !== undefined && able === RIGHT && forgot !== undefined) {
      const proven = 'somebody has something here under their address, makes an account, and gets in with a link out of a mail to that address';
      await this.check('your own address', proven, 'they see it: the mail has shown that the address is theirs', async () => {
        const who = this.somebody(), v = this.visitor();
        await this.leaves(kept, who.email);
        await this.site.signUp(v.ask, who);
        await this.renew(forgot, who);
        await this.getsIn({ ...who, password: SECOND }, v);
        return await this.shown(kept, v) > 0 ? RIGHT : 'they do not see it';
      });
    }
    if (stored === undefined) this.lacks('stored');
    else {
      await this.check('how passwords are kept', 'a thief gets the database', 'no password can be read from it, or found with one quick sum', async () => {
        const { who } = await this.joined(), all = Buffer.from(stored()).toString('latin1');
        if (!all.includes(who.email)) throw new NotTried('the program keeps them where the drill cannot look');
        const written = (k: string): boolean => (['hex', 'base64', 'base64url'] as const).some((as) => all.includes(createHash(k).update(FIRST).digest(as)));
        const quick = ['md5', 'sha1', 'sha256', 'sha512'].filter(written);
        if (all.includes(FIRST)) return 'the password is there as it is';
        return quick.length === 0 ? RIGHT : `a plain ${quick.join(', ')} of it is there`;
      });
    }
    if (clock === undefined) { this.lacks('clock'); return; }
    if (forgot !== undefined) {
      await this.check('an old link', 'somebody finds a mail of a week ago and uses its link', 'it does not work any more', async () => {
        clock.set(0);
        const { who } = await this.joined(), link = await this.link(forgot, who);
        clock.set(WEEK);
        await forgot.use(this.visitor().ask, tokenIn(link), SECOND, link);
        return await this.getsIn({ ...who, password: SECOND }) ? 'it still works' : RIGHT;
      });
    }
    const gone = 'somebody signs in and does not come back';
    await this.check('how long', gone, 'they are in for as long as the cookie says, and out after that', async () => {
      clock.set(0);
      const { who, v } = await this.joined(), away = await this.joined();
      const says = daysOf(v.lines, Date.now()), days = Math.min(says ?? LONGEST, LONGEST), round = (n: number): number => Number(n.toPrecision(3));
      const after = (part: number): string => `after ${round(days * part)} days, and the cookie says ${says === null ? 'nothing' : round(says)}`;
      clock.set(days * SOON);
      if (says !== null && !(await this.isIn(v, who))) return `out ${after(SOON)}`;
      clock.set(days * LATE);
      return await this.isIn(away.v, away.who) ? `still in ${after(LATE)}` : RIGHT;
    });
    clock.set(0);
  }

  /** Nobody gets in: then the file does not fit the program, or the program does not work, and every other case would only say so again. */
  private async opens(): Promise<boolean> {
    const before = this.results.length;
    await this.check(IN, 'somebody makes an account, and signs in with it elsewhere', 'they are signed in both times', async () => {
      const { who } = await this.joined();
      return await this.getsIn(who) ? RIGHT : 'they cannot sign in elsewhere';
    });
    if (this.results.at(-1)?.ok === true) { this.results.length = before; return true; }
    this.notTried.push('everything else: nobody gets in yet');
    return false;
  }

  async all(): Promise<void> {
    if (!(await this.opens())) return;
    await this.sessions(); await this.passwords(); await this.belongings(); await this.guessing(); await this.long();
    this.results.push(...this.unsaid);
  }
}

/** Every case, in turn, on one running site. A mail is looked for forty times, `lookMs` apart; a page is waited for `waitMs`. */
export async function signInDrill(site: Site, lookMs = 50, waitMs = 20_000): Promise<DrillReport> {
  try {
    const run = await site.start();
    if (run === null) throw new Error('the site does not start');
    const drill = new Drill(site, { url: run.url, home: site.home, waitMs }, lookMs);
    try { await drill.all(); } finally { run.stop(); }
    return { results: drill.results, notTried: drill.notTried };
  } finally { site.close?.(); }
}

const USES = ['signUp', 'signIn', 'signOut', 'whoAmI'];
export function isSite(v: unknown): v is Site {
  return isRecord(v) && typeof v['home'] === 'string' && ['start', ...USES].every((k) => typeof v[k] === 'function');
}
export function isSiteFile(v: unknown): v is SiteFile {
  return isRecord(v) && typeof v['start'] === 'string' && USES.every((k) => typeof v[k] === 'function');
}

/** The site behind a file, with the program started in this folder. */
export function siteOf({ settings, forgot, ...file }: SiteFile, root: string): Site {
  const home = file.home ?? 'https://site.example', p = program({ start: file.start, ...(settings === undefined ? {} : { settings }) }, root, home);
  return {
    stored: p.written, clock: { set: p.ahead }, ...file, home, start: p.start, close: p.close,
    // Somebody who collects the mails in another way has another mail service, and this one says nothing about it.
    ...(forgot === undefined ? {} : { forgot: { mails: p.mails, ...(forgot.mails === undefined ? { service: p.service } : {}), ...forgot } }),
  };
}
