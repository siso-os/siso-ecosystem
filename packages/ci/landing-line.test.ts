// SPDX-License-Identifier: MIT
// Catches: a change that lands on files nobody checked, a good change that never lands, a change that is called red for another's fault, more checks
// than places, and a guess that keeps a first check waiting. The rule itself is proved (formal/landing-core); here a small world lives by its
// answers, in every order of events: a check ends or dies, a push, a landing beside the line, a take-back, main red, a change
// that goes away. A merge is asked for and comes later or never, so whoever asked may stand still or die in between.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { landingLine, type LineAnswer, type LineCheck, type LineFacts, type WaitingChange } from './landing-line.ts';

const change = (pr: number, more: Partial<WaitingChange> = {}): WaitingChange => ({ pr, commit: `c${String(pr)}`, repair: false, overtaken: 0, ...more });
const check = (commit: string, on: string, makes: string, state: LineCheck['state'], first = false): LineCheck => ({ commit, on, makes, state, first });
const facts = (more: Partial<LineFacts>): LineFacts => ({ main: 'm', red: false, held: true, room: 3, waiting: 0, line: [], checks: [], ...more });
const words = (a: LineAnswer): string[] => a.line.map((l) => `${l.word}${l.now ? '!' : ''} ${l.files}`);
const A = check('c1', 'm', 'mA', 'green', true), B = check('c2', 'old', 'oldB', 'green', true), C = check('c3', 'old', 'oldC', 'green', true);

test('three deep: the first lands, the next are checked on what those before them make', () => {
  const line = [change(1), change(2), change(3), change(4)], firsts = [{ ...A, on: 'old' }, B, C, check('c4', 'old', 'oldD', 'green', true)];
  assert.deepEqual(words(landingLine(facts({ line, checks: firsts }))), ['check! m', 'behind m', 'behind m', 'behind m']);
  const a = check('c1', 'm', 'mA', 'running'), b = check('c2', 'mA', 'mAB', 'running'), c = check('c3', 'mAB', 'mABC', 'green');
  assert.deepEqual(words(landingLine(facts({ line, checks: [...firsts, a] }))), ['runs m', 'guess! mA', 'behind m', 'behind m']);
  assert.deepEqual(words(landingLine(facts({ line, checks: [...firsts, a, b] }))), ['runs m', 'behind m', 'guess! mAB', 'behind m']);
  assert.deepEqual(words(landingLine(facts({ line, checks: [...firsts, a, b, c] }))), ['runs m', 'behind m', 'behind m', 'behind m']);
  assert.deepEqual(words(landingLine(facts({ main: 'mA', line: line.slice(1), checks: [...firsts, { ...b, state: 'green' }, c] }))),
    ['land mAB', 'behind mA', 'guess! mABC']);
});
test('who does not hold the lock is told to take it; a red main lets only a repair through', () => {
  assert.deepEqual(words(landingLine(facts({ held: false, line: [change(1)], checks: [A] }))), ['lock mA']);
  const line = [change(2), change(1, { repair: true })];
  assert.deepEqual(words(landingLine(facts({ red: true, line, checks: [A, { ...B, on: 'm', makes: 'mB' }] }))), ['main-red m', 'land mA']);
});
test('while a merge is open, whoever asked for it, only that change may land', () => {
  const line = [change(1), change(2)], checks = [{ ...A, on: 'n', makes: 'nA' }, { ...B, on: 'm', makes: 'mB' }];
  assert.deepEqual(words(landingLine(facts({ asked: true, line, checks }))), ['check! m', 'lock mB']);
  assert.deepEqual(words(landingLine(facts({ asked: true, line: [change(2)], checks }))), ['land mB']);
});
test('main has other files than the last landing promised: they are checked, once', () => {
  const other = facts({ main: 'x', promised: 'mA' });
  assert.equal(landingLine(other).main, 'check it now');
  assert.equal(landingLine({ ...other, room: 0 }).main, 'check it, no room');
  const look = [check('look', 'm', 'x', 'running')], said = landingLine({ ...other, checks: look });
  assert.deepEqual([said.main, said.end], ['fine', []]);
  assert.equal(landingLine(facts({ main: 'mA', promised: 'mA' })).main, 'fine');
});

