// SPDX-License-Identifier: MIT
// Parallel worker-thread DST seed-range sharding tests: bit-exact digest parity across worker counts,
// batch sizes, and jittered out-of-order completion, plus planted arrival-order digest bug proof.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import {
  defaultBatchSize,
  digestSeedOutcome,
  mergeBatchDigests,
  partitionSeedRanges,
  runShardPool,
  runSimulationShard,
} from './shard-pool.ts';
import type { BatchShardResult, MergedCampaign, ShardFailure } from './shard-pool.ts';

/**
 * Planted bug: accumulates per-seed digests in worker ARRIVAL order instead of sorting by batch index.
 * Whenever concurrent jitter causes any batch to finish out of order, this diverges from serial parity.
 */
function mergeArrivalOrderBug<TFailure>(batchesByArrival: readonly BatchShardResult<TFailure>[]): {
  readonly digest: string;
  readonly failures: readonly TFailure[];
} {
  const hash = createHash('sha256');
  const failures: TFailure[] = [];
  for (const batch of batchesByArrival) {
    failures.push(...batch.failures);
    for (const digest of batch.seedDigests) {
      hash.update(digest);
    }
  }
  return { digest: hash.digest('hex').slice(0, 16), failures };
}

/** Strips pool scheduling metadata (worker count, batch size, arrival order) for bit-exact parity checks. */
function campaignPayload<TFailure>(res: MergedCampaign<TFailure>) {
  return {
    startSeed: res.startSeed,
    seeds: res.seeds,
    transitions: res.transitions,
    checks: res.checks,
    ops: res.ops,
    failures: res.failures,
    digest: res.digest,
    seedDigests: res.seedDigests,
    counters: res.counters,
  };
}

function isMonotonicAscending(order: readonly number[]): boolean {
  for (let i = 1; i < order.length; i++) {
    if ((order[i] ?? 0) < (order[i - 1] ?? 0)) return false;
  }
  return true;
}

