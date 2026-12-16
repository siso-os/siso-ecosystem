import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { evaluateCutoverEvidence, evaluateRestartContinuity } from './cutover-gate.ts';
import type { CutoverInput, RestartInput } from './cutover-gate.ts';

const HEAD = 'abc1234def5678abc1234def5678abc1234def56';
const hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const receipt = (step: string, over: Record<string, unknown> = {}) => ({ step, sha256: hex(step), exitCode: 0, commit: HEAD, body: step, ...over });

const clean: CutoverInput = {
  headCommit: HEAD,
  requiredSteps: ['render-routes', 'proxy-validate', 'auth-rehearsal'],
  receipts: [receipt('render-routes'), receipt('proxy-validate'), receipt('auth-rehearsal', { commit: HEAD.slice(0, 12) })],
  registry: [{ name: 'app.example', class: 'local' }, { name: 'old.example', class: 'retired' }],
  legacySettings: ['DB_URL', 'OLD_FLAG'],
  settings: { DB_URL: { destination: 'db.url', evidenceSha256: hex('db') }, OLD_FLAG: { retiredWhy: 'feature removed in v2' } },
};

describe('evaluateCutoverEvidence (WG-01)', () => {
  test('clean: complete, fresh, hashed, green evidence allows cutover', () => {
    assert.deepEqual(evaluateCutoverEvidence(clean), { allow: true, reasons: [] });
  });
  test('planted: a missing receipt, a red step and a stale commit each block', () => {
    const missing = evaluateCutoverEvidence({ ...clean, receipts: clean.receipts.slice(1) });
    assert.deepEqual(missing.reasons, ['render-routes: no receipt']);
    const red = evaluateCutoverEvidence({ ...clean, receipts: [receipt('render-routes', { exitCode: 1 }), ...clean.receipts.slice(1)] });
    assert.deepEqual(red.reasons, ['render-routes: exit code 1']);
    const stale = evaluateCutoverEvidence({ ...clean, receipts: [receipt('render-routes', { commit: 'fff0000' }), ...clean.receipts.slice(1)] });
    assert.equal(stale.allow, false);
    assert.match(stale.reasons[0] ?? '', /stale receipt/);
  });
  test('planted: a forged or absent SHA-256 blocks', () => {
    const forged = evaluateCutoverEvidence({ ...clean, receipts: [receipt('render-routes', { body: 'tampered' }), ...clean.receipts.slice(1)] });
    assert.deepEqual(forged.reasons, ['render-routes: receipt SHA-256 does not match its body']);
    const none = evaluateCutoverEvidence({ ...clean, receipts: [receipt('render-routes', { sha256: '' }), ...clean.receipts.slice(1)] });
    assert.deepEqual(none.reasons, ['render-routes: receipt has no valid SHA-256']);
  });
  test('planted: unclassified or duplicate registry entries, unknown and unevidenced settings block', () => {
    const r = evaluateCutoverEvidence({
      ...clean,
      registry: [{ name: 'a.example' }, { name: 'B.example', class: 'local' }, { name: 'b.example', class: 'external' }],
      settings: { DB_URL: { destination: 'db.url' }, OLD_FLAG: { retiredWhy: ' ' }, NEW_THING: {} },
    });
    assert.deepEqual(r.reasons, [
      'registry: unclassified entry a.example', 'registry: duplicate entry b.example',
      'setting DB_URL: no evidenced destination or retirement', 'setting OLD_FLAG: no evidenced destination or retirement',
      'setting NEW_THING: unknown name',
    ]);
  });
  test('zero declared steps, duplicate and unknown receipts fail closed', () => {
    assert.equal(evaluateCutoverEvidence({ ...clean, requiredSteps: [], receipts: [] }).allow, false);
    assert.equal(evaluateCutoverEvidence({ ...clean, receipts: [...clean.receipts, receipt('render-routes')] }).allow, false);
    assert.equal(evaluateCutoverEvidence({ ...clean, receipts: [...clean.receipts, receipt('surprise')] }).allow, false);
  });
});

describe('evaluateRestartContinuity (WH-01)', () => {
  const ok: RestartInput = {
    budgetMs: 500, measuredGapMs: 120, activeBefore: ['s1', 's2'], activeAfter: ['s2', 's1'],
    ownerBefore: 'pid-41', ownerAfter: 'pid-41', spawnsBefore: 3, spawnsAfter: 3,
    receivers: [{ id: 'r1', connectionBefore: 'c1', connectionAfter: 'c1', arrivalGapMs: 90, mediaGapMs: 80, mediaAdvanced: true }],
  };
  test('clean: same owner, same sessions, gaps within budget', () => {
    assert.deepEqual(evaluateRestartContinuity(ok), { allow: true, reasons: [] });
  });
  test('planted: a gap over budget or a dropped session blocks', () => {
    assert.deepEqual(evaluateRestartContinuity({ ...ok, measuredGapMs: 501 }).reasons, ['restart gap 501ms > budget 500ms']);
    assert.deepEqual(evaluateRestartContinuity({ ...ok, activeAfter: ['s1'] }).reasons, ['dropped 1 active session(s): s2']);
  });
  test('planted: a respawned owner with continuous arrivals still fails (arrival continuity proves no ownership)', () => {
    const r = evaluateRestartContinuity({ ...ok, ownerAfter: 'pid-77', spawnsAfter: 4 });
    assert.equal(r.allow, false);
    assert.equal(r.reasons.length, 2);
  });
  test('planted: a reconnected or stalled receiver, a NaN gap and a zero budget fail closed', () => {
    const rx = { id: 'r1', connectionBefore: 'c1', connectionAfter: 'c2', arrivalGapMs: Number.NaN, mediaGapMs: 900, mediaAdvanced: false };
    assert.equal(evaluateRestartContinuity({ ...ok, receivers: [rx] }).reasons.length, 4);
    assert.equal(evaluateRestartContinuity({ ...ok, measuredGapMs: Number.NaN }).allow, false);
    assert.equal(evaluateRestartContinuity({ ...ok, budgetMs: 0 }).allow, false);
  });
});
