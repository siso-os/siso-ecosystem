// The burn-rate alert: it pages on an outage, stays quiet on a blip, stops when the outage does, and never calls silence healthy.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { must } from '../../test-support/support.ts';
import { DEFAULT_BURN_RULES, evaluateSlo, SloInputError, type SloSample } from './slo-engine.ts';

const MINUTE = 60_000;
const NOW = Date.UTC(2030, 0, 2, 12);
const SPEC = { id: 'checkout', objective: 0.999 };
/** One sample a minute for `minutes`, 1000 events each; `bad` says how many failed that many minutes ago. */
const history = (minutes: number, bad: (ago: number) => number): SloSample[] =>
  Array.from({ length: minutes }, (_, ago) => ({ atMs: NOW - ago * MINUTE, total: 1000, bad: bad(ago) }));

test('a fast burn pages, on the fast rule', () => {
  const verdict = evaluateSlo(SPEC, history(360, (ago) => (ago < 60 ? 20 : 0)), NOW);
  assert.equal(verdict.status, 'page');
  const fast = must(verdict.burns.find((b) => b.rule === 'fast'));
  assert.equal(fast.firing, true);
  assert.ok(Math.abs(fast.burnShort - 20) < 1e-6);
});

test('a slow burn pages on the slow rule only', () => {
  const verdict = evaluateSlo(SPEC, history(361, () => 7), NOW);
  assert.equal(verdict.status, 'page');
  assert.deepEqual(verdict.burns.map((b) => b.firing), [false, true]);
});

test('a one-minute blip does not page, though its short window is far over the line', () => {
  const verdict = evaluateSlo(SPEC, history(360, (ago) => (ago === 0 ? 500 : 0)), NOW);
  assert.equal(verdict.status, 'ok');
  assert.ok(must(verdict.burns[0]).burnShort > 14.4);
});

test('a blip in the first minute of a new service does not page, and an outage soon does', () => {
  assert.notEqual(evaluateSlo(SPEC, history(1, () => 500), NOW).status, 'page');
  assert.equal(evaluateSlo(SPEC, history(3, () => 1000), NOW).status, 'page');
});

test('an outage that ended stops paging while its long window still burns', () => {
  const verdict = evaluateSlo({ ...SPEC, rules: DEFAULT_BURN_RULES.slice(0, 1) }, history(360, (ago) => (ago >= 6 && ago < 40 ? 500 : 0)), NOW);
  assert.equal(verdict.status, 'ok');
  assert.ok(must(verdict.burns[0]).burnLong > 14.4);
});

test('no traffic is no-data, not ok; and one failure under minEvents does not page', () => {
  assert.equal(evaluateSlo(SPEC, [], NOW).status, 'no-data');
  const few = Array.from({ length: 360 }, (_, ago) => ({ atMs: NOW - ago * MINUTE, total: ago % 60 === 0 ? 1 : 0, bad: ago === 0 ? 1 : 0 }));
  assert.equal(evaluateSlo({ ...SPEC, minEvents: 100 }, few, NOW).status, 'no-data');
});

test('custom rules can ask for a ticket, and future samples do not count', () => {
  const rules = [{ id: 'day', shortMs: 10 * MINUTE, longMs: 100 * MINUTE, factor: 1, severity: 'ticket' as const }];
  assert.equal(evaluateSlo({ ...SPEC, rules }, history(101, () => 2), NOW).status, 'ticket');
  assert.equal(evaluateSlo({ ...SPEC, rules }, [...history(101, () => 0), { atMs: NOW + 1, total: 9e6, bad: 9e6 }], NOW).status, 'ok');
});

test('nonsense is refused', () => {
  const bad = (run: () => unknown): void => { assert.throws(run, SloInputError); };
  bad(() => evaluateSlo({ ...SPEC, objective: 1 }, [], NOW));
  bad(() => evaluateSlo({ ...SPEC, rules: [] }, [], NOW));
  bad(() => evaluateSlo(SPEC, [{ atMs: NOW, total: 1, bad: 2 }], NOW));
  bad(() => evaluateSlo(SPEC, [{ atMs: NOW, total: Number.NaN, bad: 0 }], NOW));
  bad(() => evaluateSlo({ ...SPEC, rules: [{ id: 'x', shortMs: 5, longMs: 5, factor: 1, severity: 'page' }] }, [], NOW));
});
