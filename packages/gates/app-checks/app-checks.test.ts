// Each check against an app that is right, the same app with the one mistake planted, and an app it cannot judge.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  anotherAccountIsRefused, deadServiceDoesNotHoldTheCaller, emptyBackupIsRefused, frontKeepsItsOwnSecrets, longWorkIsNotStartedTwice,
  oneKeyOneWrite, publishedPhotoHasNoPlace, signedOutStaysOut, strangersCannotLockTheOwnerOut, unknownOutcomeIsNotResent,
  type FrontWithSecrets, type JobApp, type OnceApp, type SendApp, type SessionApp, type SignInApp, type Verdict,
} from './index.ts';

const is = async (verdict: Promise<Verdict>, status: Verdict['status'], found = /./): Promise<void> => {
  const got = await verdict;
  assert.equal(got.status, status, `${got.check}: ${got.found}`);
  assert.match(got.found, found);
};

function signInApp(lockBy: 'name-and-address' | 'name' | 'nothing' | 'broken'): SignInApp {
  const wrong = new Map<string, number>();
  return {
    account: { name: 'ann', password: 'right' },
    async signIn(name, password, device) {
      const key = lockBy === 'name' ? name : `${name} ${device.from}`;
      if (lockBy !== 'nothing' && (wrong.get(key) ?? 0) >= 5) return { ok: false };
      const ok = password === 'right' && lockBy !== 'broken';
      if (!ok) wrong.set(key, (wrong.get(key) ?? 0) + 1);
      return { ok };
    },
  };
}

test('a lock on the name alone lets a stranger keep the owner out', async () => {
  await is(strangersCannotLockTheOwnerOut(signInApp('name-and-address')), 'held');
  await is(strangersCannotLockTheOwnerOut(signInApp('name')), 'broken', /keep the owner out/);
  await is(strangersCannotLockTheOwnerOut(signInApp('nothing')), 'broken', /nothing slows/);
  await is(strangersCannotLockTheOwnerOut(signInApp('broken')), 'cannot-judge');
});

function sessionApp(mistake?: 'no-sign-out' | 'forgotten-on-restart' | 'never-opens'): SessionApp {
  const sessions = new Set<string>(), over = new Set<string>(), issued = new Set<string>();
  return {
    async signIn() { const id = `s${issued.size}`; issued.add(id); sessions.add(id); return id; },
    async opens(id) { return mistake !== 'never-opens' && sessions.has(id) && !over.has(id); },
    async signOut(id) { if (mistake !== 'no-sign-out') over.add(id); },
    async restart() { if (mistake === 'forgotten-on-restart') over.clear(); },
  };
}

test('a sign-out holds, after a restart too', async () => {
  await is(signedOutStaysOut(sessionApp()), 'held');
  await is(signedOutStaysOut(sessionApp('no-sign-out')), 'broken', /still opens/);
  await is(signedOutStaysOut(sessionApp('forgotten-on-restart')), 'broken', /forgotten/);
  await is(signedOutStaysOut(sessionApp('never-opens')), 'cannot-judge');
});

test('another account is refused a record by its id', async () => {
  const app = (mistake?: 'any-signed-in' | 'open' | 'nobody-reads') => {
    const owners = new Map<string, string>();
    return anotherAccountIsRefused({
      async make(account) { const id = `r${owners.size}`; owners.set(id, account); return id; },
      async read(as, id) {
        if (mistake === 'nobody-reads') return false;
        if (mistake === 'open' && as === 'nobody') return true;
        return mistake === 'any-signed-in' ? as !== 'nobody' : owners.get(id) === as;
      },
    });
  };
  await is(app(), 'held');
  await is(app('any-signed-in'), 'broken', /another account/);
  await is(app('open'), 'broken', /no sign-in/);
  await is(app('nobody-reads'), 'cannot-judge');
});

function onceApp(mistake?: 'no-key' | 'gives-the-key-back' | 'replays-anything' | 'writes-nothing'): OnceApp {
  const kept = new Map<string, string>();
  let writes = 0, lose = false;
  return {
    async write(key, body) {
      const had = kept.get(key);
      if (had !== undefined && mistake !== 'no-key') {
        if (had !== body && mistake !== 'replays-anything') throw new Error('that key was used for something else');
        return;
      }
      kept.set(key, body);
      await Promise.resolve();
      if (mistake !== 'writes-nothing') writes += 1;
      if (lose) {
        lose = false;
        if (mistake === 'gives-the-key-back') kept.delete(key);
        throw new Error('the answer could not be kept');
      }
    },
    async count() { return writes; },
    loseNextAnswer() { lose = true; },
  };
}

test('one key writes once, also when the answer was lost', async () => {
  await is(oneKeyOneWrite(onceApp()), 'held');
  await is(oneKeyOneWrite(onceApp('no-key')), 'broken', /same moment/);
  await is(oneKeyOneWrite(onceApp('gives-the-key-back')), 'broken', /2 writes/);
  await is(oneKeyOneWrite(onceApp('replays-anything')), 'broken', /different request/);
  await is(oneKeyOneWrite(onceApp('writes-nothing')), 'cannot-judge');
});

function sendApp(mistake?: 'sends-again' | 'twice-always' | 'never-sends'): SendApp {
  return {
    async start(service) {
      const waiting: string[] = [];
      return {
        async send(text) { waiting.push(text); },
        async run() {
          const text = waiting.shift();
          if (text === undefined || mistake === 'never-sends') return;
          if (mistake === 'twice-always') await service({ text }).catch(() => 'unsure');
          try { await service({ text }); } catch { if (mistake === 'sends-again') waiting.push(text); }
        },
      };
    },
  };
}

