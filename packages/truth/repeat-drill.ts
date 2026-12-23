// repeat-drill: send one request twice, ten times at once, and with a number that was used for something else, and look at what was kept.
// Bedrock refused a used number with another request from its first day. Our own business engine answered "saved" to it and kept nothing, for
// seven businesses at once, until somebody laid the two side by side (23 Dec 2026). A lesson that is only written down stays where it is.
import { isDeepStrictEqual } from 'node:util';
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import type { DrillReport, DrillResult } from './lib/drill-cli.ts';
import { program } from './lib/program.ts';
import type { Program } from './lib/program.ts';
import { listIn, Visitor } from './lib/visitor.ts';
import type { Answer, Ask } from './lib/visitor.ts';

/** One program that keeps things, told to the drill. `fixtures/repeat-site/drill.mjs` is a whole one. */
export interface Keeper extends Program {
  /** Signs somebody in. `who` is 0 or 1: two people who may both make things. */
  readonly enter: (ask: Ask, who: number) => Promise<unknown>;
  /** Asks for one thing with this name, and sends the number of the request along: `ask('POST', '/orders', { name }, { 'Idempotency-Key': key })`. */
  readonly make: (ask: Ask, name: string, key: string) => Promise<Answer>;
  /** The list of everything that was kept, as somebody signed in sees it. The drill looks for the names in it. */
  readonly list: (ask: Ask) => Promise<Answer>;
}

const HOME = 'https://keeper.example', WAIT = 20_000, AT_ONCE = 10, LAST = 4, RIGHT = '';
const MEND: Readonly<Record<string, string>> = {
  'kept once': 'Let that be said in the drill file: what the program is asked for one thing, and where the list of them is.',
  'sent again': 'Keep the number of the request with the answer, in the same transaction as the thing itself, and give that answer to a repeat.',
  'at the same moment': 'Let the database refuse the second one: the number is UNIQUE, or the row with it is locked until the first is done.',
  'something else': 'Keep a hash of what was asked with the number. When it differs, answer 409 or 422 and say so: never the old answer.',
  'somebody else': 'The number belongs to whoever sent it: keep it together with the person, and look for both.',
};

class Drill {
  readonly results: DrillResult[] = [];
  private readonly asked: string[] = []; private things = 0;
  private readonly keeper: Keeper; private readonly url: string;
  constructor(keeper: Keeper, url: string) { this.keeper = keeper; this.url = url; }

  /** Somebody signed in, from an address of their own. */
  async visitor(who: number): Promise<Ask> {
    const { ask } = new Visitor({ url: this.url, home: HOME, waitMs: WAIT }, `198.51.100.${who + 1}`, this.asked);
    await this.keeper.enter(ask, who);
    return ask;
  }
  /** A name and a number that nobody used before. */
  private fresh(): { readonly name: string; readonly key: string } {
    const n = String(++this.things);
    return { name: `Drill thing ${n}.`, key: `drill-request-${n}` };
  }
  private async kept(ask: Ask, name: string): Promise<number> {
    const { ok, status, body } = await this.keeper.list(ask), all = listIn(body);
    if (!ok || all === undefined) throw new Error(`the list answers ${status} without a list`);
    return all.filter((x) => JSON.stringify(x).includes(name)).length;
  }
  async check(name: string, about: string, expected: string, act: () => Promise<string>): Promise<boolean> {
    const before = this.asked.length;
    let got: string;
    try { got = await act(); } catch (e) { got = e instanceof Error ? e.message : String(e); }
    const asked = this.asked.slice(before).slice(-LAST), mend = MEND[name];
    this.results.push(got === RIGHT ? { name, about, ok: true, expected, got: expected }
      : { name, about, ok: false, expected, got, asked, ...(mend === undefined ? {} : { mend }) });
    return got === RIGHT;
  }

  async run(): Promise<void> {
    const { make } = this.keeper;
    const first = await this.check('kept once', 'somebody asks for one thing', 'it is in the list one time', async () => {
      const ask = await this.visitor(0), { name, key } = this.fresh(), { ok, status } = await make(ask, name, key), n = await this.kept(ask, name);
      return ok && n === 1 ? RIGHT : `it answers ${status}, and it is there ${n} times`;
    });
    if (!first) return;
    await this.check('sent again', 'no answer came, so the same request is sent again', 'one is kept, and the answer is the same', async () => {
      const ask = await this.visitor(0), { name, key } = this.fresh(), one = await make(ask, name, key), two = await make(ask, name, key);
      const n = await this.kept(ask, name);
      if (n !== 1) return `${n} are kept`;
      // A database may give the parts of the first answer back in another order: that is the same answer.
      return two.ok && isDeepStrictEqual(two.body, one.body) ? RIGHT : `the second answer is another one: ${two.status}`;
    });
    await this.check('at the same moment', `the same request comes ${AT_ONCE} times at once`, 'one is kept', async () => {
      const ask = await this.visitor(0);
      // A race may be won once by luck, so it is run three times.
      for (let round = 0; round < 3; round++) {
        const { name, key } = this.fresh();
        await mapBounded(Array.from({ length: AT_ONCE }), AT_ONCE, () => make(ask, name, key));
        const n = await this.kept(ask, name);
        if (n !== 1) return `${n} are kept`;
      }
      return RIGHT;
    });
    await this.check('something else', 'a number that was used comes with another request', 'it is refused, or it is kept as well', async () => {
      const ask = await this.visitor(0), a = this.fresh(), b = this.fresh();
      await make(ask, a.name, a.key);
      const said = await make(ask, b.name, a.key), n = await this.kept(ask, b.name);
      const old = JSON.stringify(said.body ?? '').includes(a.name) ? ': that is the answer to the first request' : '';
      if (said.ok && n === 0) return `it answers ${said.status}, all is well, and nothing was kept${old}`;
      if (n > 0) return RIGHT;
      const again = await make(ask, b.name, b.key);
      return again.ok && await this.kept(ask, b.name) === 1 ? RIGHT : `refused, and with a number of its own as well: ${again.status}`;
    });
    await this.check('somebody else', 'two people happen to send the same number', 'neither sees the answer of the other', async () => {
      const one = await this.visitor(0), two = await this.visitor(1), a = this.fresh(), b = this.fresh();
      await make(one, a.name, a.key);
      const said = await make(two, b.name, a.key);
      if (JSON.stringify(said.body ?? '').includes(a.name)) return 'the second one gets the answer of the first';
      return !said.ok || await this.kept(two, b.name) === 1 ? RIGHT : `it answers ${said.status}, and nothing was kept`;
    });
  }
}

export function isKeeper(v: unknown): v is Keeper {
  return isRecord(v) && typeof v['start'] === 'string' && ['enter', 'make', 'list'].every((k) => typeof v[k] === 'function');
}

export async function repeatDrill(keeper: Keeper, root: string): Promise<DrillReport> {
  const p = program({ start: keeper.start, ...(keeper.settings === undefined ? {} : { settings: keeper.settings }) }, root, HOME);
  try {
    const running = await p.start(), drill = new Drill(keeper, running.url);
    await drill.run();
    return { results: drill.results };
  } finally { p.close(); }
}
