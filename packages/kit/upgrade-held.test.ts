// What a newer Bedrock finds in old code (upgrade-held.ts): held in the change that brings it, and never a way past a check.
//   TZ=UTC node --test packages/kit/upgrade-held.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { field, isRecord, parseJson } from '../contract/contract.api.ts';
import type { V2Finding } from '../gates/index.ts';
import { here } from '../../test-support/here.ts';
import { makeTmp, put } from '../../test-support/support.ts';
import { doctorReport, init, main as kitMain, sync } from './kit.ts';
import { applyUpgradeHeld, mayHoldOnUpgrade, UPGRADE_HELD, upgradedMain } from './upgrade-held.ts';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', [...ID, '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (dir: string, why: string): void => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '--allow-empty', '-m', why); };
const finding = (rule: string, file: string, line: number): V2Finding =>
  ({ gate: 'x', rule, file, line, message: 'm', fix: 'f', see: 's', severity: 'error', kind: 'safety' });
/** The new release's check: every line with BAD in it. */
const check = (dir: string, files = ['a.ts', 'b.ts'], rule = 'newer/bad'): V2Finding[] => files.flatMap((f) =>
  (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '').split('\n').flatMap((l, i) => (l.includes('BAD') ? [finding(rule, f, i + 1)] : [])));
const lock = (minor: number): Record<string, unknown> => ({ kitVersion: `3.${minor}.0`, bedrockRef: String(minor).padStart(40, '0') });
const rules = (fs: readonly V2Finding[]): string[] => fs.map((f) => f.rule);
const left = (dir: string, found = check(dir)): string[] => { const r = applyUpgradeHeld(dir, found); return [...rules(r.findings), ...rules(r.problems)]; };

/** A green trunk on release 1 with two old faults nobody checked for yet, and a branch that only moves the pin to release 2. */
function upgrading(t: TestContext): string {
  const dir = makeTmp(t, 'upgrade');
  git(dir, 'init', '-q', '-b', 'main');
  put(dir, { 'a.ts': 'one BAD\nfine\n', 'b.ts': 'fine\ntwo BAD\n', 'kit.lock': lock(1) });
  commit(dir, 'trunk');
  git(dir, 'checkout', '-qb', 'kit/edge');
  put(dir, { 'kit.lock': lock(2) });
  return dir;
}
/** The upgrade lands on the trunk, and the next change starts from there. */
function land(dir: string): void {
  commit(dir, 'upgrade');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'merge', '-q', '--ff-only', 'kit/edge');
  git(dir, 'checkout', '-qb', 'work');
}
const marks: boolean[] = [];
const upgraded = async (dir: string, mode: string, found = check(dir)): Promise<number> => {
  const { stdout } = process, say = stdout.write.bind(stdout);
  stdout.write = () => true;
  try { return await upgradedMain(dir, mode, () => Promise.resolve(found), (on) => { marks.push(on); }); } finally { stdout.write = say; }
};
const entries = (dir: string): string[] => {
  const all = field(parseJson(readFileSync(join(dir, UPGRADE_HELD), 'utf8')), 'entries');
  assert.ok(Array.isArray(all));
  return all.map(String);
};
const handWrite = (dir: string, all: readonly string[]): void => { put(dir, { [UPGRADE_HELD]: { schema: 'siso.upgrade-held/1', entries: all } }); };

