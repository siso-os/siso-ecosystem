import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { createServer } from 'node:http';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mapBounded } from '../../contract/contract.api.ts';
import { site } from '../fixtures/sign-in-site/site.ts';
import { Told } from '../lib/drill-cli.ts';
import type { DrillReport } from '../lib/drill-cli.ts';
import { OFTEN } from '../lib/often.ts';
import { daysOf, linkFor, listIn, tokenIn } from '../lib/visitor.ts';
import type { Answer, Person } from '../lib/visitor.ts';
import { isSite, isSiteFile, signInDrill } from '../sign-in-drill.ts';
import type { Site } from '../sign-in-drill.ts';

const DAY = 86_400_000, HOME = 'https://site.example';

/** The sample site inside this process, so that many of them can be drilled at once. */
function sample(fault: string): Site {
  const mails: string[] = [];
  let days = 0, up = true, written = (): string => '';
  const mail = (to: string, text: string): Promise<boolean> => { if (up) mails.push(`To: ${to}\n${text}`); return Promise.resolve(up); };
  return {
    start: async () => {
      const made = site({ home: HOME, now: () => Date.now() + days * DAY, mail }, fault);
      ({ written } = made);
      await new Promise<void>((ok) => { made.server.listen(0, '127.0.0.1', ok); });
      const at = made.server.address();
      assert.ok(at !== null && typeof at === 'object');
      return { url: `http://127.0.0.1:${at.port}`, stop: () => { made.server.closeAllConnections(); made.server.close(); } };
    },
    signUp: (ask, who) => ask('POST', '/signup', who),
    signIn: (ask, who) => ask('POST', '/login', who),
    home: HOME,
    signOut: (ask) => ask('POST', '/logout'),
    whoAmI: (ask) => ask('GET', '/me'),
    change: (ask, old, password) => ask('POST', '/password', { old, password }),
    forgot: {
      mails: () => mails, service: (is) => { up = is; }, ask: (ask, email) => ask('POST', '/forgot', { email }),
      use: (ask, token, password) => ask('POST', '/reset', { token, password }),
    },
    kept: {
      make: (ask, email) => ask('POST', '/orders', { email }),
      list: (ask) => ask('GET', '/orders'),
    },
    stored: () => Buffer.from(written()),
    clock: { set: (n) => { days = n; } },
  };
}
/** With a customer's patience: eight sites at once on a busy machine took over 5 s for one sign-in that was right, and that stopped a release.
 *  Only the site that never answers gets less, so that it is found out in seconds. */
const drill = (s: Site, waitMs?: number): Promise<DrillReport> => signInDrill(s, 50, waitMs);
const wrong = ({ results }: DrillReport): Record<string, unknown> =>
  Object.fromEntries(results.filter((r) => !r.ok).map((r) => [r.name, r.got]));

const GUESSED = 'the right password still gets in: nobody counted, or guesses that come together count as one';
const LOCKED = 'the owner is locked out: ten wrong passwords from a stranger are enough';
const MISTAKES: Record<string, Record<string, unknown>> = {
  '': {},
  'cookie-only': { 'signed out for real': 'the copy still gets in' },
  'bare-cookie': { 'the cookie': 'without HttpOnly, Secure, SameSite' },
  'capital-letters': { 'one person': 'there are two accounts' },
  race: { 'the same moment': 'more than one of the five gets in' },
  'race-unseen': { 'the same moment': 'more than one of the five gets in' },
  'nobody-counts': { guessing: GUESSED },
  'counts-late': { guessing: GUESSED },
  believes: { 'a made-up address': 'the right password still gets in: the site believes what the visitor wrote' },
  'whoever-tries': { 'the owner': LOCKED },
  'one-count': { 'the owner': LOCKED, 'the neighbour': 'they are locked out as well' },
  'never-asks': { 'the old password': 'the password was changed' },
  'change-keeps': { 'a change throws out': 'the other device is still in' },
  'reset-keeps': { 'a reset throws out': 'the thief is still in' },
  short: { 'a weak password': '1 of 41 get in, such as Tart 4!' },
  common: { 'a weak password': '40 of 41 get in, such as password, 12345678, 123456789' },
  few: { 'a weak password': '30 of 41 get in, such as sunshine, iloveyou, computer' },
  'link-twice': { 'the link twice': 'it works again' },
  'any-host': { 'the link leads home': 'it leads to https://thief.example' },
  tells: { 'who has an account': '200 {} and 404 {"error":"No such account."}' },
  'down-tells': { 'who has an account': '500 {"error":"The mail did not go out."} and 200 {} while no mail goes out' },
  floods: { 'a flood of mails': 'they get 50 mails' },
  busy: { 'a very long password': 'nobody else gets an answer: GET /me: no answer in 5 s' },
  'any-address': { "somebody else's address": 'the thief sees it' },
  'by-query': {
    "somebody else's address": 'the thief sees it',
    'asking for another address': 'a stranger sees it by asking for their address',
  },
  'other-query': {
    "somebody else's address": 'the thief sees it',
    'asking for another address': 'another customer sees it by asking for their address',
  },
  'never-shows': { 'your own address': 'they do not see it' },
  'as-it-is': { 'how passwords are kept': 'the password is there as it is' },
  'quick-hash': { 'how passwords are kept': 'a plain sha256 of it is there' },
  'link-stays': { 'an old link': 'it still works' },
  'for-ever': { 'how long': 'still in after 33 days, and the cookie says 30' },
  'one-day': { 'how long': 'out after 27 days, and the cookie says 30' },
};

