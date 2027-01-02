// everyStop must find each kind of break by itself, name it, and refuse a run in which it tried nothing.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createApprovals, runSync, sqlite, type Ask, type Steps } from '../app/approvals/approvals.ts';
import { makeTmp } from '../../test-support/support.ts';
import { ActFailed, AnswerLost, everyStop, type Life, type Program } from './index.ts';

interface Shop { paid: string[]; row: string | null; tries: number }
const shop = (): Shop => ({ paid: [], row: null, tries: 0 });
const ports = (w: Shop, life: Life) => ({
  bank: life.on({
    pay: async (key: string) => { w.paid.push(key); },
    payOnce: async (key: string) => { if (!w.paid.includes(key)) w.paid.push(key); },
  }, 'bank'),
  db: life.on({ read: async () => w.row, save: async (row: string) => { w.row = row; } }, 'db'),
});
const paidOnce = (w: Shop): void => { assert.deepEqual([w.paid.length, w.row], [1, 'paid']); };

test('planted: money that goes out before it is written down is paid twice; with a key the bank knows, every break is right', async () => {
  const pay = (how: 'pay' | 'payOnce'): Program<Shop> => ({
    world: shop, holds: paidOnce,
    start: async (w, life) => { const { bank, db } = ports(w, life); if (await db.read() !== 'paid') { await bank[how]('k'); await db.save('paid'); } },
  });
  await assert.rejects(everyStop(pay('pay')), (e: Error) => {
    const expected = new RegExp(
      '^every stop: wrong in 3 of 10 runs\\n'
      + ' {2}stopped after act 2, bank\\.pay: .*\\n'
      + ' {2}answer lost of act 2, bank\\.pay: .*\\+ 2, - 1, .*\\n'
      + ' {2}refused at act 3, db\\.save: .*$',
    );
    assert.match(e.message, expected);
    return true;
  });
  const right = await everyStop(pay('payOnce'));
  assert.deepEqual(right.acts, ['db.read', 'bank.payOnce', 'db.save']);
  assert.ok(right.runs > 10, 'two breaks in a row are tried as well');
});

test('planted: what was started and never answered is left running; only a lost answer shows it, a stop does not', async () => {
  const program: Program<{ on: boolean }> = {
    world: () => ({ on: false }),
    start: async (w, life) => {
      const box = life.on({ start: async () => { w.on = true; }, stop: async () => { w.on = false; } }, 'box');
      if (life.nth > 0) { await box.stop(); return; }
      let started = false;
      try { await box.start(); started = true; } catch (e) { if (!(e instanceof AnswerLost)) throw e; }
      if (started) await box.stop();
    },
    holds: (w) => { assert.equal(w.on, false, 'left running'); },
  };
  assert.equal((await everyStop(program, { ways: ['stop'] })).runs, 5);
  await assert.rejects(everyStop(program), /wrong in 1 of 7 runs\n {2}answer lost of act 1, box\.start: left running true !== false$/);
});

test('planted: a repair that is itself stopped is found by the second break in a row, and by no single one', async () => {
  const program = (keepsNote: boolean): Program<{ note: boolean; a: number; b: number }> => ({
    world: () => ({ note: false, a: 1, b: 0 }),
    start: async (w, life) => {
      const db = life.on({
        note: async (is: boolean) => { w.note = is; }, take: async () => { w.a = 0; }, give: async () => { w.b = 1; },
      }, 'db');
      const repair = w.note;
      if (repair && !keepsNote) await db.note(false);
      if (!repair && w.b === 1) return;
      if (!repair && w.a === 0) return; // it believes that nothing is owed
      if (!repair) await db.note(true);
      await db.take(); await db.give(); await db.note(false);
    },
    holds: (w) => { assert.equal(w.a + w.b, 1, 'lost on the way'); },
  });
  assert.equal((await everyStop(program(false), { ways: ['stop'], breaks: 1 })).runs, 5);
  await assert.rejects(everyStop(program(false), { ways: ['stop'] }), /stopped after act 2, db\.take; then stopped after act 3, db\.note: lost on the way/);
  assert.ok((await everyStop(program(true), { ways: ['stop'] })).runs > 10);
});