test('a message whose answer was lost is not sent again', async () => {
  await is(unknownOutcomeIsNotResent(sendApp()), 'held');
  await is(unknownOutcomeIsNotResent(sendApp('sends-again')), 'broken', /went 8 times/);
  await is(unknownOutcomeIsNotResent(sendApp('twice-always')), 'broken', /healthy service/);
  await is(unknownOutcomeIsNotResent(sendApp('never-sends')), 'cannot-judge');
});

function jobApp(holdMs: number, lets = true): JobApp {
  let until = 0;
  return {
    limitMs: 300_000,
    async start(server, now, work) {
      if ((!lets && server === 'second') || until > now) return;
      until = now + holdMs;
      await work();
      until = 0;
    },
  };
}

test('a hold that ends before the work may does not pass', async () => {
  await is(longWorkIsNotStartedTwice(jobApp(600_000)), 'held');
  await is(longWorkIsNotStartedTwice(jobApp(120_000)), 'broken', /ends before its limit/);
  await is(longWorkIsNotStartedTwice(jobApp(600_000, false)), 'cannot-judge');
});

type Mistake = 'passes-secrets' | 'no-limit' | 'keeps-going' | 'whole-when-cut' | 'forwards-nothing';
function front(mistake?: Mistake): FrontWithSecrets {
  return {
    cookies: { session: 'made-up-session-value', device: 'made-up-device-value' },
    headers: { authorization: 'Bearer made-up-bearer' },
    async forward(request, upstream) {
      if (mistake === 'forwards-nothing') return new Response('ok');
      const headers = new Headers(request.headers);
      if (mistake !== 'passes-secrets') { headers.delete('authorization'); headers.set('cookie', 'theirs=1'); }
      const limit = AbortSignal.timeout(mistake === 'no-limit' ? 30_000 : 400);
      const signal = mistake === 'keeps-going' ? limit : AbortSignal.any([request.signal, limit]);
      const said = await fetch(new URL(new URL(request.url).pathname, upstream), { headers, signal });
      if (mistake !== 'whole-when-cut') return new Response(said.body, { status: said.status });
      const reader = said.body?.getReader(), parts: Uint8Array[] = [];
      try {
        for (let part = await reader?.read(); part?.value !== undefined; part = await reader?.read()) parts.push(part.value);
      } catch { parts.push(new Uint8Array()); }
      return new Response(Buffer.concat(parts), { status: said.status });
    },
  };
}

test('a front keeps its own cookies and bearer to itself', async () => {
  await is(frontKeepsItsOwnSecrets(front()), 'held');
  await is(frontKeepsItsOwnSecrets(front('passes-secrets')), 'broken', /session, device, authorization/);
  await is(frontKeepsItsOwnSecrets(front('forwards-nothing')), 'cannot-judge');
});

test('a service that is quiet, dies or is given up on does not hold the caller', async () => {
  await is(deadServiceDoesNotHoldTheCaller(front(), 1500), 'held');
  await is(deadServiceDoesNotHoldTheCaller(front('no-limit'), 1500), 'broken', /no time limit/);
  await is(deadServiceDoesNotHoldTheCaller(front('keeps-going'), 150), 'broken', /left open/);
  await is(deadServiceDoesNotHoldTheCaller(front('whole-when-cut'), 1500), 'broken', /as a whole one/);
  await is(deadServiceDoesNotHoldTheCaller(front('forwards-nothing'), 1500), 'cannot-judge');
});

test('a backup with none of the records, or half a file, does not pass', async () => {
  const bytes = (words: string): Uint8Array => new TextEncoder().encode(words);
  const app = (passes: (copy: string) => boolean) => emptyBackupIsRefused({
    async real() { return bytes('log:1\ninvoice:1\ninvoice:2\nend'); },
    async fresh() { return bytes('log:1\nend'); },
    async passes(copy) { return passes(new TextDecoder().decode(copy)); },
  });
  await is(app((copy) => copy.endsWith('end') && copy.includes('invoice:')), 'held');
  // Bookkeeping rows counted as rows.
  await is(app((copy) => copy.endsWith('end') && copy.includes(':')), 'broken', /new install/);
  await is(app(() => true), 'broken', /new install.*empty file.*half/);
  await is(app(() => false), 'cannot-judge');
});

/** Keeps the start of the picture, the picture itself, and whichever of the three places the mistake leaves. */
const without = (photo: Uint8Array, drop: readonly string[]): Uint8Array => {
  const whole = Buffer.from(photo).toString('latin1');
  return Buffer.from(drop.reduce((text, mark) => text.replaceAll(mark, ''), whole), 'latin1');
};

test('a served photo does not say where it was taken', async () => {
  const { exif, xmp, trailer } = { exif: 'PLACE-IN-EXIF-51.5007N', xmp: 'PLACE-IN-XMP-51.5007N', trailer: 'PLACE-IN-SECOND-PICTURE-51.5007N' };
  await is(publishedPhotoHasNoPlace({ async publish(photo) { return without(photo, [exif, xmp, trailer]); } }), 'held');
  await is(publishedPhotoHasNoPlace({ async publish(photo) { return photo; } }), 'broken', /exif, xmp, trailer/);
  await is(publishedPhotoHasNoPlace({ async publish(photo) { return without(photo, [exif, xmp]); } }), 'broken', /served: trailer$/);
  await is(publishedPhotoHasNoPlace({ async publish() { return new Uint8Array(); } }), 'cannot-judge');
});
