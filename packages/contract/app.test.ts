import assert from 'node:assert/strict';
import test from 'node:test';
import { WriteCaps } from './app.ts';

test('app exposes target caps and refuses an empty delete without using its allowance', () => {
  const cap = new WriteCaps([{ verb: 'delete', cap: 1, perMs: 3600000, kind: 'destroy' }], () => 0);
  assert.equal(cap.authorize('delete', 0).ok, false);
  assert.equal(cap.authorize('delete', 1).ok, true);
  assert.equal(cap.authorize('delete', 1).ok, false);
});

import { DatabaseSync } from 'node:sqlite';
import plugs, { retryWindow, serviceResult } from './app.ts';

test('services share one retry budget, first calls stay free and a failed probe does not repeat the alert', () => {
  const db = new DatabaseSync(':memory:');
  for (const plug of plugs) for (const step of plug.tables ?? []) db.exec(step.sqlite);
  let at = 100;
  const p = { sql: (text: string, ...args: (string | number | null)[]) => db.prepare(text).all(...args), now: () => at, random: () => 'r', report() {} };
  const options = { burst: 3, perMs: 60000, cooldownMs: 30000, failures: 2 };
  for (const id of ['email', 'card', 'whatsapp']) assert.equal(retryWindow(p, id, true, options), 0);
  assert.equal(retryWindow(p, 'model', true, options), 20100);
  assert.equal(retryWindow(p, 'model', false, options), 0);
  assert.equal(serviceResult(p, 'email', false, options), false);
  assert.equal(serviceResult(p, 'email', false, options), true);
  assert.equal(retryWindow(p, 'email', false, options), 30100);
  at += 30000;
  assert.equal(retryWindow(p, 'email', true, options), 0);
  assert.ok(retryWindow(p, 'email', true, options) > at);
  assert.equal(serviceResult(p, 'email', false, options), false);
  at += 30000;
  assert.equal(retryWindow(p, 'email', true, options), 0);
  serviceResult(p, 'email', true, options);
  assert.equal(retryWindow(p, 'email', false, options), 0);
  assert.equal(serviceResult(p, 'email', false, options), false);
  assert.equal(serviceResult(p, 'email', false, options), true);
  db.close();
});