test('a stopped program does nothing more: no catch, no finally and no other task of it reaches the outside', async () => {
  const program: Program<{ did: string[] }> = {
    world: () => ({ did: [] }),
    start: async (w, life) => {
      const out = life.on({ now: (what: string) => { w.did.push(what); return what; }, soon: async (what: string) => { w.did.push(what); } }, 'out');
      if (life.nth > 0) { assert.deepEqual(w.did, ['one'], 'the life before went on'); return; }
      try { out.now('one'); } catch { out.now('caught'); } finally { await out.soon('finally'); }
    },
    holds: () => {},
  };
  await assert.rejects(everyStop(program, { ways: ['stop'] }),
    /^Error: every stop: wrong in 1 of 3 runs\n {2}stopped after act 2, out\.soon: start 2 failed by itself: the life before went on/);
  await everyStop({
    world: () => ({ after: 0 }),
    start: async (w, life) => { await life.on({ save: async () => {} }, 'db').save(); w.after++; },
    holds: (w) => { assert.equal(w.after, 1); },
  }, { ways: ['stop'] });
});

const CONTRACT = pathToFileURL(join(import.meta.dirname, '../contract/contract.api.ts')).href;
/** A program in a folder of its own; `code` is the whole of it. */
const inFolder = (t: TestContext, code: string, holds: (dir: string) => void): Program<string> => ({
  world: () => {
    const dir = makeTmp(t, 'every-stop');
    writeFileSync(join(dir, 'p.mjs'), code);
    writeFileSync(join(dir, 'state.json'), '{"n":1}');
    return dir;
  },
  start: async (dir, life) => { await life.node(['p.mjs'], { cwd: dir }); },
  holds,
});
const isTwo = (dir: string): void => { assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), '{"n":2}'); };

test('planted, a real process: a file written in place is torn and its own next start throws on it; written whole it never is', async (t) => {
  const torn = `import { readFileSync, writeFileSync } from 'node:fs'; JSON.parse(readFileSync('state.json', 'utf8')); writeFileSync('state.json', '{"n":2}');`;
  await assert.rejects(everyStop(inFolder(t, torn, isTwo)),
    /wrong in 1 of 4 runs\n {2}stopped half way in act 1, fs\.writeFile state\.json: start 2 failed by itself: node p\.mjs ended with 1: SyntaxError: .*JSON/);
  const whole = `import { readFileSync } from 'node:fs'; import { writeFileWhole } from '${CONTRACT}';
    JSON.parse(readFileSync('state.json', 'utf8')); writeFileWhole('state.json', '{"n":2}');`;
  const right = await everyStop(inFolder(t, whole, isTwo), { atOnce: 2, ways: ['stop', 'half'] });
  assert.deepEqual(right.acts, ['fs.writeFile .state.json.#.tmp', 'fs.chmod .state.json.#.tmp', 'fs.rename state.json'],
    'the folder was there, so making it is no act');
});

test('a real process is killed, not asked to leave: nothing it kept for its end runs, and the start that waited for it is gone with it', async (t) => {
  const code = `import { writeFileSync } from 'node:fs'; process.on('exit', () => { writeFileSync('end', 'x'); }); writeFileSync('state.json', '2');`;
  const program = inFolder(t, code, () => {}), went = new Set<string>();
  let again = 0;
  await everyStop({ ...program, start: async (dir, life) => {
    if (life.nth > 0) { again++; assert.deepEqual([went.has(dir), existsSync(join(dir, 'end'))], [false, false]); return; }
    try { await life.node(['p.mjs'], { cwd: dir }); } finally { went.add(dir); }
  } }, { breaks: 1, ways: ['stop'], skip: (act) => act.endsWith(' end') });
  assert.equal(again, 1, 'the one stop there is was followed by a second start');
});

test('a real process: programs it runs, a copy cut in two and what it fetches are acts; its finally does not run', async (t) => {
  const asked: string[] = [];
  const server = createServer((request, response) => { asked.push(request.url ?? ''); response.end('ok'); });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.close(); });
  const address = server.address(), port = address !== null && typeof address === 'object' ? address.port : 0;
  const code = `import { execFile, spawnSync } from 'node:child_process'; import { promisify } from 'node:util';
    import { appendFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
    mkdirSync('out', { recursive: true }); mkdirSync('out', { recursive: true });
    try {
      if (!existsSync('out/ran')) { const r = spawnSync('touch', ['out/ran']); if (r.error) throw r.error; }
      if ((await promisify(execFile)('echo', ['hi'])).stdout !== 'hi\\n') throw new Error('changed');
      copyFileSync('state.json', 'copy.json');
      await (await fetch('http://127.0.0.1:${port}/tell')).text();
    } finally { appendFileSync('ends', 'x'); }`;
  const acts = (await everyStop(inFolder(t, code, (dir) => { assert.equal(readFileSync(join(dir, 'copy.json'), 'utf8'), '{"n":1}'); }), { breaks: 1 })).acts;
  assert.deepEqual(acts.map((a) => a.replace(/ #.*tell$/, ' tell')),
    ['fs.mkdir out', 'run touch out/ran', 'run echo hi', 'fs.copyFile copy.json', 'fetch tell', 'fs.appendFile ends']);
  assert.ok(asked.length > 1);
  await assert.rejects(everyStop(inFolder(t, code, (dir) => { assert.equal(readFileSync(join(dir, 'ends'), 'utf8'), 'x'); }), { breaks: 1 }),
    /answer lost of act 2, run touch out\/ran: .*\n(.*\n)*.*stopped after act 6, fs\.appendFile ends/);
});

