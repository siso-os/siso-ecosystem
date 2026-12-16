import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SeededRng } from '../../dst/index.ts';
import { Experiment, fingerprint, firstDiff, type Mismatch } from '../lib/rewrite-parity.ts';

interface Row { id: number; creator: string; cents: number; tags: string[]; currency: string | null }
const rows: Row[] = Array.from({ length: 1000 }, (_, i) => ({ id: i, creator: `c${i % 7}`, cents: 100 + i, tags: i % 3 ? ['live'] : [], currency: i % 5 ? 'USD' : null }));
const oldRead = (r: Row): Row => ({ ...r, tags: [...r.tags] });

test('firstDiff names the first differing path with array indexes folded, and the kind (pure)', () => {
  assert.equal(firstDiff({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), null);
  assert.deepEqual(firstDiff({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] }), { path: '$.a[].b', kind: 'value' });
  assert.deepEqual(firstDiff({ a: 1, z: 1 }, { z: 1 }), { path: '$.a', kind: 'missing' });
  assert.deepEqual(firstDiff({ z: 1 }, { a: 1, z: 1 }), { path: '$.a', kind: 'extra' });
  assert.deepEqual(firstDiff({ a: '1' }, { a: 1 }), { path: '$.a', kind: 'type' });
  assert.deepEqual(firstDiff([1, 2], [1]), { path: '$', kind: 'length' });
  assert.notEqual(fingerprint({ stage: 's', path: '$.a', kind: 'value' }), fingerprint({ stage: 's', path: '$.a', kind: 'type' }));
});

test('one seeded bug across 1,000 rows is exactly one fingerprint and one wake-up; the control answer always wins', async () => {
  const woken: Mismatch[] = [];
  let clock = 0;
  const rng = new SeededRng(11);
  // The port's bug: a null currency is serialised as "" on every fifth row (200 rows).
  const exp = new Experiment<Row, Row>({
    name: 'ledger.read', control: oldRead, candidate: (r) => ({ ...oldRead(r), currency: r.currency ?? '' }),
    sampleRate: 1, sample: () => rng.float(), now: () => clock, wake: (m) => woken.push(m),
  });
  for (const r of rows) { clock += 10; assert.deepEqual(await exp.run(r), oldRead(r), 'the caller always gets the control result') }
  const rep = exp.report();
  assert.equal(rep.samples, 1000); assert.equal(rep.mismatches, 200);
  assert.equal(rep.fingerprints.length, 1, 'one bug class, one fingerprint');
  assert.equal(woken.length, 1, 'one wake-up for 200 mismatching rows');
  assert.deepEqual(woken[0]?.shape, { stage: 'ledger.read', path: '$.currency', kind: 'type' });
  assert.equal(rep.matchRate, 0.8);
});

test('a second bug class wakes once more; a throwing candidate is a mismatch, never an outage', async () => {
  const woken: string[] = [];
  const rng = new SeededRng(3);
  const exp = new Experiment<Row, Row>({
    name: 'ledger.read', sampleRate: 1, sample: () => rng.float(), now: () => 0, wake: (m) => woken.push(`${m.shape.path} ${m.shape.kind}`),
    control: oldRead,
    candidate: (r) => {
      if (r.id % 97 === 0) throw new RangeError('cents overflow in the port');
      return { ...oldRead(r), tags: r.tags.length ? [...r.tags, 'dup'] : [], currency: r.currency ?? '' };
    },
  });
  for (const r of rows) await exp.run(r);
  assert.deepEqual(woken.toSorted(), ['$.currency type', '$.tags length', 'throw:RangeError throw'].toSorted());
  assert.equal(exp.report().fingerprints.length, 3);
  const failing = new Experiment<number, number>({ name: 'x', sampleRate: 1, sample: () => 0, now: () => 0, control: () => { throw new Error('control down') }, candidate: () => 1 });
  await assert.rejects(failing.run(1), /control down/, "the control's own failure is the caller's failure, unchanged");
});

test('sampling runs the candidate on its share only; deletion needs 100%, enough clean samples and a full window', async () => {
  const rng = new SeededRng(5);
  let candidateCalls = 0;
  const tenth = new Experiment<Row, Row>({ name: 'r', control: oldRead, candidate: (r) => { candidateCalls++; return oldRead(r) }, sampleRate: 0.1, sample: () => rng.float(), now: () => 0 });
  for (const r of rows) await tenth.run(r);
  assert.ok(candidateCalls > 60 && candidateCalls < 140, `${candidateCalls} of 1000 sampled at 10%`);
  assert.equal(tenth.readyToDelete({ windowMs: 1, minSamples: 1 }).ready, false);

  let clock = 0;
  const DAY = 86_400_000;
  let bugOn = true;
  const full = new Experiment<Row, Row>({ name: 'r', control: oldRead, candidate: (r) => ({ ...oldRead(r), cents: bugOn && r.id === 3 ? 0 : r.cents }), sampleRate: 1, sample: () => 0, now: () => clock });
  for (const r of rows.slice(0, 10)) { clock += 1000; await full.run(r) }
  assert.match(full.readyToDelete({ windowMs: DAY, minSamples: 100 }).why, /clean samples/);
  bugOn = false;
  for (const r of rows) { clock += 60_000; await full.run(r) }
  assert.match(full.readyToDelete({ windowMs: DAY, minSamples: 100 }).why, /clean for/, '1,000 clean samples over 16.7 h is not yet 24 h');
  for (const r of rows) { clock += 60_000; await full.run(r) }
  assert.equal(full.readyToDelete({ windowMs: DAY, minSamples: 100 }).ready, true);
  bugOn = true;
  await full.run(must3());
  assert.equal(full.readyToDelete({ windowMs: DAY, minSamples: 100 }).ready, false, 'one mismatch restarts the clock');
});

function must3(): Row { const r = rows[3]; assert.ok(r); return r }