test('the findings an upgrade brings to old code are held, and the next fault of the same kind is red', async (t) => {
  const dir = upgrading(t);
  assert.deepEqual(left(dir), ['newer/bad', 'newer/bad'], 'without a list the upgrade is stuck');
  assert.equal(await upgraded(dir, '--capture'), 0);
  assert.equal(marks.at(-1), true, 'kit.lock is told, so CI fetches the trunk');
  assert.equal(entries(dir).length, 2);
  const r = applyUpgradeHeld(dir, check(dir));
  assert.deepEqual([r.findings, r.problems, r.held], [[], [], 2]);
  assert.match(r.lines.join(), /2 finding\(s\) a newer Bedrock brought/);
  commit(dir, 'upgrade');
  assert.deepEqual(left(dir), []);
  put(dir, { 'a.ts': 'one BAD\nfine, edited in the upgrade\n' });
  assert.deepEqual(left(dir), ['newer/bad', 'upgrade-held/raised'], 'a file the upgrade edits is judged whole');
  git(dir, 'checkout', '-q', '--', 'a.ts');
  land(dir);
  put(dir, { 'a.ts': 'one BAD\nfine\nthree BAD\n' });
  assert.deepEqual(left(dir), ['newer/bad']);
  put(dir, { 'a.ts': 'a line above\none BAD\nfine\n' });
  assert.deepEqual(left(dir), [], 'a held line that only moved is the same line');
  put(dir, { 'a.ts': 'one BAD\none BAD\nfine\n' });
  assert.deepEqual(left(dir), ['newer/bad'], 'a copy of a held line is a new fault');
});

test('planted: a fault written in the upgrade itself is not held, and a list grown by hand is red', async (t) => {
  const dir = upgrading(t);
  put(dir, { 'a.ts': 'one BAD\nfine\nsmuggled BAD\n' });
  assert.equal(await upgraded(dir, '--capture'), 0);
  assert.deepEqual(entries(dir).map((e) => e.split('|')[1]), ['b.ts'], 'a.ts was edited here, so nothing in it is old');
  assert.deepEqual(left(dir), ['newer/bad', 'newer/bad']);
  const whole = upgrading(t);
  await upgraded(whole, '--capture');
  const old = entries(whole);
  put(whole, { 'c.ts': 'smuggled BAD\n' });
  const files = ['a.ts', 'b.ts', 'c.ts'];
  // The entry a person would write by hand: the right rule, file and hash of a line that the trunk never had.
  const hash = old.find((e) => e.includes('|a.ts|')) ?? '';
  put(whole, { 'c.ts': 'one BAD\n' });
  handWrite(whole, [...old, hash.replace('|a.ts|', '|c.ts|')]);
  assert.deepEqual(left(whole, check(whole, files)), ['newer/bad', 'upgrade-held/raised']);
});

test('planted: with no upgrade there is nothing to capture, and a list that grows on the same Bedrock is red', async (t) => {
  const dir = upgrading(t);
  await upgraded(dir, '--capture');
  commit(dir, 'upgrade');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'merge', '-q', '--ff-only', 'kit/edge');
  assert.deepEqual(left(dir), [], 'on the trunk itself, where the upgrade is the last commit');
  put(dir, { 'd.ts': 'old BAD\n' });
  commit(dir, 'a check missed this');
  git(dir, 'checkout', '-qb', 'work');
  const files = ['a.ts', 'b.ts', 'd.ts'];
  assert.equal(await upgraded(dir, '--capture', check(dir, files)), 1);
  handWrite(dir, [...entries(dir), (entries(dir)[0] ?? '').replace('|a.ts|', '|d.ts|')]);
  assert.ok(left(dir, check(dir, files)).includes('upgrade-held/raised'));
});

test('a mended line must come off the list, which then only holds what is left and ends by going away', async (t) => {
  const dir = upgrading(t);
  await upgraded(dir, '--capture');
  land(dir);
  put(dir, { 'a.ts': 'one good\nfine\n' });
  assert.deepEqual(left(dir), ['upgrade-held/lower']);
  assert.equal(await upgraded(dir, '--lower'), 0);
  assert.deepEqual([left(dir), entries(dir).length], [[], 1]);
  put(dir, { 'b.ts': 'fine\ntwo good\n', 'a.ts': 'new BAD\nfine\n' });
  assert.equal(await upgraded(dir, '--lower'), 0);
  assert.deepEqual([existsSync(join(dir, UPGRADE_HELD)), marks.at(-1)], [false, false], 'lowering never takes a new fault on');
  assert.deepEqual(left(dir), ['newer/bad']);
});

