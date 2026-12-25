// Who may win a race, and what counts as the same answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { decide, differs, ENOUGH, isStrong, leftDiffers, linesOf, maskOf, plant, repeats } from './race.core.ts';
import type { Judge, Result } from './race.core.ts';

const judge: Judge = { planted: 10, seen: 9, missed: [], excused: 0, cases: 5, hidden: 0, seed: 1, laws: 0 };
const base: Omit<Result, 'name'> = { right: 5, asked: 5, wrong: [], each: 100, start: 0, readyMs: null, peakMb: 50, clock: [], spent: null };
const rounds = (x: number): number[] => Array.from({ length: ENOUGH }, () => x);
const run = (name: string, more: Partial<Result> = {}): Result => ({ name, ...base, ...more });

test('a winner is right everywhere, clearly cheaper, faster by the clock and not hungry; the best of those wins', () => {
  const today = run('today');
  const why = (more: Partial<Result>): string | undefined => decide(judge, today, [run('x', { each: 10, clock: [3, 3], ...more })]).against['x'];
  assert.equal(why({}), undefined);
  assert.match(why({ right: 4 }) ?? '', /wrong 1 of 5/);
  assert.match(why({ asked: 0, right: 0 }) ?? '', /asked nothing/);
  assert.match(why({ each: 90 }) ?? '', /1\.11 times less work/);
  assert.match(why({ clock: [3, 0.9, 0.8] }) ?? '', /no faster by the clock \(0\.90x\)/);
  assert.equal(why({ clock: [3, 0.4, 2] }), undefined, 'one round lost to a busy machine');
  assert.match(why({ peakMb: 165 }) ?? '', /165 MB where today needs 50/);
  // A server's work is out of the counter's sight: its cheap client says nothing, the clock decides.
  assert.match(why({ each: 1, readyMs: 9, clock: rounds(1.1) }) ?? '', /1\.10 times as fast by the clock/);
  assert.equal(decide(judge, today, [run('good', { each: 50, clock: [2] }), run('best', { each: 20, clock: [2] })]).winner, 'best');
  // The lines themselves: a fifth cheaper is enough, as fast is not faster, and twice today's memory and 64 MB is still allowed.
  assert.equal(decide(judge, run('today', { each: 120 }), [run('x', { each: 100, clock: [2] })]).winner, 'x');
  assert.match(why({ clock: [1, 1, 1] }) ?? '', /no faster by the clock \(1\.00x\)/);
  assert.equal(why({ peakMb: 164 }), undefined);
  assert.equal(decide({ ...judge, seen: 8 }, today, [run('good', { each: 50, clock: [2] })]).winner, null);
});

test('where work is not counted the rounds decide, and too few of them name nobody', () => {
  // The night of 25 Dec 2026 on a machine of GitHub's: `same` is today's own program, raced for one round.
  const own = run('today', { each: 65 }), same: Partial<Result> = { asked: 6, right: 6, each: 53, spent: [65 / 53], clock: [1.7] };
  const said = (more: Partial<Result>): ReturnType<typeof decide> => decide(judge, own, [run('same', { ...same, ...more })]);
  assert.deepEqual(said({}).against, { same: 'too few rounds to tell: it is judged by time, and that takes 15 rounds, not 1' });
  assert.equal(said({}).winner, null);
  const bad = [65 / 53, 1.3, 1.25, 1.4, 1.5, 1.3, 1.3], more = (n: number, x: number): number[] => Array.from({ length: n }, () => x);
  assert.match(said({ spent: [...bad, ...more(8, 1)], clock: rounds(1.7) }).against['same'] ?? '', /1\.00 times less work/);
  assert.equal(said({ spent: [...bad, 1.2, ...more(7, 1)], clock: rounds(1.7) }).winner, 'same', 'the middle one decides, not the single run before them');
  assert.match(said({ spent: rounds(1.5).slice(1), clock: rounds(1.7) }).against['same'] ?? '', /takes 15 rounds, not 14/);
  // A server is judged by the clock, whether the others were counted or not.
  assert.match(said({ readyMs: 9, spent: null, clock: [3, 3, 3] }).against['same'] ?? '', /takes 15 rounds, not 3/);
  assert.equal(said({ readyMs: 9, spent: null, clock: rounds(3) }).why, 'right all 6 times, 3.0 times as fast by the clock');
  assert.equal(said({ spent: rounds(2), clock: rounds(3) }).why, 'right all 6 times, 2.0 times less work');
  // Two in the middle: halfway, so the better one does not speak for both.
  assert.match(said({ spent: [...more(8, 1), ...more(8, 1.3)], clock: rounds(2) }).against['same'] ?? '', /1\.15 times less work/);
});

test('excuses are for a few planted mistakes, never for most of them', () => {
  const strong = (seen: number, excused: number): boolean => isStrong({ ...judge, seen, excused });
  assert.equal(isStrong({ ...judge, planted: 12, seen: 9, excused: 3 }), true, 'a quarter is still a few');
  assert.deepEqual([strong(9, 0), strong(8, 0), strong(8, 2), strong(6, 4), strong(0, 10)], [true, false, true, false, false]);
});