test('a run that tried nothing, a world that is not the same twice, and a program that is wrong without a break are refused', async () => {
  const quiet = { world: () => ({}), start: () => {}, holds: () => {} };
  await assert.rejects(everyStop(quiet), /no act on the outside was seen, so nothing was tried/);
  let runs = 0;
  const one = (name: string) => async (w: Shop, life: Life) => { await life.on({ [name]: async () => { w.tries++; } }, 'db')[name]?.(); };
  const moving = { world: () => { runs++; return shop(); }, start: async (w: Shop, life: Life) => one(`act${runs}`)(w, life), holds: () => {} };
  await assert.rejects(everyStop(moving), /did other things before act 1 .*\(db\.act1 then, db\.act2 now\); the world must be the same each run/);
  await assert.rejects(everyStop({ ...quiet, start: one('save'), world: shop, holds: () => { throw new Error('never right'); } }),
    /wrong with nothing broken: never right/);
  await assert.rejects(everyStop({ ...quiet, start: () => { throw new Error('no table'); } }), /wrong with nothing broken: start 1 failed by itself: no table/);
  const plain = { world: shop, start: one('save'), holds: () => {} };
  await assert.rejects(everyStop(plain, { skip: () => true }), /nothing was tried/);
  await assert.rejects(everyStop(plain, { breaks: 1, limit: 3 }), /more than 3 runs/);
  assert.deepEqual(await everyStop(plain, { breaks: 1, limit: 4 }), { runs: 4, acts: ['db.save'] });
});