describe('DST parallel shard pool and order-independent digest merging', () => {
  it('1-worker batch-200 and 4-worker batch-13 jittered runs produce BIT-EXACT identical campaign digest and counts', async () => {
    const serial = await runShardPool({
      startSeed: 5000,
      count: 200,
      workers: 1,
      batchSize: 200,
    });

    // Descending per-worker jitter forces later batches to finish before earlier batches across 4 worker threads.
    const parallel = await runShardPool({
      startSeed: 5000,
      count: 200,
      workers: 4,
      batchSize: 13,
      workerData: { jitterMs: [36, 24, 12, 0] },
    });

    assert.equal(serial.workers, 1);
    assert.equal(serial.batches, 1);
    assert.equal(parallel.workers, 4);
    assert.equal(parallel.batches, Math.ceil(200 / 13));
    assert.equal(parallel.arrivalOrder.length, parallel.batches);
    assert.equal(
      isMonotonicAscending(parallel.arrivalOrder),
      false,
      `expected jittered workers to complete out of order, got ${JSON.stringify(parallel.arrivalOrder)}`,
    );

    assert.match(serial.digest, /^[0-9a-f]{16}$/);
    assert.deepEqual(campaignPayload(parallel), campaignPayload(serial));
    assert.equal(serial.failures.length, 0);

    // Different seed range produces a different digest.
    const shifted = await runShardPool({ startSeed: 5001, count: 200, workers: 2, batchSize: 50 });
    assert.notEqual(shifted.digest, serial.digest);

    // PLANTED-BUG PROOF: accumulating digests in arrival order breaks bit-exact parity!
    const buggy = mergeArrivalOrderBug(parallel.batchResultsByArrival);
    assert.notEqual(
      buggy.digest,
      serial.digest,
      'planted arrival-order digest bug MUST diverge when jittered batches arrive out of order',
    );
    // Feeding the exact same out-of-order array through mergeBatchDigests restores bit-exact parity.
    assert.equal(mergeBatchDigests(parallel.batchResultsByArrival).digest, serial.digest);
  });

  it('planted reducer bug is caught with BIT-EXACT identical failure lists, counts, and digest on 1 vs 4 jittered workers', async () => {
    const clean = await runShardPool({
      startSeed: 1000,
      count: 200,
      workers: 1,
      batchSize: 200,
    });
    const serialBug = await runShardPool({
      startSeed: 1000,
      count: 200,
      workers: 1,
      batchSize: 200,
      workerData: { plantBug: 'private-leaves-live' },
    });
    const parallelBug = await runShardPool({
      startSeed: 1000,
      count: 200,
      workers: 4,
      batchSize: 13,
      workerData: { plantBug: 'private-leaves-live', jitterMs: [36, 24, 12, 0] },
    });

    assert.ok(serialBug.failures.length > 0, 'planted reducer bug must trigger failures');
    assert.ok(serialBug.failures.every((f) => f.property === 'private-excludes-live'));
    assert.notEqual(serialBug.digest, clean.digest);
    assert.equal(isMonotonicAscending(parallelBug.arrivalOrder), false);
    assert.deepEqual(campaignPayload(parallelBug), campaignPayload(serialBug));

    // Planted arrival-order accumulator scrambles BOTH the campaign digest AND failure seed ordering.
    const buggyMerge = mergeArrivalOrderBug(parallelBug.batchResultsByArrival);
    assert.notEqual(buggyMerge.digest, serialBug.digest);
    if (serialBug.failures.length >= 2) {
      assert.notDeepEqual(
        buggyMerge.failures.map((f) => f.seed),
        serialBug.failures.map((f) => f.seed),
      );
    }
  });

  it('partitionSeedRanges and mergeBatchDigests enforce contiguous coverage and reject gaps/overlaps/duplicates', () => {
    const ranges = partitionSeedRanges(17, 1003, 13);
    assert.equal(ranges[0]?.startSeed, 17);
    assert.equal(ranges[0]?.index, 0);
    assert.equal(ranges.reduce((sum, r) => sum + r.count, 0), 1003);
    for (let i = 1; i < ranges.length; i++) {
      const prev = ranges[i - 1];
      const curr = ranges[i];
      assert.ok(prev && curr);
      assert.equal(curr.index, i);
      assert.equal(curr.startSeed, prev.startSeed + prev.count);
    }
    assert.deepEqual(partitionSeedRanges(0, 0, 10), []);
    assert.throws(() => partitionSeedRanges(0, 10, 0), RangeError);
    assert.throws(() => partitionSeedRanges(0, -1, 10), RangeError);
    assert.throws(() => defaultBatchSize(100, 0), RangeError);

    const whole = runSimulationShard({ index: 0, startSeed: 40, count: 12 });
    const first = runSimulationShard({ index: 0, startSeed: 40, count: 5 });
    const second = runSimulationShard({ index: 1, startSeed: 45, count: 7 });

    assert.deepEqual([...first.seedDigests, ...second.seedDigests], whole.seedDigests);
    assert.equal(mergeBatchDigests([second, first]).digest, mergeBatchDigests([whole]).digest);
    assert.deepEqual(mergeBatchDigests([second, first]), mergeBatchDigests([first, second]));
    assert.equal(new Set(whole.seedDigests).size, whole.seedDigests.length);

    // Reject gap, overlap, duplicate index, wrong digest length, and invalid hex digest.
    const gapped = runSimulationShard({ index: 1, startSeed: 46, count: 3 });
    assert.throws(() => mergeBatchDigests([first, gapped]), RangeError);
    const overlapped = runSimulationShard({ index: 1, startSeed: 44, count: 3 });
    assert.throws(() => mergeBatchDigests([first, overlapped]), RangeError);
    const dupIndex = runSimulationShard({ index: 0, startSeed: 45, count: 7 });
    assert.throws(() => mergeBatchDigests([first, dupIndex]), RangeError);
    assert.throws(
      () => mergeBatchDigests([{ ...first, seedDigests: first.seedDigests.slice(0, 4) }]),
      RangeError,
    );
    assert.throws(
      () => mergeBatchDigests([{ ...first, seedDigests: ['not-hex', ...first.seedDigests.slice(1)] }]),
      RangeError,
    );

    const empty = mergeBatchDigests([]);
    assert.equal(empty.seeds, 0);
    assert.match(empty.digest, /^[0-9a-f]{16}$/);
  });

  it('supports custom workerUrl via startShardWorker and rejects cleanly on worker error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'siso-dst-worker-'));
    try {
      const shardPoolImport = pathToFileURL(fileURLToPath(new URL('./shard-pool.ts', import.meta.url))).href;
      const customWorkerPath = join(dir, 'custom-worker.ts');
      writeFileSync(
        customWorkerPath,
        [
          `import { digestSeedOutcome, startShardWorker } from ${JSON.stringify(shardPoolImport)};`,
          'type Cfg = { readonly multiplier: number; readonly jitterMs: readonly number[] };',
          'type Fail = { readonly seed: number; readonly property: string };',
          'startShardWorker<Cfg, Fail>(async (batch, cfg) => {',
          '  const delay = cfg.jitterMs[batch.index % cfg.jitterMs.length] ?? 0;',
          '  if (delay > 0) await new Promise((r) => setTimeout(r, delay));',
          '  const seedDigests: string[] = [];',
          '  const failures: Fail[] = [];',
          '  for (let i = 0; i < batch.count; i++) {',
          '    const seed = batch.startSeed + i;',
          '    const value = seed * cfg.multiplier;',
          '    if (seed % 17 === 0) failures.push({ seed, property: "div-by-17" });',
          '    seedDigests.push(digestSeedOutcome(seed, `v=${value}`));',
          '  }',
          '  return {',
          '    index: batch.index, startSeed: batch.startSeed, count: batch.count, seedDigests,',
          '    transitions: batch.count * 2, checks: batch.count * 3, ops: batch.count, failures,',
          '  };',
          '});',
          '',
        ].join('\n'),
      );

      const inline = await runShardPool<{ readonly multiplier: number }, ShardFailure>({
        startSeed: 1,
        count: 60,
        workers: 1,
        batchSize: 60,
        workerData: { multiplier: 7 },
        runBatch: (batch, cfg) => {
          const seedDigests: string[] = [];
          const failures: ShardFailure[] = [];
          for (let i = 0; i < batch.count; i++) {
            const seed = batch.startSeed + i;
            if (seed % 17 === 0) failures.push({ seed, property: 'div-by-17' });
            seedDigests.push(digestSeedOutcome(seed, `v=${seed * cfg.multiplier}`));
          }
          return {
            index: batch.index,
            startSeed: batch.startSeed,
            count: batch.count,
            seedDigests,
            transitions: batch.count * 2,
            checks: batch.count * 3,
            ops: batch.count,
            failures,
          };
        },
      });

      const fromWorkers = await runShardPool<
        { readonly multiplier: number; readonly jitterMs: readonly number[] },
        ShardFailure
      >({
        startSeed: 1,
        count: 60,
        workers: 3,
        batchSize: 11,
        workerUrl: pathToFileURL(customWorkerPath),
        workerData: { multiplier: 7, jitterMs: [30, 15, 0] },
      });

      assert.equal(isMonotonicAscending(fromWorkers.arrivalOrder), false);
      assert.deepEqual(campaignPayload(fromWorkers), campaignPayload(inline));
      assert.deepEqual(fromWorkers.failures.map((f) => f.seed), [17, 34, 51]);

      // Failing custom worker rejects cleanly without hanging.
      const crashingWorkerPath = join(dir, 'crash-worker.ts');
      writeFileSync(
        crashingWorkerPath,
        [
          `import { startShardWorker } from ${JSON.stringify(shardPoolImport)};`,
          'startShardWorker(() => { throw new Error("intentional-worker-boom"); });',
          '',
        ].join('\n'),
      );
      await assert.rejects(
        () =>
          runShardPool({
            startSeed: 0,
            count: 20,
            workers: 2,
            batchSize: 5,
            workerUrl: pathToFileURL(crashingWorkerPath),
          }),
        /intentional-worker-boom/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('siso-dst-explore CLI produces identical receipt digest on --workers 1 vs --workers 4 --batch 13', () => {
    const dir = mkdtempSync(join(tmpdir(), 'siso-dst-cli-'));
    try {
      const cli = fileURLToPath(new URL('./bin/siso-dst-explore.ts', import.meta.url));
      const out1 = join(dir, 'one.json');
      const out4 = join(dir, 'four.json');
      const env = { ...process.env, SISO_DST_SEED: '7777' };

      const r1 = spawnSync(
        process.execPath,
        [cli, '--runs', '80', '--workers', '1', '--batch', '80', '--out', out1],
        { encoding: 'utf8', env, timeout: 30_000 },
      );
      assert.equal(r1.status, 0, r1.stderr);

      const r4 = spawnSync(
        process.execPath,
        [cli, '--runs', '80', '--workers', '4', '--batch', '13', '--out', out4],
        { encoding: 'utf8', env, timeout: 30_000 },
      );
      assert.equal(r4.status, 0, r4.stderr);

      const rec1 = parseJson(readFileSync(out1, 'utf8'));
      const rec4 = parseJson(readFileSync(out4, 'utf8'));
      assert.ok(isRecord(rec1) && isRecord(rec4));
      assert.equal(rec1['workers'], 1);
      assert.equal(rec4['workers'], 4);
      assert.equal(rec4['digest'], rec1['digest']);
      assert.equal(rec4['ops'], rec1['ops']);
      assert.equal(rec4['failures'], rec1['failures']);
      assert.equal(rec4['freshRuns'], 80);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
