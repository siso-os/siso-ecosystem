// The 2-strike law and the Tricorder cap, on synthetic rule sets and on this repo's real floor.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { FP_STRIKES, TRICORDER_CAP, floorRules, main, prune, readStrikes } from './rule-pruner.ts';
import type { Rule } from './rule-pruner.ts';

const REPO = join(import.meta.dirname, '..', '..');
const rule = (id: string, engine = 'ast-grep'): Rule => ({ id, engine, mode: 'block' });

test('one strike keeps a rule blocking; the second demotes it to report-only and names the fix', () => {
  const one = prune([rule('a'), rule('b')], [{ rule: 'a', ref: 'x.ts:1' }]);
  assert.deepEqual(one.violations, []);
  assert.deepEqual(one.blocking, { 'ast-grep': 2 });
  const two = prune([rule('a'), rule('b')], [{ rule: 'a', ref: 'x.ts:1' }, { rule: 'a', ref: 'y.ts:9' }]);
  assert.equal(FP_STRIKES, 2);
  assert.deepEqual(two.rules.map((r) => r.mode), ['report-only', 'block']);
  assert.deepEqual(two.blocking, { 'ast-grep': 1 });
  assert.match(two.violations.join('\n'), /^ast-grep\/a: 2 confirmed false positives, demote it to report-only/);
  assert.deepEqual(prune([{ ...rule('a'), mode: 'report-only' }], [{ rule: 'a', ref: '1' }, { rule: 'a', ref: '2' }]).violations, []);
});

test('blocking rules over the cap fail closed per engine; report-only rules do not count', () => {
  const many = Array.from({ length: TRICORDER_CAP + 1 }, (_, i) => rule(`r${i}`));
  assert.match(prune(many, []).violations.join('\n'), /ast-grep: 61 blocking rules over the Tricorder cap of 60/);
  assert.deepEqual(prune([...many.slice(1), rule('o', 'oxlint')], []).violations, []);
  assert.deepEqual(prune(many, [{ rule: 'r0', ref: '1' }, { rule: 'r0', ref: '2' }]).blocking, { 'ast-grep': TRICORDER_CAP });
});

test('this repo: the default floor is within the law and the strike ledger parses', () => {
  const rules = floorRules(REPO);
  assert.ok(rules.some((r) => r.id === 'v3-symlink-main-guard' && r.engine === 'ast-grep'));
  assert.ok(!rules.some((r) => r.id === 'v3-optional-safety-cap'), 'opt-in rules stay out of the floor');
  assert.ok(readStrikes(join(REPO, 'packages/lint/fp-strikes.json')).length >= 1);
  assert.equal(main(['--repo', REPO]), 0);
});

test('an unreadable floor fails closed with exit 2, never green', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pruner-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(main(['--repo', dir]), 2);
  writeFileSync(join(dir, 'strikes.json'), '{"strikes":[{"rule":1}]}');
  assert.throws(() => readStrikes(join(dir, 'strikes.json')), /needs rule and ref/);
});
