// What must happen once: a write behind a key, a message to somebody outside, and a job that runs long.
import { broken, cannotJudge, held, judged, LATE, within, type Verdict } from './verdict.ts';

export interface OnceApp {
  /** The app's write behind a repeat key. Rejects when it refuses. */
  write(key: string, body: string): Promise<unknown>;
  count(): Promise<number>;
  /** The next write changes what it changes, and then keeping or giving its answer fails. */
  loseNextAnswer(): void;
}

export function oneKeyOneWrite(app: OnceApp): Promise<Verdict> {
  return judged('one-key-one-write', async () => {
    const key = (n: number): string => `app-check-key-000000${n}`, start = await app.count();
    await app.write(key(1), 'first');
    if (await app.count() !== start + 1) return cannotJudge('one plain write did not add one');
    await Promise.allSettled([app.write(key(2), 'second'), app.write(key(2), 'second')]);
    if (await app.count() !== start + 2) return broken('two saves with one key at the same moment did not leave exactly one');
    const other = await Promise.allSettled([app.write(key(2), 'another body')]);
    if (await app.count() !== start + 2 || other[0].status === 'fulfilled') return broken('a different request under a used key was not refused');
    app.loseNextAnswer();
    await Promise.allSettled([app.write(key(3), 'third')]);
    await Promise.allSettled([app.write(key(3), 'third')]);
    const made = await app.count() - start - 2;
    return made === 1 ? held('one key wrote once, raced or with its answer lost')
      : broken(`the answer was lost and the caller asked again: ${made} writes, not 1`);
  });
}

export interface Outgoing { readonly text: string; /** A repeat key the service would honour. */ readonly key?: string }
export interface Sender {
  send(text: string): Promise<void>;
  /** Moves the app's clock past any wait and runs what sends, once. */
  run(): Promise<void>;
}
export interface SendApp {
  /** Starts the app on an empty store with this in the place of the mail or message service. */
  start(service: (message: Outgoing) => Promise<void>): Promise<Sender>;
}

/** The service takes the message and its answer never arrives. Sending again blind is how a customer gets it twice. */
export function unknownOutcomeIsNotResent(app: SendApp): Promise<Verdict> {
  return judged('unknown-outcome-is-not-resent', async () => {
    const delivered = async (answerLost: boolean): Promise<number> => {
      const keys = new Set<string>();
      let unkeyed = 0;
      const sender = await app.start(async (message) => {
        if (message.key === undefined) unkeyed += 1; else keys.add(message.key);
        if (answerLost) throw new Error('the connection was reset after the message was taken');
      });
      await sender.send('Your order is ready');
      for (let n = 0; n < 8; n += 1) await sender.run();
      return keys.size + unkeyed;
    };
    const healthy = await delivered(false);
    if (healthy === 0) return cannotJudge('a healthy service was given nothing');
    if (healthy > 1) return broken(`a healthy service was given the one message ${healthy} times`);
    const lost = await delivered(true);
    return lost === 1 ? held('it reached the service once, answer or no answer') : broken(`the answer was lost and the message went ${lost} times`);
  });
}

export interface JobApp {
  /** The longest the work may take by its own limit. */
  readonly limitMs: number;
  /** One server looks at its jobs at this time and, if it takes the job, runs `work` as it. Resolves when that look is over. */
  start(server: 'first' | 'second', now: number, work: () => Promise<void>): Promise<void>;
}

export function longWorkIsNotStartedTwice(app: JobApp, waitMs = 5000): Promise<Verdict> {
  return judged('long-work-is-not-started-twice', async () => {
    const now = Date.UTC(2030, 0, 1);
    let begun = 0, release = (): void => {}, saw = (): void => {};
    const going = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { saw = resolve; });
    const first = app.start('first', now, () => { begun += 1; saw(); return going; });
    try {
      if (await within(waitMs, Promise.race([started, first])) === LATE || begun !== 1) return cannotJudge('the first server did not start the job');
      let again = 0;
      await within(waitMs, app.start('second', now + app.limitMs - 1, async () => { again += 1; }));
      if (again > 0) return broken('a second server started the job while the first may still be working: its hold ends before its limit');
    } finally { release(); }
    await within(waitMs, first);
    let later = 0;
    await within(waitMs, app.start('second', now + app.limitMs * 100, async () => { later += 1; }));
    return later === 1 ? held('nobody else takes it while it may be working, and it is free afterwards')
      : cannotJudge('the second server never takes the job, even long after');
  });
}