test('what the program sees: a lost answer and a refused act, each by its name, the way the port answers; its own errors stay its own', async () => {
  const heard: string[] = [];
  const program = (skip: string): Program<{ now: number; soon: number }> => ({
    world: () => ({ now: 0, soon: 0 }),
    start: async (w, life) => {
      class Port { readonly #w = w; get size(): number { return this.#w.now; } }
      const port = life.on(Object.assign(new Port(), {
        now: () => { w.now++; }, soon: async () => { w.soon++; }, no: async () => { throw new Error('closed'); },
      }), 'port');
      assert.equal(port.size, w.now, 'what is no call is handed on');
      const say = (what: string) => (e: unknown): void => {
        if (e instanceof AnswerLost || e instanceof ActFailed) {
          heard.push(`${what} ${e.name} ${e.message} ${w.now}${w.soon}`);
        } else {
          throw e;
        }
      };
      try { port.now(); } catch (e) { say('thrown')(e); }
      await port.soon().catch(say('answered'));
      await assert.rejects(port.no(), /^Error: closed$/);
    },
    holds: (w) => { if (skip === '') assert.ok(w.now + w.soon >= 1); },
  });
  const got = await everyStop(program(''), { breaks: 1, ways: ['lost', 'fail'] });
  assert.deepEqual(got.acts, ['port.now', 'port.soon'], 'a call that failed by itself is no act');
  assert.deepEqual(heard, [
    'thrown AnswerLost every stop: port.now happened and its answer never came 10',
    'thrown ActFailed every stop: port.now did not happen 00',
    'answered AnswerLost every stop: port.soon happened and its answer never came 11',
    'answered ActFailed every stop: port.soon did not happen 10',
  ]);
});

test('a real process: its output comes back, a second break counts from the first, and one that fails by itself is not taken for a broken one', async (t) => {
  const said: string[] = [];
  const once = await everyStop({ world: () => ({}), holds: () => {}, start: async (_w, life) => {
    said.push(await life.node(['-e', "require('node:fs').utimesSync('.', new Date(), new Date()); process.stdout.write('hello')"]));
  } }, { breaks: 1, ways: ['stop'] });
  assert.deepEqual([said, once.runs], [['hello', 'hello'], 2]);
  const two = `import { appendFileSync } from 'node:fs'; appendFileSync('a', 'x'); appendFileSync('b', 'x');`;
  assert.equal((await everyStop(inFolder(t, two, () => {}), { ways: ['stop'] })).runs, 1 + 2 + 2 + 2, 'after a stop at 1 or 2 there are two more places each');
  await assert.rejects(
    everyStop(inFolder(t, `${two} process.exitCode = 3;`, () => {})),
    /wrong with nothing broken: start 1 failed by itself: node p\.mjs ended with 3/,
  );
});

const APPROVAL_RULES = readFileSync(new URL('../app/approvals/approvals.sqlite.sql', import.meta.url), 'utf8');
test('approvals on SQLite: what was approved is sent at most once, and a lost send is unfinished', async () => {
  const ask: Ask = { scope: 's', kind: 'post', subject: 'p-1', body: 'hello' };
  const approvals = createApprovals({ needs: () => 1, mayApprove: () => true, ttlMs: 60_000 });
  const bot = { id: 'bot', human: false }, ann = { id: 'ann', human: true };
  const openDb = (): DatabaseSync => { const db = new DatabaseSync(':memory:'); db.exec(APPROVAL_RULES); return db; };
  const seen = await everyStop({
    world: () => ({ db: openDb(), sent: 0, unfinished: false }),
    start: async (w, life) => {
      const db = life.on({ run: sqlite(w.db) }, 'db'), post = life.on({ send: async () => { w.sent++; } }, 'post');
      const go = <T>(steps: Steps<T>): T => runSync(steps, (statement, params) => db.run(statement, params));
      try {
        const p = go(approvals.propose(ask, bot));
        if (p.state === 'waiting') go(approvals.decide({ scope: 's', id: p.id, digest: p.digest, by: ann, verdict: 'approve' }));
        const started = go(approvals.start(ask, bot));
        if (started.again) return;
        await post.send();
        go(approvals.finish('s', started.proposal.id, true, { sent: true }));
      } catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'APPROVAL_UNFINISHED')) throw e; w.unfinished = true; }
    },
    holds: (w) => { assert.ok(w.sent === 1 || (w.sent === 0 && w.unfinished), `sent ${w.sent} times, unfinished: ${w.unfinished}`); },
  });
  assert.ok(seen.runs > 100);
});