/** The small world: main is the list of commits that it has; a change is good, or it is `bad` beside certain others. */
interface World {
  main: string[]; red: boolean; line: WaitingChange[]; checks: LineCheck[]; others: number;
  /** A merge that was asked for: the commit, and what main should then have. It comes, whatever happens to who asked. */
  open: { commit: string; told: string } | null;
  promised: string | null;
  /** Somebody else's door moved main: the one way to files that nobody checked. */
  beside: boolean;
}
type Bad = (commits: readonly string[]) => 'red' | 'cannot' | null;
const files = (commits: readonly string[]): string => [...commits].sort().join('+'), parts = (tree: string): string[] => tree.split('+');
const PLACES = 2, LOOK = 'look';
const running = (w: World): number => w.checks.filter((c) => c.state === 'running').length;

/** The shell asks and does what it is told, until there is nothing to do. Every promise is asked of the world here, not of the answer. */
function act(w: World, bad: Bad): void {
  for (let round = 0; ; round++) {
    assert.ok(round < 30, `it never comes to rest: ${JSON.stringify(w)}`);
    const main = files(w.main), room = PLACES - running(w), { open, promised } = w;
    const first = (l: WaitingChange): number => l.commit === open?.commit ? 0 : 1;
    const line = w.line.toSorted((a, b) => first(a) - first(b)), asked = line[0] !== undefined && first(line[0]) === 0;
    const said = landingLine({ main, red: w.red, held: true, asked, room, waiting: w.others, line, checks: w.checks, ...(promised !== null && { promised }) });
    let did = false;
    const looked = w.checks.some((c) => c.makes === main && c.state !== 'died');
    if (promised !== null && promised !== main && !looked) assert.notEqual(said.main, 'fine', 'nobody checked main, and nobody says so');
    if (said.main !== 'fine') assert.ok(w.beside, 'main has files that nobody checked, and only our own door was used');
    if (said.main === 'check it now') {
      w.checks = [...w.checks.filter((c) => c.commit !== LOOK), check(LOOK, 'm', main, 'running')];
      did = true;
    }
    for (const c of said.end) {
      const own = w.line.some((l) => l.commit === c.commit), before = w.checks.find((x) => x.first && x.commit === c.commit)?.state;
      assert.ok(!own || c.on !== main || before !== 'green', 'it ends the check that a change needs to land');
      assert.notEqual(c.makes, main, 'it ends the look at main');
      w.checks = w.checks.filter((x) => x !== c);
      did = true;
    }
    for (const l of said.line) {
      const own = w.checks.filter((c) => c.commit === l.commit);
      if (l.word === 'red') {
        assert.ok(own.some((c) => (c.state === 'red' || c.state === 'cannot') && (c.first || c.on === main)), 'red for the fault of another');
        w.line = w.line.filter((x) => x.commit !== l.commit);
        did = true;
      } else if (l.word === 'land') {
        assert.ok(own.some((c) => c.state === 'green' && c.on === main && c.makes === l.files), 'it lands on files that nobody checked');
        assert.ok(own.some((c) => c.state === 'green' && c.first), 'it lands before its first check is green');
        assert.ok(!w.red || w.line.some((x) => x.commit === l.commit && x.repair), 'it lands on a red main');
        assert.ok(!asked || open?.commit === l.commit, 'it lands while the merge of another is open');
        assert.equal(bad(parts(l.files)), null);
        did = !asked;
        w.open = { commit: l.commit, told: l.files };
        if (did) break;
      } else if (l.now && !did) {
        const guess = l.word === 'guess' || l.word === 'beside', on = l.files;
        if (guess) assert.equal(w.others, 0, 'a guess while a first check waits');
        const with_it = [...parts(on), l.commit], wrong = bad(with_it), whole = l.word === 'first';
        w.checks = [...w.checks.filter((c) => !(c.commit === l.commit && c.on === on && c.state === 'died')),
          check(l.commit, on, files(with_it), !whole && wrong === 'cannot' ? 'cannot' : 'running', whole)];
        did = true;
        break;
      }
    }
    assert.ok(running(w) <= PLACES, 'more checks than places');
    if (!did) return;
  }
}
/** GitHub takes the commit that was named, on whatever main then is. A commit that is no longer the change's own it refuses. */
function merge(w: World): Partial<World> {
  const { open, line } = w, place = line.findIndex((x) => x.commit === open?.commit), own = line[place];
  if (open === null || own === undefined) return { open: null };
  const main = [...w.main, open.commit];
  assert.ok(w.beside || files(main) === open.told, 'main is not what was checked, and only our own door was used');
  const rest = line.filter((x) => x !== own).map((x, i) => i < place ? { ...x, overtaken: x.overtaken + 1 } : x);
  return { main, promised: open.told, line: rest, open: null, red: w.red && !own.repair };
}
/** Everything that can happen next. */
function events(w: World, bad: Bad): World[] {
  const out: World[] = [], add = (more: Partial<World>): void => { out.push({ ...w, ...more }); };
  w.checks.forEach((c, i) => {
    if (c.state !== 'running') return;
    const ends = (state: LineCheck['state']): void => { add({ checks: w.checks.map((x, k) => k === i ? { ...x, state } : x) }); };
    ends(bad(parts(c.makes)) === null ? 'green' : 'red');
    ends('died');
  });
  for (const l of w.line) {
    if (!l.commit.endsWith("'")) add({ line: w.line.map((x) => x === l ? { ...x, commit: `${x.commit}'` } : x) });
    add({ line: w.line.filter((x) => x !== l) });
  }
  if (w.open !== null) {
    add(merge(w));
    add({ open: null });
  }
  if (!w.main.includes('beside')) add({ main: [...w.main, 'beside'], beside: true });
  if (w.main.length > 1) add({ main: w.main.slice(0, -1), beside: true });
  add({ red: !w.red });
  add({ others: 1 - w.others });
  return out;
}
/** From here on nothing goes wrong any more: every check that runs ends. All that are good must land. */
function calm(from: World, bad: Bad): void {
  const w: World = { ...from, red: false, others: 0 };
  for (let k = 0; k < 40; k++) {
    act(w, bad);
    const c = w.checks.find((x) => x.state === 'running');
    if (w.open !== null) {
      Object.assign(w, merge(w));
      continue;
    }
    if (c === undefined) break;
    w.checks = w.checks.map((x) => x === c ? { ...x, state: bad(parts(c.makes)) === null ? 'green' : 'red' } : x);
  }
  assert.deepEqual(w.line, [], `someone waits for ever: ${JSON.stringify(w)}`);
}
/** Every world that `deep` events lead to, each once. */
function everyOrder(start: World, bad: Bad, deep: number): number {
  let edge = [start];
  const seen = new Set<string>();
  for (let d = 0; d <= deep; d++) {
    const next: World[] = [];
    for (const from of edge) {
      const w = { ...from };
      act(w, bad);
      const key = JSON.stringify([w.main, w.red, w.line, w.checks.map((c) => JSON.stringify(c)).sort(), w.others, w.open, w.promised, w.beside]);
      if (seen.has(key)) continue;
      seen.add(key);
      calm(w, bad);
      if (d < deep) next.push(...events(w, bad));
    }
    edge = next;
  }
  return seen.size;
}
const clean = (c: string): string => c.replace("'", '');
const WORLDS: Readonly<Record<string, Bad>> = {
  'all are good': () => null,
  'the first is red': (c) => c.some((x) => clean(x) === 'c1') ? 'red' : null,
  'the second needs a file that only the first brings': (c) => c.some((x) => clean(x) === 'c2') && !c.some((x) => clean(x) === 'c1') ? 'red' : null,
  'the third does not merge with the first': (c) => c.some((x) => clean(x) === 'c3') && c.some((x) => clean(x) === 'c1') ? 'cannot' : null,
};
const NEW: World = {
  main: ['m'], red: false, line: [change(1), change(2), change(3)], checks: [], others: 0, open: null, promised: null, beside: false,
};
/** Their first checks are done, on an older main, and the second is a repair. */
const MIDWAY: World = {
  ...NEW, line: [change(1), change(2, { repair: true }), change(3, { overtaken: 1 })],
  checks: ['c1', 'c2', 'c3'].map((c) => check(c, 'old', `${c}+old`, 'green', true)),
};
for (const [name, bad] of Object.entries(WORLDS)) {
  test(`every order of four events, when ${name}`, () => {
    for (const start of [NEW, MIDWAY]) {
      const many = everyOrder(start, bad, 4);
      assert.ok(many > 500, `only ${String(many)} worlds`);
    }
  });
}
