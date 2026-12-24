import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InvariantError, inShard, mapBounded, parseShard } from './contract.api.ts';
import {
  AWS_STANDARD_BUDGET, GenerationFence, IdempotencyLedger, RetryBudget, WideEvent, WriteCaps, canonicalJson, checkFence,
  fullJitter, insideRetry, retry, withWideEvent,
} from './reliability.api.ts';
import type { RetryOptions, WideEventRecord } from './reliability.api.ts';

/** A tiny seeded LCG so the contract's tests draw no wall-clock randomness either. */
const lcg = (seed: number): (() => number) => {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
};

test('wide event: one record per unit of work, bounded fields, emitted once even when the work throws', async () => {
  let t = 1000;
  const out: WideEventRecord[] = [];
  const opts = { now: () => t, emit: (e: WideEventRecord) => out.push(e), maxFields: 4, maxValueChars: 8 };
  const ev = new WideEvent('release.swap', opts).set('sha', 'abc123').set('room.id', 'r1').setAll({ drift: 3, frozen: false });
  ev.set('drift', 4); // overwrite never counts against the cap
  ev.set('extra.one', 1).set('extra.two', 2);
  ev.set('sha', 'a-very-long-sha-value');
  t += 25;
  const rec = ev.finish();
  assert.deepEqual(out, [rec]);
  assert.deepEqual(rec, { name: 'release.swap', outcome: 'ok', durationMs: 25, fields: { sha: 'a-very-l…', 'room.id': 'r1', drift: 4, frozen: false }, dropped: 2 });
  assert.throws(() => ev.finish(), InvariantError);
  assert.throws(() => ev.set('late', 1), InvariantError);
  assert.throws(() => new WideEvent('x', opts).set('Bad Key', 1), InvariantError);
  assert.throws(() => new WideEvent('x', opts).set('n', Number.NaN), InvariantError);

  await assert.rejects(withWideEvent('job.run', opts, async (e) => {
    e.set('step', 'migrate');
    throw new RangeError('disk full');
  }), RangeError);
  assert.equal(out.length, 2);
  assert.deepEqual(out[1]?.fields, { step: 'migrate', 'error.type': 'RangeErr…', 'error.message': 'disk ful…' });
  assert.equal(out[1]?.outcome, 'error');
  assert.equal(await withWideEvent('job.ok', opts, async () => 7), 7);
  assert.equal(out.length, 3);
});

const quick = (budget: RetryBudget, extra: Partial<RetryOptions> = {}): RetryOptions => ({
  budget, maxAttempts: 3, baseMs: 10, capMs: 1000, rng: lcg(7), sleep: async () => {}, ...extra,
});

test('single retry layer: five layers of three tries hit a dead dependency 243 times naively, 3 times through retry()', async () => {
  // The naive layer: a hand-rolled loop of three tries, the code the lint bans outside retry().
  const naive = (op: () => Promise<number>) => async (): Promise<number> => {
    let last: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        return await op();
      } catch (e) {
        last = e;
      }
    }
    throw last;
  };
  let calls = 0;
  const bottom = async (): Promise<number> => {
    calls++;
    throw new Error('down');
  };
  const stack = (wrap: (op: () => Promise<number>) => () => Promise<number>): (() => Promise<number>) =>
    [1, 2, 3, 4, 5].reduce<() => Promise<number>>((op) => wrap(op), bottom);

  await assert.rejects(stack(naive)(), /down/);
  assert.equal(calls, 243);

  calls = 0;
  const budget = new RetryBudget();
  await assert.rejects(stack((op) => () => retry(op, quick(budget)))(), /down/);
  assert.equal(calls, 3, 'only the outermost layer retries');
  assert.equal(budget.tokens, 500 - 2 * AWS_STANDARD_BUDGET.retryCost);

  let inner = false;
  await retry(async () => {
    inner = insideRetry();
    return 1;
  }, quick(budget));
  assert.equal(inner, true);
  assert.equal(insideRetry(), false);
});

