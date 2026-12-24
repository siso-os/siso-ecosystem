// The order, and the rehearsal that checks it, against a pretend site that keeps count of all that can go wrong.
import assert from 'node:assert/strict';
import test from 'node:test';
import { back, forward, rehearse } from './index.ts';
import type { Moves, Version, World } from './index.ts';

interface Site extends World { readonly log: string[]; readonly down: Set<Version> }
/** `slip` changes the moves to plant a mistake in them. Every call takes one tick, and a tick is 100 ms. */
function site(slip: (m: Moves, s: Site) => Partial<Moves> = () => ({})): Site {
  const up = new Set<Version>(['old']), work = new Set<Version>(['old']), log: string[] = [], down = new Set<Version>();
  let to: Version = 'old', armed = false, most = 1, gap = 0, longest = 0;
  const tick = (what: string): Promise<void> => {
    log.push(what);
    most = Math.max(most, work.size);
    gap = up.has(to) && !down.has(to) ? 0 : gap + 100;
    longest = Math.max(longest, gap);
    return Promise.resolve();
  };
  const plain: Moves = {
    check: () => { log.push('check'); return Promise.resolve(null); }, save: () => tick('save'),
    arm: () => { armed = true; return tick('arm'); }, disarm: () => { armed = false; return tick('disarm'); },
    start: (v) => { up.add(v); return tick(`start ${v}`); }, stop: (v) => { up.delete(v); return tick(`stop ${v}`); },
    startWork: (v) => { work.add(v); return tick(`start work ${v}`); }, stopWork: (v) => { work.delete(v); return tick(`stop work ${v}`); },
    point: (v) => { to = v; return tick(`point ${v}`); },
    ask: async (v, where) => {
      await tick(`ask ${v} ${where}`);
      if (down.has(v) || !up.has(v)) return `the ${v} one does not answer`;
      if (where === 'public' && to !== v) return `visitors are at the ${to} one`;
      return where === 'work' && !work.has(v) ? `the ${v} one does no work` : null;
    },
  };
  const s: Site = {
    log, down, moves: plain,
    undoComes: async () => { if (armed) await back({ ...plain, ...slip(plain, s) }, 'the time was up'); },
    standing: () => Promise.resolve({
      serving: up.has(to) && !down.has(to) ? to : null, working: [...work], mostWorking: most, longestGapMs: longest,
      lost: 0 }),
    close: () => Promise.resolve(),
  };
  return { ...s, moves: { ...plain, ...slip(plain, s) } };
}

test('the new one is asked before anyone goes there, and the old one stays until it has served', async () => {
  const s = site();
  assert.deepEqual(await forward(s.moves), { at: 'new' });
  assert.deepEqual(s.log,
    ['check', 'save', 'arm', 'start new', 'ask new beside', 'stop work old', 'point new',
    'ask new public', 'start work new', 'ask new work', 'stop old', 'disarm']);
  s.log.length = 0;
  assert.deepEqual(await back(s.moves), { at: 'old', why: 'it was asked for' });
  assert.deepEqual(s.log,
    ['start old', 'ask old beside', 'stop work new', 'point old', 'ask old public', 'start work old', 'ask old work',
    'stop new', 'disarm']);
});

test('a check that says no changes nothing at all', async () => {
  const s = site(() => ({ check: () => Promise.resolve('the disk is full') }));
  assert.deepEqual(await forward(s.moves), { at: 'old', why: 'the disk is full' });
  assert.deepEqual(s.log, []);
});

test('a new one that never answers sends nobody there, and says why', async () => {
  const s = site();
  s.down.add('new');
  assert.deepEqual(await forward(s.moves), { at: 'old', why: 'the new one does not answer' });
  assert.ok(!s.log.includes('point new') && s.log.at(-1) === 'disarm');
});

test('going back to an old one that is dead leaves the new one serving and working', async () => {
  const s = site();
  await forward(s.moves);
  s.down.add('old');
  const end = await back(s.moves, 'a bad feeling');
  assert.deepEqual(end, { at: 'unsure', why: 'a bad feeling; and going back: the old one does not answer' });
  const { serving, working } = await s.standing();
  assert.deepEqual([serving, working], ['new', ['new']]);
});

test('failed or killed at any step, before or after it took effect, the site ends whole', async () => {
  const r = await rehearse({ world: () => Promise.resolve(site()), gapMs: 0 });
  assert.deepEqual(r.rows.filter((row) => !row.ok), []);
  assert.equal(r.rows.length, 1 + (12 + 9) * 4, 'there and back, then every step four ways');
  assert.equal(new Set(r.rows.map((row) => row.run)).size, r.rows.length);
  assert.ok(r.rows.some((row) => row.run === 'going, killed after "point new"'));
  assert.equal((await rehearse({ world: () => Promise.resolve(site()), gapMs: 0, steps: [6] })).rows.length, 9);
});

test('the rehearsal finds each mistake a site can have, and names it', async () => {
  const mistakes: readonly (readonly [string, RegExp, () => Site])[] = [
    ['the undo is never really set', /the new one serves, not the old|nobody|background work/, () => site(() => ({ arm: () => Promise.resolve() }))],
    ['the undo is never taken off', /the old one serves, not the new one/, () => site(() => ({ disarm: () => Promise.resolve() }))],
    ['old work is left running', /two versions did background work/, () => site(() => ({ stopWork: () => Promise.resolve() }))],
    ['visitors are never moved', /it said "old"/, () => site((m) => ({ point: () => m.point('old') }))],
    ['the old one is stopped too soon', /without an answer/, () => site((m) => ({ stopWork: async (v) => { await m.stop(v); await m.stopWork(v); } }))],
    ['the old one cannot be started again', /nobody answers|the new one serves|it said "unsure"/,
      () => site((m) => ({ start: (v) => (v === 'old' ? Promise.resolve() : m.start(v)) }))],
  ];
  for (const [name, says, world] of mistakes) {
    const r = await rehearse({ world: () => Promise.resolve(world()), gapMs: 0 });
    assert.ok(!r.ok && r.rows.some((row) => row.wrong.some((w) => says.test(w))), `${name}: ${JSON.stringify(r.rows.filter((row) => !row.ok).slice(0, 3))}`);
  }
  const lossy = await rehearse({ world: () => Promise.resolve({ ...site(),
    standing: async () => ({ ...await site().standing(), lost: 2 }) }),
    gapMs: 0, steps: [] });
  assert.ok(lossy.rows[0]?.wrong.includes('2 saved things are gone'));
});
