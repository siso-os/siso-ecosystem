// The race's rules, with the programs answered for: no process starts here. race-runs.test.ts holds real programs to the same rules.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { field, parseJson } from '../contract/contract.api.ts';
import { race, render } from './index.ts';
import type { Race, Settings } from './index.ts';

type Run = NonNullable<Settings['run']>;
const folder = (files: Readonly<Record<string, string>>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'race-rules-'));
  test.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const [name, body] of Object.entries(files)) { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), body); }
  return dir;
};
const copy = (from: string, to: string): void => { cpSync(from, to, { recursive: true }); };
const told = (stdout: string, cpuMs: number): Awaited<ReturnType<Run>> =>
  ({ code: 0, stdout, stderr: '', cost: { instructions: null, cpuMs, wallMs: cpuMs, peakMb: null } });

test('the hidden cases catch one that learned the open ones, and today\'s version is asked behind the fence', async () => {
  const dir = folder({ 'today.ts': `export function weeks(days: number): number {
  if (days < 0) throw new RangeError('no such stretch');
  return Math.floor(days / 7);
}
` });
  const known: Readonly<Record<string, string>> = { 0: '0', 7: '1', 13: '1', '-1': '{"throws":"RangeError"}' };
  const right = (n: number): string => (n < 0 ? known['-1'] ?? '' : String(Math.floor(n / 7)));
  const by: Readonly<Record<string, (n: number) => string>> = { right, learned: (n) => known[n] ?? '5' }, commands = new Set<string>();
  const run: Run = async (cmd, { cwd, input = '' }) => {
    const asked = input.split('\n').filter(Boolean).map((l) => Number([parseJson(l)].flat()[0])), rival = by[cmd[0] ?? ''];
    if (rival) return told(asked.map(rival).join('\n'), asked.length / 100);
    commands.add(cmd.slice(1, 3).join(' '));
    const [file = '', fn = ''] = cmd.slice(-2), weeks: unknown = field(await import(pathToFileURL(join(cwd, file)).href), fn);
    assert.ok(typeof weeks === 'function');
    const answer = (n: number): unknown => { try { return weeks(n); } catch (e) { return { throws: field(e, 'name') }; } };
    return told(asked.map((n) => JSON.stringify(answer(n))).join('\n'), asked.length);
  };
  const spec: Race = {
    name: 'weeks', today: { file: 'today.ts', fn: 'weeks' }, rivals: { right: { run: ['right'] }, learned: { run: ['learned'] } },
    cases: [[0], [7], [13], [-1]], make: (r) => [r.int(-3, 400)], made: 0, hidden: 60, edits: 8,
  };
  const r = await race(spec, { folder: dir, seed: 11, rounds: 1, run, copy }), [ahead, learned] = r.rivals;
  assert.equal(r.verdict.winner, 'right', render(r));
  assert.deepEqual([r.judge.seen, r.judge.hidden, ahead?.right, ahead?.asked], [r.judge.planted, 60, 64, 64], render(r));
  assert.ok(learned && learned.right >= 4 && learned.right < learned.asked, render(r));
  assert.ok(readFileSync(join(dir, 'cases.jsonl'), 'utf8').trim().split('\n').length >= 1, 'what fooled somebody once is asked from now on');
  assert.deepEqual([...commands], ['--permission --allow-fs-read=*'], 'it can read and nothing else');
});

test('one that answers from yesterday\'s code is wrong from the first edit on, and one that follows is right', async () => {
  const dir = folder({ 'tree/size.ts': 'export const big = (n: number): boolean => n > 10;\n' }), warm = new Map<string, string>();
  const run: Run = async (cmd, { cwd }) => {
    const now = readFileSync(join(cwd, 'size.ts'), 'utf8'), [who = '', n = ''] = cmd, code = who === 'stale' ? warm.get(who) ?? now : now;
    warm.set(who, code);
    const { groups } = /n (?<op>\S+) (?<than>\d+)/.exec(code) ?? {}, a = Number(n), b = Number(groups?.['than']);
    return told(`${String(groups?.['op'] === '>' ? a > b : groups?.['op'] === '>=' ? a >= b : a < b)} ${String(b)}`, who === 'today' ? 9 : 1);
  };
  const spec: Race = {
    name: 'follow', tree: 'tree', today: { run: ['today'] }, follows: true, edit: ['size.ts'], cases: [[10], [11]], edits: 2,
    rivals: { same: { run: ['same'] }, stale: { run: ['stale'] } },
  };
  const r = await race(spec, { folder: dir, seed: 5, rounds: 1, run, copy }), [same, stale] = r.rivals;
  assert.deepEqual([r.judge.seen, same?.wrong.length, same?.right], [r.judge.planted, 0, same?.asked], render(r));
  assert.ok(stale && stale.wrong.length > 0 && stale.wrong.every((w) => w.at.includes(' after size.ts:1 changed')), render(r));
  assert.equal(r.verdict.winner, 'same', render(r));
});