test('retry budget: a dependency that stays down drains 500 tokens and retries stop; successes refill it', async () => {
  const budget = new RetryBudget();
  let calls = 0;
  const down = async (): Promise<number> => {
    calls++;
    throw new Error('down');
  };
  const requests = Array.from({ length: 200 }, (_, i) => i);
  await requests.reduce(async (prev) => {
    await prev;
    await assert.rejects(retry(down, quick(budget)));
  }, Promise.resolve());
  // 500 tokens / 5 per retry = 100 retries fleet-wide, then every request gets exactly one try.
  assert.equal(calls, 200 + 100);
  assert.equal(budget.tokens, 0);

  const timeouts = new RetryBudget();
  let t = 0;
  const slow = async (): Promise<number> => {
    t++;
    throw new Error('timeout');
  };
  await requests.reduce(async (prev) => {
    await prev;
    await assert.rejects(retry(slow, quick(timeouts, { classify: () => 'timeout' })));
  }, Promise.resolve());
  assert.equal(t, 200 + 50, 'a timeout costs 10 tokens: 50 retries');

  let fatal = 0;
  await assert.rejects(retry(async () => {
    fatal++;
    throw new TypeError('bad request');
  }, quick(new RetryBudget(), { classify: () => 'fatal' })), TypeError);
  assert.equal(fatal, 1, 'a fatal failure is never retried');

  // Recovery: first-try successes refund 1 token each; a success after a retry refunds what the retries spent.
  await retry(async () => 1, quick(budget));
  assert.equal(budget.tokens, 1);
  const healing = new RetryBudget();
  let n = 0;
  await retry(async () => {
    if (n++ < 2) throw new Error('blip');
    return 1;
  }, quick(healing));
  assert.equal(healing.tokens, 500);

  const sleeps: number[] = [];
  await assert.rejects(retry(down, quick(new RetryBudget(), { maxAttempts: 5, sleep: async (ms) => { sleeps.push(ms); } })));
  assert.equal(sleeps.length, 4);
  for (const [i, ms] of sleeps.entries()) assert.ok(ms >= 0 && ms < Math.min(1000, 10 * 2 ** i), `sleep ${i} = ${ms} within full jitter`);
  assert.equal(fullJitter(20, { baseMs: 10, capMs: 1000, rng: () => 0.999 }), 999, 'the cap bounds the backoff');
  await assert.rejects(retry(down, quick(new RetryBudget(), { maxAttempts: 11 })), InvariantError);
  for (const bad of [{ baseMs: -5 }, { baseMs: Number.NaN }, { capMs: Infinity }]) {
    let tries = 0;
    await assert.rejects(retry(async () => { tries++; }, quick(new RetryBudget(), bad)), InvariantError);
    assert.equal(tries, 0, 'a wait that is no number is refused before the first attempt');
  }
});

test('verb write caps: undeclared verbs and empty selectors refused; 200 deletes in 90 s stop at the cap of 10 a minute', () => {
  let t = 0;
  const caps = new WriteCaps([
    { verb: 'workload.list', kind: 'read', cap: 0, perMs: 0 },
    { verb: 'workload.delete', kind: 'destroy', cap: 10, perMs: 60_000 },
    { verb: 'workload.label', kind: 'write', cap: 100, perMs: 60_000 },
  ], () => t);
  assert.match(caps.authorize('workload.purge', 1).ok ? '' : 'undeclared', /undeclared/);
  const empty = caps.authorize('workload.delete', 0);
  assert.equal(empty.ok, false);
  assert.match(empty.ok ? '' : empty.error, /empty selector/);
  assert.deepEqual(caps.authorize('workload.list', 5_000), { ok: true, value: 5_000 });

  // One agent run tries to delete 200 workloads one at a time over 90 seconds.
  let deleted = 0;
  for (let i = 0; i < 200; i++) {
    t = Math.floor((i * 90_000) / 200);
    if (caps.authorize('workload.delete', 1).ok) deleted++;
  }
  assert.ok(deleted >= 10 && deleted <= 25, `deleted ${deleted}: the bucket of 10 plus 90 s of refill at 10/min`);
  const bulk = caps.authorize('workload.label', 101);
  assert.equal(bulk.ok, false, 'a bulk write over the cap is refused whole');
  assert.equal(caps.authorize('workload.label', 100).ok, true, 'and nothing was spent by the refusal');
  t += 60_000;
  assert.equal(caps.authorize('workload.delete', 10).ok, true, 'the bucket refills');
  assert.throws(() => new WriteCaps([{ verb: 'a', kind: 'write', cap: 1, perMs: 1 }, { verb: 'a', kind: 'read', cap: 0, perMs: 0 }], () => 0), InvariantError);
});