/** Every site drilled once, by the first test that asks: both tests below read the same reports. */
let drilled: Promise<ReadonlyMap<string, DrillReport>> | undefined;
const reports = (): Promise<ReadonlyMap<string, DrillReport>> => (drilled ??=
  mapBounded(Object.keys(MISTAKES), 8, async (fault) => [fault, await drill(sample(fault), fault === 'busy' ? 5_000 : undefined)] as const)
    .then((all) => new Map(all)));

describe('sign-in-drill', { concurrency: 6 }, () => {
test('a site that does it right passes, and each mistake is found by the case made for it', async () => {
  assert.deepEqual(Object.fromEntries([...await reports()].map(([fault, r]) => [fault, wrong(r)])), MISTAKES);
});

test('whatever is wrong comes with what was asked last, and with what the program has to do', async () => {
  const { '': right, ...faulty } = Object.fromEntries(await reports());
  const all = Object.values(faulty).map((r) => r.results.filter((c) => !c.ok));
  const told = all.flat().map(({ asked = [], mend = '' }) => ({ asked: asked.length, mend }));
  assert.ok(told.every((r) => r.asked >= 1 && r.asked <= 4 && / /.test(r.mend)), JSON.stringify(told));
  assert.equal(new Set(told.map((r) => r.mend)).size, new Set(all.flat().map((r) => r.name)).size, 'each has an answer of its own');
  assert.ok(right?.results.every((r) => r.asked === undefined && r.mend === undefined));
});

test('a site that shuts out people who have not tried is told that, whatever else it breaks', async () => {
  const early = (await drill(sample('one-count-early'))).results.filter((r) => !r.ok), said = early.find((r) => r.name === 'forgotten');
  assert.match(said?.mend ?? '', /^It answered 429, too many tries, to somebody who had not tried before\. /);
  assert.ok(said?.asked?.some((a) => a.includes(' answers 429 ')), 'and it is there to see');
  assert.doesNotMatch(early.find((r) => r.name === 'the neighbour')?.mend ?? '', /^It answered 429/, 'after a hundred guesses it is right to say so');
});

test('passwords that are kept where the drill cannot look are not called safe', async () => {
  const { results, notTried } = await drill({ ...sample(''), stored: () => Buffer.from('somewhere else') });
  assert.ok(!results.some((r) => r.name === 'how passwords are kept'));
  assert.deepEqual(notTried, ['how passwords are kept: the program keeps them where the drill cannot look']);
});

test('the link is found in the mails that came to an address', () => {
  const link = `${HOME}/reset?token=${'a1'.repeat(20)}&l=en`;
  const mail = `To: Ann@Example.com\nSee ${HOME}/ or <a href="${link.replace('&', '&amp;')}">here</a>. Or ${link}.`;
  assert.equal(linkFor(['To: bea@example.com\nhttps://no.example/x', mail], 'ann@example.com'), link);
  assert.equal(linkFor([mail], 'bea@example.com'), undefined);
  assert.equal(linkFor(['To: ann@example.com\nNothing here.'], 'ann@example.com'), undefined);
});

test('a site where people sign in after they have signed up is drilled the same', async () => {
  const [good, bad] = await mapBounded(['', 'race'], 2, async (fault) => {
    const s = sample(fault);
    return wrong(await drill({ ...s, signUp: async (ask, who) => { const a = await s.signUp(ask, who); await s.signOut(ask); return a; } }));
  });
  assert.deepEqual([good, bad], [{}, MISTAKES['race']]);
});

test('a part the site file leaves out is wrong, or not tried when it gives the reason', async () => {
  const { home, start, signUp, signIn, signOut, whoAmI } = sample(''), few = { home, start, signUp, signIn, signOut, whoAmI };
  const tried = ['signs in', 'signed out for real', 'the cookie', 'one person', 'the same moment', 'a weak password', 'a very long password'];
  const parts = ['changing the password', 'a forgotten password', "somebody else's address", 'how passwords are kept', 'what gets old'];
  const silent = await signInDrill({ ...few, elsewhere: { guessing: 'the front door counts' } });
  assert.deepEqual(silent.results.map((r) => [r.name, r.ok]), [...tried.map((n) => [n, true] as const), ...parts.map((n) => [n, false] as const)]);
  assert.deepEqual(silent.results.at(-1)?.expected, 'said in the site file: clock: { set: (days) => moves the clock of the program }');
  assert.deepEqual(silent.notTried?.map((n) => n.split(':')[0]), ['guessing', 'a made-up address', 'the owner', 'the neighbour']);
  const why = 'the office does that', elsewhere = { change: why, forgot: why, kept: why, stored: why, clock: why, guessing: why };
  const { results, notTried = [] } = await signInDrill({ ...few, elsewhere });
  assert.deepEqual(results.map((r) => [r.name, r.ok]), tried.map((n) => [n, true]));
  assert.deepEqual(notTried.slice(0, 5), parts.map((n) => `${n}: ${why}`));
});

test('mails that are still on their way are counted, and the one that welcomes them is not', async () => {
  const late = async (extra: number): Promise<unknown> => {
    const s = sample(''), { forgot } = s, came: string[] = [], asks = new Map<string, number>();
    assert.ok(forgot !== undefined);
    // One list, in the order they came, as a mailbox has it: the drill looks for a link among the mails after those it has seen.
    let own = 0;
    const mails = (): string[] => { const all = forgot.mails(); came.push(...all.slice(own)); own = all.length; return came; };
    const ask: typeof forgot.ask = (a, email) => {
      const n = (asks.get(email) ?? 0) + 1;
      asks.set(email, n);
      // The site itself sends five and stops. These come after its answers, one by one.
      if (n > 5 && n <= 5 + extra) setTimeout(() => { mails().push(`To: ${email}\nAnd another one.`); }, (n - 5) * 40);
      return forgot.ask(a, email);
    };
    const signUp: Site['signUp'] = (a, who) => { mails().push(`To: ${who.email}\nWelcome.`); return s.signUp(a, who); };
    return wrong(await drill({ ...s, signUp, forgot: { ...forgot, ask, mails } }));
  };
  assert.deepEqual(await mapBounded([5, 6], 2, late), [{}, { 'a flood of mails': 'they get 11 mails' }], 'and nothing else is wrong');
});

test('the passwords it tries first are forty different ones, and long enough that only a list or a longer minimum refuses them', async () => {
  assert.deepEqual([OFTEN.length, new Set(OFTEN).size, OFTEN.filter((p) => p.length < 8 || p.length > 14)], [40, 40, []]);
  const running = await sample('').start(), at = { method: 'POST', headers: { origin: HOME } };
  assert.ok(running !== null);
  const joins = async (length: number): Promise<number> =>
    (await fetch(`${running.url}/signup`, { ...at, body: JSON.stringify({ email: `n${length}@example.com`, password: 'x'.repeat(length) }) })).status;
  const got = [await joins(200), await joins(201)];
  running.stop();
  assert.deepEqual(got, [201, 400], 'and a site may stop at 200 characters');
});

test('what is wrong is mended the way of whoever found it, when they know better', async () => {
  const own = { ...sample(''), change: () => Promise.reject(new Told('it wants a third one', 'Take the third one out.')) };
  const { results } = await drill(own), changing = results.filter((r) => !r.ok);
  assert.deepEqual(changing.map((r) => [r.got, r.mend]), Array.from({ length: 2 }, () => ['it wants a third one', 'Take the third one out.']));
});

const refuse: Answer = { status: 500, ok: false, body: 'broken' }, REFUSE = (): Promise<Answer> => Promise.resolve(refuse);
test('a site where nobody gets in is not called safe', async () => {
  const [dead, once] = await Promise.all([drill({ ...sample(''), signUp: REFUSE }), drill({ ...sample(''), signIn: REFUSE })]);
  const name = 'getting in', me = 'GET /me answers 401 {"error":"Nobody is signed in."}';
  const asked = 'POST /login {"email":"ann1@example.com","password":"Lemon-tart 4 breakfast!"} answers 401 {"error":"That does not fit."}';
  assert.deepEqual(wrong(dead), { [name]: 'they are not signed in' });
  assert.deepEqual(dead.results[0]?.asked, [me, asked, me], 'with the words of the site itself');
  assert.match(dead.results[0]?.mend ?? '', /^Mend the program where it is wrong\. .* said in the site file: export default \{ signUp: /);
  assert.equal(dead.results.length, 1, 'every other case would only say it again');
  assert.match(dead.notTried?.join() ?? '', /^everything else: nobody gets in yet/);
  assert.deepEqual(wrong(once), { [name]: 'they cannot sign in elsewhere' });
});

test('a sign-out that is refused is told with the reason the site gave', async () => {
  const s = sample(''), report = await drill({ ...s, signOut: (ask) => ask('POST', '/nowhere') }), refused = 'POST /nowhere answers 404 {"error":"Not found"}';
  assert.deepEqual(wrong(report), { 'signs in': 'still signed in after signing out', 'signed out for real': 'the copy still gets in' });
  assert.deepEqual(report.results.filter((x) => !x.ok).map((x) => x.asked?.includes(refused)), [true, true]);
});

test('a change, a link and a mail that do nothing are wrong, and not safe', async () => {
  const s = sample(''), { forgot } = s;
  assert.ok(forgot !== undefined);
  const [broken, muteReport] = await Promise.all([
    drill({ ...s, change: REFUSE, forgot: { ...forgot, use: REFUSE } }),
    signInDrill({ ...sample(''), forgot: { ...forgot, ask: REFUSE, mails: () => [] } }, 1),
  ]);
  assert.deepEqual(wrong(broken), {
    'a change throws out': 'the new password does not get in',
    forgotten: 'the password set with the link does not get in', 'a reset throws out': 'the password set with the link does not get in',
    'the link twice': 'the password set with the link does not get in', 'your own address': 'the password set with the link does not get in',
  });
  const mute = wrong(muteReport);
  assert.equal(mute['the link leads home'], 'no mail to them with a link came, and 0 others');
});

test('a page that shows a new customer something is not their own list', async () => {
  const s = sample(''), { kept } = s, all: Answer = { status: 200, ok: true, body: { orders: [1, 2] } };
  assert.ok(kept !== undefined);
  const report = wrong(await drill({ ...s, kept: { ...kept, list: () => Promise.resolve(all) } }));
  assert.match(String(report["somebody else's address"]), /^a new customer is shown 2 already: does `kept\.list` ask for their own\?/);
});

test('a page of words says who is signed in as well as JSON does, and a page that is refused does not', async () => {
  const page = (open: boolean): Site => {
    const s = sample('');
    return { ...s, whoAmI: async (ask) => {
      const { status, ok, body } = await s.whoAmI(ask);
      return { status, ok: open && ok, body: `<b>${JSON.stringify(body)}</b>` };
    } };
  };
  const [good, bad] = await Promise.all([drill(page(true)), drill(page(false))]);
  assert.deepEqual(wrong(good), {});
  assert.deepEqual(Object.keys(wrong(bad)), ['getting in']);
});

test('how long somebody stays is read from the cookie that signs them in', () => {
  const now = Date.parse('2026-12-23T00:00:00Z');
  assert.equal(daysOf(['a=1; Path=/', 'b=2'], now), null);
  assert.equal(daysOf(['sid=1; HttpOnly; Max-Age=1209600', 'theme=dark; Max-Age=31536000'], now), 14);
  assert.equal(daysOf(['sid=1; Expires=Wed, 30 Dec 2026 00:00:00 GMT'], now), 7);
  assert.equal(daysOf(['short=1; HttpOnly; Max-Age=900', 'long=1; HttpOnly; Max-Age=2592000; Expires=Thu, 24 Dec 2026 00:00:00 GMT'], now), 30);
});

test('the token is found in a link, and the list in an answer, wherever they stand', () => {
  const t = 'Zk3-x_9'.repeat(6);
  const links = [`/reset?token=${t}`, `/reset?email=${'a'.repeat(60)}%40b.example&code=${t}`, `/new-password/${t}`, `/x?r=${t}&l=en`,
    `/reset#token=${t}`, `/reset#${t}`];
  for (const link of links)
    assert.equal(tokenIn(HOME + link), t, link);
  assert.deepEqual([[1], { orders: [2] }, { data: { user: 'a', rows: [3] } }, { user: null }, 'none'].map(listIn), [[1], [2], [3], undefined, undefined]);
});

test('a site that never answers is waited for only so long', async () => {
  const silent = createServer(() => undefined);
  await new Promise<void>((ok) => { silent.listen(0, '127.0.0.1', ok); });
  const at = silent.address(), url = `http://127.0.0.1:${at !== null && typeof at === 'object' ? at.port : 0}`;
  const { home, signUp, signIn, signOut, whoAmI } = sample('');
  const report = await signInDrill({ home, signUp, signIn, signOut, whoAmI, start: () => Promise.resolve({ url, stop: () => undefined }) }, 1, 50);
  silent.closeAllConnections();
  silent.close();
  assert.deepEqual([...new Set(report.results.map((r) => r.got))], ['POST /signup: no answer in 0.05 s']);
});

test('something that was not left there, or a page that is no list, is not called safe', async () => {
  const s = sample(''), { kept } = s, s2 = sample(''), kept2 = s2.kept;
  assert.ok(kept !== undefined && kept2 !== undefined);
  const [none, oddReport] = await Promise.all([
    drill({ ...s, kept: { ...kept, make: (ask) => ask('POST', '/nowhere', {}) }, file: 'drills/a.mjs' }),
    drill({ ...s2, kept: { ...kept2, list: (ask) => ask('GET', '/me') } }),
  ]);
  assert.deepEqual(wrong(none), { "somebody else's address": 'nothing was left there. Complete what `kept.make` sends' });
  assert.deepEqual(none.results.at(-1)?.asked, ['POST /nowhere {} answers 404 {"error":"Not found"}']);
  assert.match(String(none.results.at(-1)?.expected), /^said in drills\/a\.mjs: kept: \{ make: /);
  assert.equal(wrong(oddReport)["somebody else's address"], 'what they are shown is no list');
});

test('every case makes its own people', async () => {
  const people: Person[] = [], s = sample('');
  await drill({ ...s, signUp: (ask, who) => { people.push(who); return s.signUp(ask, who); } });
  assert.ok(new Set(people.map((p) => p.email.toLowerCase())).size > 15, 'every case has people of its own');
});

test('a file that is not a site is told from one that is', () => {
  assert.equal(isSite(sample('')), true);
  assert.equal(isSite({ ...sample(''), whoAmI: 'ann' }), false);
  assert.equal(isSite({ ...sample(''), home: undefined }), false);
  assert.equal(isSite(null), false);
  assert.deepEqual([isSiteFile({ ...sample(''), start: 'npm start' }), isSiteFile(sample('')), isSiteFile({ start: 'npm start' })], [true, false, false]);
});

const at = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
interface Ran { readonly status: number | null; readonly out: string; readonly err: string }
const run = (args: readonly string[], fault = ''): Promise<Ran> => new Promise((ok) => {
  const p = spawn(process.execPath, [at('../bin/siso-sign-in-drill.ts'), ...args], { env: { PATH: process.env['PATH'], FAULT: fault } });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += String(d); });
  p.stderr.on('data', (d) => { err += String(d); });
  p.on('close', (status) => { ok({ status, out, err }); });
});
describe('the command', { concurrency: true }, () => {
  test('drills the program itself, and one mistake turns it red', async () => {
    const bad = await run([at('../fixtures/sign-in-site/drill.mjs')], 'reset-keeps');
    assert.equal(bad.status, 1, bad.err);
    assert.match(bad.out, /WRONG {2}a reset throws out: .*\n +should be the thief is out\n +but it is the thief is still in\n/);
    assert.match(bad.out, /sign-in-drill: 1 of 25 wrong\n$/);
  });
  test('is green on a site that does it right', async () => {
    const good = await run([at('../fixtures/sign-in-site/drill.mjs')]);
    assert.deepEqual([good.status, good.out.split('\n').at(-2)], [0, 'sign-in-drill: all 25 right']);
  });
  test('says how it is used, and what a site file is missing', async () => {
    const [none, wrongFile] = await Promise.all([run([]), run([at('../fixtures/sign-in-site/site.ts')])]);
    assert.deepEqual([none.status, wrongFile.status], [2, 2]);
    assert.match(none.err, /usage: siso sign-in-drill <site file>/);
    assert.ok(statSync(/To write one, copy (\S+)/.exec(none.err)?.[1] ?? '').isFile(), 'the example is there');
    assert.match(wrongFile.err, /must export home and start: 'what you type to start it', and the functions signUp, signIn, signOut and whoAmI/);
  });
});
});