test('what cannot repeat itself is not compared, and must not repeat itself either', () => {
  const say = (out: string, code: number | null = 0, err = ''): { code: number | null; out: string; err: string } => ({ code, out, err });
  const mask = maskOf(say('total 5\ntook 12 ms'), say('total 5\ntook 9 ms'));
  assert.equal(differs('a', say('total 5\ntook 12 ms'), say('total 5\ntook 1 ms'), mask), null);
  assert.match(differs('a', say('total 5\ntook 12 ms'), say('total 6\ntook 12 ms'), mask)?.said ?? '', /total 6/);
  assert.match(differs('a', say('x'), say('x', 1, 'broken'))?.said ?? '', /exit 1: broken/);
  assert.match(differs('a', say('x'), say('x\ny'))?.today ?? '', /nothing more/);
  const long = differs('a', say('x'.repeat(900)), say('y'.repeat(900)));
  assert.deepEqual([long?.today.length, long?.said.length], [200, 200], 'a report stays readable');
  const ids = [say('id 9f86d081'), say('id 2c26b46b')] as const;
  assert.match(repeats('a', ids, [say('id 5891b5b5'), say('id 5891b5b5')])?.said ?? '', /both times/);
  assert.equal(repeats('a', ids, [say('id 5891b5b5'), say('id e258d248')]), null);
  assert.equal(repeats('a', [say('took 12 ms'), say('took 9 ms')], [say('took 1 ms'), say('took 1 ms')]), null);
});

test('files left behind are compared by name and content, less what today\'s version cannot repeat', () => {
  const left = (files: Readonly<Record<string, string>>): ReadonlyMap<string, string> => new Map(Object.entries(files));
  const one = left({ 'a.txt': '1', 'log': 'x', 'tmp-1': 'p' }), two = left({ 'a.txt': '1', 'log': 'y', 'tmp-2': 'p' });
  assert.equal(leftDiffers(one, two, left({ 'a.txt': '1', 'log': 'z', 'tmp-3': 'p' })), null);
  assert.match(leftDiffers(one, two, left({ 'a.txt': '2', 'log': 'z', 'tmp-3': 'p' }))?.at ?? '', /a\.txt/);
  assert.match(leftDiffers(one, two, left({ 'a.txt': '1', 'tmp-3': 'p' }))?.at ?? '', /log/);
  assert.match(leftDiffers(one, two, left({ 'a.txt': '1', 'log': 'z' }))?.said ?? '', /0 more/);
});

test('mistakes are planted in the lines of the function that is raced, and nowhere else', () => {
  const source = 'const a = 1;\nexport function f(\n  x: number,\n): number {\n  return x;\n}\nexport const g = (): number => 2;\nconst z = 3;\n';
  assert.deepEqual([linesOf(source, 'f'), linesOf(source, 'g'), linesOf('a\nb', undefined)], [[2, 6], [7, 7], [1, 2]]);
  const first = 'export const g = (): number => 2;\nexport function f(): number {\n  return 1;\n}\nconst z = 3;\n';
  assert.deepEqual([linesOf(first, 'g'), linesOf(first, 'f')], [[1, 1], [2, 4]], 'the first line of a file is a line like any other');
  assert.deepEqual(plant('f.ts', first, linesOf(first, 'f')).map((m) => [m.line, m.to]), [[3, 'return 2;']]);
});

test('every slip a line allows is planted once, and none in words, comments or imports', () => {
  const source = "import { a } from './a1.ts';\n// 1 < 2\nif (n > 0 && ok === true) throw new Error('at 1 or 2');\n";
  assert.deepEqual(plant('f.ts', source, [1, 4]).map((m) => m.to), [
    "if (n > 0 && ok !== true) throw new Error('at 1 or 2');", "if (n >= 0 && ok === true) throw new Error('at 1 or 2');",
    "if (n > 0 || ok === true) throw new Error('at 1 or 2');", "if (n > 0 && ok === false) throw new Error('at 1 or 2');",
    "if (n > 1 && ok === true) throw new Error('at 1 or 2');",
  ]);
  const slips = {
    'a === b': 'a !== b', 'a !== b': 'a === b', 'a <= b': 'a < b', 'a >= b': 'a > b', 'a < b': 'a <= b', 'a > b': 'a >= b', 'a && b': 'a || b',
    'a || b': 'a && b', 'a + b': 'a - b', 'a - b': 'a + b', 'a * b': 'a + b', 'a / b': 'a * b', 'a % b': 'a / b', 'a += b': 'a -= b', 'a -= b': 'a += b',
    'f(true)': 'f(false)', 'f(false)': 'f(true)', 'a.every(f)': 'a.some(f)', 'a.some(f)': 'a.every(f)', 'Math.min(a, b)': 'Math.max(a, b)',
    'Math.max(a, b)': 'Math.min(a, b)', 'f(41)': 'f(42)',
  };
  for (const [line, slip] of Object.entries(slips)) assert.deepEqual(plant('f.ts', line, [1, 1]).map((m) => m.to), [slip], line);
  assert.equal(plant('f.ts', source, [3, 3])[0]?.body, source.replace(' === ', ' !== '));
});