test('clone: prefix-snapshot forking matches full replay exactly at depth 1 and 2, skips prefix acts, and preserves nth/tried', async (t) => {
  // 1. Differential parity on passing and failing depth-1 & depth-2 programs (stop + lost + fail).
  const pay = (how: 'pay' | 'payOnce', withClone: boolean, counters?: { worlds: number; clones: number; reads: number }): Program<Shop> => ({
    world: () => { if (counters) counters.worlds++; return shop(); },
    ...(withClone ? { clone: (w) => { if (counters) counters.clones++; return structuredClone(w); } } : {}),
    start: async (w, life) => {
      const { bank, db } = ports(w, life);
      if (counters) counters.reads++;
      if (await db.read() !== 'paid') { await bank[how]('k'); await db.save('paid'); }
    },
    holds: paidOnce,
  });

  const plainErr = await everyStop(pay('pay', false)).catch((e: Error) => e.message);
  const cloneErr = await everyStop(pay('pay', true)).catch((e: Error) => e.message);
  assert.equal(cloneErr, plainErr, 'depth-1 failure output must match full replay byte-for-byte');

  const c0 = { worlds: 0, clones: 0, reads: 0 };
  await everyStop(pay('payOnce', true, c0), { breaks: 0 });
  assert.deepEqual([c0.worlds, c0.clones], [1, 0], 'breaks: 0 captures no snapshots');

  const c1 = { worlds: 0, clones: 0, reads: 0 };
  const r1 = await everyStop(pay('payOnce', true, c1), { breaks: 1, ways: ['stop'] });
  assert.equal(r1.runs, 4);
  assert.equal(c1.worlds, 1, 'stop forks never re-call world()');
  assert.equal(c1.clones, 3 + 3, '3 baseline snaps + 3 depth-1 forks, zero depth-1 captures');

  const cPlain = { worlds: 0, clones: 0, reads: 0 };
  const cFork = { worlds: 0, clones: 0, reads: 0 };
  const rPlain = await everyStop(pay('payOnce', false, cPlain), { breaks: 2 });
  const rFork = await everyStop(pay('payOnce', true, cFork), { breaks: 2 });
  assert.deepEqual(rFork, rPlain, 'depth-2 passing runs and acts match exactly');
  assert.ok(cFork.worlds < cPlain.worlds / 2, `resume+fork skipped >50% of world() calls: ${cFork.worlds} vs ${cPlain.worlds}`);
  assert.ok(cFork.reads < cPlain.reads, `skipped prefix acts: ${cFork.reads} vs ${cPlain.reads}`);

  // 2. Depth-2 repair bug + nth accuracy when lost is caught in nth=0 before stop vs stop->stop (nth=2).
  const repair = (withClone: boolean): Program<{ note: boolean; a: number; b: number; seenNth: number[] }> => ({
    world: () => ({ note: false, a: 1, b: 0, seenNth: [] }),
    ...(withClone ? { clone: structuredClone } : {}),
    start: async (w, life) => {
      w.seenNth.push(life.nth);
      const db = life.on({
        note: async (is: boolean) => { w.note = is; }, take: async () => { w.a = 0; }, give: async () => { w.b = 1; },
      }, 'db');
      const r = w.note;
      if (r) await db.note(false);
      if (!r && w.b === 1) return;
      if (!r && w.a === 0) return;
      if (!r) await db.note(true);
      await db.take(); await db.give(); await db.note(false);
    },
    holds: (w) => { assert.equal(w.a + w.b, 1, 'lost on the way'); },
  });
  const d2Plain = await everyStop(repair(false), { ways: ['stop'] }).catch((e: Error) => e.message);
  const d2Clone = await everyStop(repair(true), { ways: ['stop'] }).catch((e: Error) => e.message);
  assert.equal(d2Clone, d2Plain, 'depth-2 bug message matches full replay');

  // 3. Verify nth and tried semantics across caught-lost->stop (nth stays 1) and stop->uncaught-lost (restarts nth=2).
  const nthLog = (withClone: boolean): Promise<string[]> => {
    const seen: string[] = [];
    const prog: Program<{ step: number }> = {
      world: () => ({ step: 0 }),
      ...(withClone ? { clone: structuredClone } : {}),
      start: async (w, life) => {
        const io = life.on({ a: async () => { w.step++; }, b: async () => { w.step += 10; } }, 'io');
        try { await io.a(); } catch (e) { if (!(e instanceof AnswerLost)) throw e; }
        await io.b();
        seen.push(`${life.nth}:${w.step}`);
      },
      holds: () => {},
    };
    return everyStop(prog, { breaks: 2, ways: ['stop', 'lost'] }).then(() => seen.toSorted());
  };
  assert.deepEqual(await nthLog(true), await nthLog(false), 'life.nth and world state match across stop/lost combos');

  // 4. Uncaught failure on a forked restart must still report start 2 failed by itself (tried === before).
  const failAfterStop = (withClone: boolean): Program<{ x: number }> => ({
    world: () => ({ x: 0 }),
    ...(withClone ? { clone: structuredClone } : {}),
    start: async (w, life) => {
      if (life.nth > 0) throw new Error('boom-on-restart');
      await life.on({ step: async () => { w.x = 1; } }, 'io').step();
    },
    holds: () => {},
  });
  const fPlain = await everyStop(failAfterStop(false), { breaks: 1, ways: ['stop'] }).catch((e: Error) => e.message);
  const fClone = await everyStop(failAfterStop(true), { breaks: 1, ways: ['stop'] }).catch((e: Error) => e.message);
  assert.equal(fClone, fPlain, 'self-failing restart after forked stop matches full replay');

  // 5. Mixed life.node + life.on: once life.node runs, snapshotting disables so real-disk child state is never skipped.
  let nodeWorlds = 0;
  const mixed = await everyStop({
    world: () => {
      nodeWorlds++;
      const dir = makeTmp(t, 'every-stop-mixed');
      writeFileSync(join(dir, 'p.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('done', '1');");
      return { dir, tag: 0 };
    },
    clone: (w) => ({ ...w }),
    start: async (w, life) => {
      await life.node(['p.mjs'], { cwd: w.dir });
      await life.on({ mark: async () => { w.tag++; } }, 'mem').mark();
    },
    holds: (w) => { assert.equal(existsSync(join(w.dir, 'done')), true); assert.ok(w.tag >= 1); },
  }, { breaks: 1, ways: ['stop'] });
  assert.equal(nodeWorlds, mixed.runs, 'life.node disables snapshotting so every stop break replays cleanly');
});
