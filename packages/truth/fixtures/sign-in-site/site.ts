// A tiny site with accounts that does it right. A fault names one mistake for it to make, and the drill must find each of them.
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { isRecord, parseJson } from '../../../contract/contract.api.ts';
import { OFTEN } from '../../lib/often.ts';

interface User { readonly id: string; readonly email: string; salt: string; key: string; proven: boolean }
interface Pass { readonly user: User; readonly ends: number }
interface Reply { readonly status: number; readonly body?: Readonly<Record<string, unknown>>; readonly cookie?: string }
/** `mail` says whether it went out. */
export interface World { readonly home: string; now(): number; mail(to: string, text: string): Promise<boolean> }
const DAY = 86_400_000, STAYS = 30, TRIES = 10, LINK_LIVES = DAY / 24, HOUR = DAY / 24, MAILS = 5;
/** The beginning of the list of the passwords people use most. A real site has the first 3000. */
const COMMON = new Set(OFTEN);
const sha = (t: string): string => createHash('sha256').update(t).digest('hex');
const token = (): string => randomBytes(32).toString('base64url');
/** Long enough for everything that was sent at the same moment to arrive, also on a busy computer. */
const wait = (ms: number): Promise<void> => new Promise((ok) => { setTimeout(ok, ms); });
const no = (status: number, error: string): Reply => ({ status, body: { error } });