test('planted: a secret, money, a LIVE host, a way in or a tool that did not run is never held', async (t) => {
  const never = ['secret/generic', 'live/host-literal', 'money/division', 'security/sql-concat',
    'roles/is-flag', 'kit/drift', 'locks/floor', 'suppress/ts-ignore',
    'tool/failed', 'workflow/pull-request-target', 'gold/tool-problem', 'gold/sql-guard/truncate', 'gold/license-deny', 'gold/ci/gitleaks', 'law/tz-utc'];
  assert.deepEqual(never.filter(mayHoldOnUpgrade), []);
  assert.deepEqual(['gold/sql/pgfence/add-index', 'mistakes/x', 'types/non-null'].map(mayHoldOnUpgrade), [true, true, true]);
  const dir = upgrading(t), secret = check(dir, ['a.ts'], 'secret/generic');
  assert.equal(await upgraded(dir, '--capture', secret), 0);
  assert.equal(existsSync(join(dir, UPGRADE_HELD)), false);
  handWrite(dir, ['secret/generic|a.ts|000000000000']);
  assert.ok(left(dir, secret).includes('secret/generic'));
  // pgfence missing: what it would have said is unknown, so the list is not written from half an answer.
  assert.equal(await upgraded(dir, '--capture', [...check(dir), finding('gold/tool-problem', 'gates.config.json', 1)]), 1);
});

test('planted: no trunk to compare with, a list that is not one, and a wrong mode are refused', async (t) => {
  const dir = upgrading(t);
  await upgraded(dir, '--capture');
  git(dir, 'branch', '-D', 'main');
  assert.deepEqual(left(dir), ['newer/bad', 'newer/bad', 'upgrade-held/no-base']);
  assert.equal(await upgraded(dir, '--capture'), 1);
  put(dir, { [UPGRADE_HELD]: { entries: ['newer/bad|a.ts|000000000000'] } });
  assert.deepEqual(left(dir), ['newer/bad', 'newer/bad', 'upgrade-held/invalid']);
  assert.equal(await upgraded(dir, '--capture'), 1);
  const wrong = await here(kitMain, 'upgraded', dir, '--raise');
  assert.equal(wrong.status, 2);
});

test('through the real kit: an upgrade over old faults ends green, and CI gets the history the list needs', async (t) => {
  const dir = makeTmp(t, 'upgrade-kit'), page = 'packages/app/index.ts';
  init(dir, { name: 'upgrade', role: 'client', liveHosts: ['live.example.com'], trunks: ['main'], owners: [] });
  put(dir, { [page]: 'export const greet = (who: string): string => `hello, ${who.split(\'/\')[0]!}`;\n' });
  const now = parseJson(readFileSync(join(dir, 'kit.lock'), 'utf8'));
  assert.ok(isRecord(now));
  put(dir, { 'kit.lock': { ...now, kitVersion: '3.1.0', bedrockRef: '1'.repeat(40) } });
  commit(dir, 'trunk, on an older Bedrock');
  git(dir, 'checkout', '-qb', 'kit/edge');
  sync(dir);
  assert.ok(rules((await doctorReport(dir)).findings).includes('types/non-null'));
  const said = await here(kitMain, 'upgraded', dir, '--capture');
  assert.equal(said.status, 0, said.stdout + said.stderr);
  const r = await doctorReport(dir);
  assert.deepEqual(r.findings, []);
  assert.ok(r.held >= 1 && r.heldLines.length === 1);
  const stamped = (): string => readFileSync(join(dir, '.github/workflows/verify.yml'), 'utf8');
  assert.match(stamped(), /held list \(gates\.upgrade\.json\)[^]*?fetch-depth: 0$/m);
  put(dir, { [page]: 'export const greet = (who: string): string => `hello, ${who}`;\n' });
  assert.equal((await here(kitMain, 'upgraded', dir, '--lower')).status, 0);
  assert.match(stamped(), /fetch-depth: 2$/m);
  assert.deepEqual((await doctorReport(dir)).findings, []);
});