test('ack-drop replay: 1,000 seeded trials; naive retry duplicates every lost ack, the ledger applies each write once', async () => {
  const rng = lcg(54);
  const trial = async (guarded: boolean): Promise<{ lost: number; duplicated: number }> => {
    const ledger = new IdempotencyLedger<{ id: number }>({ maxKeys: 64 });
    let lost = 0;
    let duplicated = 0;
    const effects = new Map<string, number>();
    const handler = async (key: string, body: unknown): Promise<{ id: number }> => {
      const effect = async (): Promise<{ id: number }> => {
        effects.set(key, (effects.get(key) ?? 0) + 1);
        return { id: effects.size };
      };
      if (!guarded) return effect();
      const r = await ledger.run(key, body, effect);
      assert.ok(r.kind === 'applied' || r.kind === 'replayed', r.kind);
      return r.value;
    };
    await Array.from({ length: 1000 }, (_, i) => i).reduce(async (prev, i) => {
      await prev;
      const key = `tip-${i}`;
      const body = { room: 'r0', cents: 100 + i };
      const first = await handler(key, body);
      if (rng() < 0.5) {
        lost++;
        const again = await handler(key, { cents: 100 + i, room: 'r0' }); // same body, keys in another order
        assert.deepEqual(again, first, 'the replay returns the stored response');
      }
      if ((effects.get(key) ?? 0) > 1) duplicated++;
    }, Promise.resolve());
    return { lost, duplicated };
  };
  const naive = await trial(false);
  const guarded = await trial(true);
  assert.ok(naive.lost > 400 && naive.lost < 600, `${naive.lost} lost acks`);
  assert.equal(naive.duplicated, naive.lost, 'every lost ack replayed naively is a second effect');
  assert.equal(guarded.duplicated, 0);

  const ledger = new IdempotencyLedger<string>({ maxKeys: 2 });
  assert.equal((await ledger.run('k1', { a: 1 }, async () => 'one')).kind, 'applied');
  assert.equal((await ledger.run('k1', { a: 2 }, async () => 'two')).kind, 'mismatch');
  let release: () => void = () => {};
  const slow = ledger.run('k2', {}, () => new Promise<string>((res) => { release = () => res('slow'); }));
  assert.equal((await ledger.run('k2', {}, async () => 'dup')).kind, 'conflict');
  release();
  assert.equal((await slow).kind, 'applied');
  await assert.rejects(ledger.run('k3', {}, async () => { throw new Error('rolled back'); }));
  assert.equal((await ledger.run('k3', {}, async () => 'retried')).kind, 'applied', 'a failed effect frees its key');
  assert.equal(ledger.size, 2, 'the oldest finished key was evicted');
  assert.equal(canonicalJson({ b: [1, { d: 1, c: undefined, a: null }], a: 'x' }), '{"a":"x","b":[1,{"a":null,"d":1}]}');
});

test('generation fence: stale, replayed and reordered plans are refused; a throwing apply does not advance it', () => {
  assert.deepEqual(checkFence(3, 2), { ok: true, value: 3 });
  for (const [plan, applied] of [[2, 2], [1, 2], [-1, 0], [1.5, 0]] as const) assert.equal(checkFence(plan, applied).ok, false, `${plan} vs ${applied}`);
  const fence = new GenerationFence();
  const applied: number[] = [];
  const apply = (g: number) => fence.apply({ generation: g }, (p) => applied.push(p.generation));
  assert.equal(apply(1).ok, true);
  assert.equal(apply(1).ok, false, 'replay');
  assert.equal(apply(3).ok, true);
  const late = apply(2);
  assert.equal(late.ok, false, 'reordered');
  assert.match(late.ok ? '' : late.error, /plan generation 2 is not ahead of applied generation 3/);
  assert.throws(() => fence.apply({ generation: 4 }, () => { throw new Error('half-applied'); }));
  assert.equal(fence.applied, 3);
  assert.equal(apply(4).ok, true);
  assert.deepEqual(applied, [1, 3, 4]);
  assert.throws(() => new GenerationFence(-1), RangeError);
});