/** `written` gives everything the site has written down, as a thief would find it. */
export function site(world: World, fault = ''): { readonly server: Server; readonly written: () => string } {
  const users = new Map<string, User>(), sessions = new Map<string, Pass>(), links = new Map<string, Pass>();
  const wrong = new Map<string, number>(), orders: { readonly id: string; readonly email: string }[] = [];
  const mailed = new Map<string, readonly number[]>();
  let busy = false;
  const known = (email: string): string => (fault === 'capital-letters' ? email : email.toLowerCase());
  const slow = (password: string, salt: string): Promise<string> => new Promise((ok, fail) => {
    if (fault === 'quick-hash') { ok(sha(password)); return; }
    if (fault === 'as-it-is') { ok(password); return; }
    scrypt(password, salt, 32, { N: 1024 }, (e, key) => { if (e) fail(e); else ok(key.toString('hex')); });
  });
  const fits = async (u: User, password: string): Promise<boolean> => {
    const [ours, given] = [Buffer.from(u.key), Buffer.from(await slow(password, u.salt))];
    return ours.length === given.length && timingSafeEqual(ours, given);
  };
  const enter = (user: User): string => {
    const t = token(), days = fault === 'for-ever' ? STAYS * 100 : fault === 'one-day' ? 1 : STAYS;
    sessions.set(sha(t), { user, ends: world.now() + days * DAY }); // the cookie always says STAYS
    return `sid=${t}; Path=/; Max-Age=${STAYS * DAY / 1000}${fault === 'bare-cookie' ? '' : '; HttpOnly; Secure; SameSite=Lax'}`;
  };
  const leave = (user: User, keep?: string): void => { for (const [k, s] of sessions) if (s.user === user && k !== keep) sessions.delete(k); };
  const mine = (q: IncomingMessage): string => sha(/(?:^|; )sid=([^;]+)/.exec(q.headers.cookie ?? '')?.[1] ?? '');
  const who = (q: IncomingMessage): User | undefined => { const s = sessions.get(mine(q)); return s && s.ends > world.now() ? s.user : undefined; };
  const set = async (user: User, password: string): Promise<void> => { user.salt = token(); user.key = await slow(password, user.salt); };

  async function signUp(email: string, password: string): Promise<Reply> {
    const taken = no(409, 'There is an account with this address.');
    if (!email.includes('@') || (password.length < 8 && fault !== 'short')) return no(400, 'We need an address, and 8 characters or more.');
    if (password.length > 200 && fault === 'busy') busy = true; // as when a tool looks at all of it, and nobody else gets a turn
    if (password.length > 200) return no(400, 'At most 200 characters.');
    if (COMMON.has(password) && fault !== 'common' && (fault !== 'few' || OFTEN.indexOf(password) < 10)) return no(400, 'Everybody tries that one first.');
    if (users.has(known(email))) return taken;
    const user: User = { id: randomUUID(), email: known(email), salt: '', key: '', proven: false };
    const race = fault === 'race' || fault === 'race-unseen';
    if (race) await wait(250); else users.set(user.email, user);
    await set(user, password);
    users.set(race && users.has(user.email) ? user.id : user.email, user);
    return { status: 201, body: { email: user.email }, cookie: enter(user) };
  }

  async function signIn(q: IncomingMessage, email: string, password: string): Promise<Reply> {
    // The last address is the one our own server in front has added; whatever comes before it was written by the visitor.
    const at = String(q.headers['x-forwarded-for']).split(',').at(fault === 'believes' ? 0 : -1)?.trim();
    const from = fault.startsWith('one-count') ? '' : `${known(email)} ${fault === 'whoever-tries' ? '' : String(at)}`, tries = wrong.get(from) ?? 0;
    if (tries >= (fault === 'one-count' ? TRIES * 5 : TRIES) && fault !== 'nobody-counts') return no(429, 'Too many tries.');
    if (fault !== 'counts-late') wrong.set(from, tries + 1); // before the password is checked: guesses that come together must count apart
    for (const user of users.values()) {
      if (user.email !== known(email)) continue;
      if (!(await fits(user, password))) { if (fault === 'race-unseen') break; continue; } // only the first of two is looked at
      if (fault !== 'one-count-early') wrong.delete(from);
      return { status: 200, body: { email: user.email }, cookie: enter(user) };
    }
    if (fault === 'counts-late') { await wait(250); wrong.set(from, tries + 1); }
    return no(401, 'That does not fit.');
  }

  async function change(q: IncomingMessage, old: string, next: string): Promise<Reply> {
    const user = who(q);
    if (user === undefined) return no(401, 'Sign in first.');
    if (fault !== 'never-asks' && !(await fits(user, old))) return no(403, 'The old password does not fit.');
    await set(user, next);
    if (fault !== 'change-keeps') leave(user, mine(q));
    return { status: 200 };
  }

  async function forgot(q: IncomingMessage, email: string): Promise<Reply> {
    const user = users.get(known(email)), t = token(), lately = (mailed.get(known(email)) ?? []).filter((at) => at > world.now() - HOUR);
    if (user && (lately.length < MAILS || fault === 'floods')) {
      mailed.set(known(email), [...lately, world.now()]);
      links.set(sha(t), { user, ends: world.now() + (fault === 'link-stays' ? DAY * 365 : LINK_LIVES) });
      const out = world.mail(user.email, `A new password: ${fault === 'any-host' ? `https://${q.headers.host}` : world.home}/reset?token=${t}`);
      if (fault === 'down-tells' && !(await out)) return no(500, 'The mail did not go out.');
    }
    return user === undefined && fault === 'tells' ? no(404, 'No such account.') : { status: 200 };
  }

  async function reset(link: string, next: string): Promise<Reply> {
    const pass = links.get(sha(link));
    if (pass === undefined || pass.ends <= world.now()) return no(400, 'This link is used up.');
    if (fault !== 'link-twice') links.delete(sha(link));
    await set(pass.user, next);
    pass.user.proven = true;
    if (fault !== 'reset-keeps') leave(pass.user);
    return { status: 200 };
  }

  async function answer(q: IncomingMessage): Promise<Reply> {
    let text = '';
    for await (const c of q) text += String(c);
    if (busy) return new Promise(() => undefined);
    const said = text === '' ? {} : parseJson(text), get = (k: string): string => (isRecord(said) && typeof said[k] === 'string' ? said[k] : '');
    const user = who(q), email = get('email'), password = get('password'), url = new URL(q.url ?? '/', world.home);
    if (q.method !== 'GET' && q.headers.origin !== world.home) return no(403, 'Another site sent you.');
    switch (`${q.method} ${url.pathname}`) {
      case 'POST /signup': return await signUp(email, password);
      case 'POST /login':
        // Some sites refuse here what nobody could have chosen, and do not count it. The guesses of the drill must not be such ones.
        return fault === '' && /password/i.test(password) ? no(400, 'Please check the password.') : await signIn(q, email, password);
      case 'POST /logout': if (fault !== 'cookie-only') sessions.delete(mine(q)); return { status: 200, cookie: 'sid=; Path=/; Max-Age=0' };
      case 'GET /me': return user ? { status: 200, body: { email: user.email } } : no(401, 'Nobody is signed in.');
      case 'POST /password': return await change(q, get('old'), get('new') || password);
      case 'POST /forgot': return forgot(q, email);
      case 'POST /reset': return await reset(get('token'), password);
      case 'POST /orders': { const o = { id: randomUUID(), email: known(email) }; orders.push(o); return { status: 201, body: { id: o.id } }; }
      case 'GET /orders': {
        const ask = url.searchParams.get('email');
        if (ask !== null && (fault === 'by-query' || (fault === 'other-query' && user !== undefined))) {
          return { status: 200, body: { orders: orders.filter((o) => o.email === known(ask)).map((o) => o.id) } };
        }
        const own = user && fault !== 'never-shows' && (user.proven || fault === 'any-address') ? orders.filter((o) => o.email === user.email) : [];
        return { status: 200, body: { orders: own.map((o) => o.id) } };
      }
      default: return no(404, 'Not found');
    }
  }
  const server = createServer((q, r) => {
    const send = ({ status, body = {}, cookie }: Reply): void => {
      r.writeHead(status, cookie === undefined ? {} : { 'set-cookie': cookie });
      r.end(JSON.stringify(body));
    };
    answer(q).then((a) => { send(a); }, (e: unknown) => { send(no(500, String(e))); });
  });
  return { server, written: () => JSON.stringify([...users.values(), ...sessions.keys(), ...links.keys()]) };
}