test('mapBounded: never more than limit in flight, results in input order, the first rejection rejects the map', async () => {
  let live = 0;
  let peak = 0;
  const out = await mapBounded([5, 1, 4, 2, 3, 0, 6], 3, async (n, i) => {
    live += 1;
    peak = Math.max(peak, live);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    live -= 1;
    return n * 10 + i;
  });
  assert.deepEqual(out, [50, 11, 42, 23, 34, 5, 66]);
  assert.equal(peak, 3);
  assert.deepEqual(await mapBounded([], 4, async () => 1), []);
  assert.deepEqual(await mapBounded([1, 2], Number('many'), async (n) => n), [1, 2]); // NaN ran nothing and resolved green
  await assert.rejects(mapBounded([1, 2, 3], 2, async (n) => { if (n === 2) throw new Error('two'); return n; }), /two/);
});

test('shards: n shards split a list with no item in two and none left out; a malformed i/n is null', () => {
  const items = Array.from({ length: 11 }, (_, k) => k);
  for (const n of [1, 2, 3, 4, 11, 12]) {
    const parts = Array.from({ length: n }, (_, k) => {
      const s = parseShard(`${k + 1}/${n}`);
      assert.ok(s);
      return inShard(items, s);
    });
    assert.deepEqual(parts.flat().toSorted((a, b) => a - b), items, `${n} shards`);
    assert.ok(parts.every((p) => p.length <= Math.ceil(items.length / n)), `${n} shards balanced`);
  }
  // Weighted: heaviest first to the lightest shard, so one slow feature does not drag three more onto its shard.
  const cost = (i: number): number => (i % 10 === 0 ? 60 : i % 3) + 1;
  for (const n of [2, 4, 7]) {
    const parts = Array.from({ length: n }, (_, k) => inShard(items, { index: k + 1, count: n }, cost));
    assert.deepEqual(parts.flat().toSorted((a, b) => a - b), items, `${n} weighted shards`);
    const loads = parts.map((p) => p.reduce((s, i) => s + cost(i), 0));
    assert.ok(Math.max(...loads) - Math.min(...loads) <= 61, `${n} weighted shards balanced: ${loads.join(', ')}`);
  }
  assert.deepEqual(inShard(['a', 'b', 'c', 'd', 'e'], { index: 1, count: 2 }), ['a', 'c', 'e'], 'unweighted: every nth');
  assert.deepEqual(inShard([5, 1, 1, 1, 1, 1], { index: 1, count: 2 }, (x) => x), [5], 'the heavy item alone on its shard');
  assert.deepEqual(parseShard('2/4'), { index: 2, count: 4 });
  for (const bad of ['0/2', '3/2', '1/0', '1/65', '01/2', '1/2/3', 'a/b', '1', '', ' 1/2']) assert.equal(parseShard(bad), null, bad);
});

test('N21: a full ledger never evicts a key still in flight; a third key waits as a conflict until one finishes', async () => {
  const ledger = new IdempotencyLedger<string>({ maxKeys: 2 });
  const gates: Array<() => void> = [];
  const hold = (v: string) => (): Promise<string> => new Promise<string>((res) => { gates.push(() => res(v)); });
  const a = ledger.run('a', {}, hold('A'));
  const b = ledger.run('b', {}, hold('B'));
  const third = await ledger.run('c', {}, async () => 'C');
  assert.equal(third.kind, 'conflict', 'two keys in flight: there is no room and nothing may be evicted');
  assert.equal((await ledger.run('a', {}, async () => 'A2')).kind, 'conflict', 'a is still in flight, so a retry is a conflict, never a second effect');
  for (const g of gates) g();
  assert.deepEqual([(await a).kind, (await b).kind], ['applied', 'applied']);
  assert.equal((await ledger.run('c', {}, async () => 'C')).kind, 'applied', 'a finished key makes room');
  assert.equal(ledger.size, 2);
});
