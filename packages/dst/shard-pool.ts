// SPDX-License-Identifier: MIT
// Parallel worker-thread DST seed-range sharding with order-independent 64-bit per-seed digest merging.
// Any seed interval [startSeed, startSeed + count) partitioned into any batch size and executed across
// any number of node:worker_threads workers in any completion order merges into a bit-exact identical
// campaign digest, failure list, and transition/check/op totals.
import { createHash } from 'node:crypto';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { isRecord, mapBounded } from '../contract/contract.api.ts';
import { reduce } from './demo-session-core.ts';
import type { Reducer } from './demo-session-core.ts';
import { CALM } from './network.ts';
import { DEFAULT_SIM, planSession, runPlan } from './simulate.ts';
import type { SimConfig } from './simulate.ts';

const HEX64 = /^[0-9a-f]{16}$/;
const BUILTIN_WORKER_TAG = 'siso.dst.shard-pool/builtin-v1';

/** What a shard worker needs from its parent: how to load modules and which warnings to keep quiet. Node refuses a worker
 * any flag of the whole process, and a test runner may hand its child every one it has, so all others stay behind. */
const WORKER_FLAGS: ReadonlySet<string> = new Set([
  '--import',
  '--require',
  '-r',
  '--loader',
  '--experimental-loader',
  '--conditions',
  '-C',
  '--disable-warning',
]);
const WORKER_SWITCHES: ReadonlySet<string> = new Set([
  '--experimental-strip-types',
  '--experimental-transform-types',
  '--enable-source-maps',
  '--no-warnings',
]);

export interface SeedRangeBatch {
  /** Zero-based deterministic batch index in ascending seed order. */
  readonly index: number;
  /** First seed in this batch (inclusive). */
  readonly startSeed: number;
  /** Number of consecutive seeds [startSeed, startSeed + count). */
  readonly count: number;
}

export interface ShardFailure {
  readonly seed: number;
  readonly property: string;
  readonly detail?: string;
}

export interface SimShardFailure extends ShardFailure {
  readonly step: number;
}

export interface BatchShardResult<TFailure = ShardFailure> {
  /** Batch index assigned by partitionSeedRanges. */
  readonly index: number;
  readonly startSeed: number;
  readonly count: number;
  /** One 16-hex-char (64-bit) SHA-256 digest per seed, in ascending seed order. */
  readonly seedDigests: readonly string[];
  readonly transitions: number;
  readonly checks: number;
  readonly ops: number;
  readonly failures: readonly TFailure[];
  /** Optional named integer counters merged deterministically across batches. */
  readonly counters?: readonly (readonly [string, number])[];
}

export interface MergedCampaign<TFailure = ShardFailure> {
  readonly startSeed: number;
  readonly seeds: number;
  readonly batches: number;
  readonly transitions: number;
  readonly checks: number;
  readonly ops: number;
  readonly failures: readonly TFailure[];
  /** Campaign 64-bit digest (16 lowercase hex chars): SHA-256 over every seed digest in seed order. */
  readonly digest: string;
  /** Per-seed 64-bit digests in ascending seed order. */
  readonly seedDigests: readonly string[];
  /** Merged named counters in sorted key order. */
  readonly counters: Readonly<Record<string, number>>;
}

export interface BuiltinSimProfile {
  readonly rooms?: number;
  readonly commands?: number;
  readonly maxResends?: number;
  readonly maxEvents?: number;
  readonly faults?: 'chaos' | 'calm';
  readonly partition?: boolean;
  /** Optional deterministic per-batch delay (ms) indexed by batch.index % jitterMs.length. */
  readonly jitterMs?: readonly number[];
  /** Optional planted reducer bug for negative-control campaigns. */
  readonly plantBug?: 'none' | 'private-leaves-live';
}

export interface BuiltinShardPoolOptions {
  readonly startSeed: number;
  readonly count: number;
  /** Number of worker threads (1 runs inline unless forceWorkers is true). Default: 1. */
  readonly workers?: number;
  /** Seeds per batch; defaults to defaultBatchSize(count, workers). */
  readonly batchSize?: number;
  readonly workerUrl?: undefined;
  readonly runBatch?: undefined;
  /** Built-in DST simulation profile delivered to workers via workerData. */
  readonly workerData?: BuiltinSimProfile;
  /** Spawn a real worker thread even when workers === 1. */
  readonly forceWorkers?: boolean;
  /** Optional hook invoked in completion (arrival) order as each batch finishes. */
  readonly onBatchComplete?: (result: BatchShardResult<SimShardFailure>, arrivalIndex: number) => void;
}

export interface WorkerUrlShardPoolOptions<TWorkerData = unknown, TFailure = ShardFailure> {
  readonly startSeed: number;
  readonly count: number;
  /** Number of worker threads to spawn. Default: 1. */
  readonly workers?: number;
  /** Seeds per batch; defaults to defaultBatchSize(count, workers). */
  readonly batchSize?: number;
  /** Custom worker script URL calling startShardWorker. */
  readonly workerUrl: URL | string;
  readonly runBatch?: undefined;
  /** Structured-cloneable configuration delivered to workers via workerData. */
  readonly workerData?: TWorkerData;
  /** Optional hook invoked in completion (arrival) order as each batch finishes. */
  readonly onBatchComplete?: (result: BatchShardResult<TFailure>, arrivalIndex: number) => void;
}

export interface InlineShardPoolOptions<TWorkerData = unknown, TFailure = ShardFailure> {
  readonly startSeed: number;
  readonly count: number;
  /** Maximum concurrent in-process batch runners. Default: 1. */
  readonly workers?: number;
  /** Seeds per batch; defaults to defaultBatchSize(count, workers). */
  readonly batchSize?: number;
  readonly workerUrl?: undefined;
  /** Configuration passed to runBatch. */
  readonly workerData?: TWorkerData;
  /** Inline or async batch executor. */
  readonly runBatch: (
    batch: SeedRangeBatch,
    config: TWorkerData,
  ) => BatchShardResult<TFailure> | Promise<BatchShardResult<TFailure>>;
  /** Optional hook invoked in completion (arrival) order as each batch finishes. */
  readonly onBatchComplete?: (result: BatchShardResult<TFailure>, arrivalIndex: number) => void;
}

export type ShardPoolOptions<TWorkerData = BuiltinSimProfile, TFailure = SimShardFailure> =
  | BuiltinShardPoolOptions
  | WorkerUrlShardPoolOptions<TWorkerData, TFailure>
  | InlineShardPoolOptions<TWorkerData, TFailure>;

export interface ShardPoolResult<TFailure = ShardFailure> extends MergedCampaign<TFailure> {
  readonly workers: number;
  readonly batchSize: number;
  /** Batch indices in the exact order they completed (reveals concurrent out-of-order arrival). */
  readonly arrivalOrder: readonly number[];
  /** Completed batch results in arrival order before batch-index merging. */
  readonly batchResultsByArrival: readonly BatchShardResult<TFailure>[];
}

interface BuiltinWorkerEnvelope {
  readonly __sisoShardPool: typeof BUILTIN_WORKER_TAG;
  readonly profile: BuiltinSimProfile;
}

type WorkerResponse<TFailure> =
  | { readonly ok: true; readonly result: BatchShardResult<TFailure> }
  | { readonly ok: false; readonly error: string };

/** Deterministic default batch size: small enough to keep cores balanced, large enough to amortize IPC. */
export function defaultBatchSize(count: number, workers: number): number {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError(`defaultBatchSize: count must be a non-negative safe integer (got ${String(count)})`);
  }
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new RangeError(`defaultBatchSize: workers must be a positive safe integer (got ${String(workers)})`);
  }
  return Math.max(25, Math.min(500, Math.ceil(Math.max(1, count) / (workers * 8))));
}

/** Deterministic seed-range partitioner covering [startSeed, startSeed + count) exactly once in order. */
export function partitionSeedRanges(startSeed: number, count: number, batchSize: number): SeedRangeBatch[] {
  if (!Number.isSafeInteger(startSeed)) {
    throw new RangeError(`partitionSeedRanges: startSeed must be a safe integer (got ${String(startSeed)})`);
  }
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError(`partitionSeedRanges: count must be a non-negative safe integer (got ${String(count)})`);
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`partitionSeedRanges: batchSize must be a positive safe integer (got ${String(batchSize)})`);
  }
  if (!Number.isSafeInteger(startSeed + count)) {
    throw new RangeError('partitionSeedRanges: startSeed + count exceeds safe integer range');
  }
  const out: SeedRangeBatch[] = [];
  for (let offset = 0; offset < count; offset += batchSize) {
    out.push({
      index: out.length,
      startSeed: startSeed + offset,
      count: Math.min(batchSize, count - offset),
    });
  }
  return out;
}

/** Deterministic 64-bit (16 lowercase hex chars) per-seed digest over seed and canonical outcome text. */
export function digestSeedOutcome(seed: number, payload: string): string {
  if (!Number.isSafeInteger(seed)) {
    throw new RangeError(`digestSeedOutcome: seed must be a safe integer (got ${String(seed)})`);
  }
  return createHash('sha256').update(`seed ${seed}\n${payload}\n`).digest('hex').slice(0, 16);
}

/**
 * Order-independent batch-index digest merger.
 * Sorts shards by batch index, enforces contiguous seed coverage with zero gaps/overlaps/duplicates,
 * and hashes per-seed 64-bit digests in strict seed order so batching and completion order cannot
 * alter the campaign digest, failure list, or totals.
 */
export function mergeBatchDigests<TFailure = ShardFailure>(
  batches: readonly BatchShardResult<TFailure>[],
): MergedCampaign<TFailure> {
  const hash = createHash('sha256');
  if (batches.length === 0) {
    return {
      startSeed: 0,
      seeds: 0,
      batches: 0,
      transitions: 0,
      checks: 0,
      ops: 0,
      failures: [],
      digest: hash.digest('hex').slice(0, 16),
      seedDigests: [],
      counters: {},
    };
  }

  const ordered = batches.toSorted((a, b) => a.index - b.index || a.startSeed - b.startSeed);
  const seenIndices = new Set<number>();
  const failures: TFailure[] = [];
  const seedDigests: string[] = [];
  const counterMap = new Map<string, number>();

  let seeds = 0;
  let transitions = 0;
  let checks = 0;
  let ops = 0;
  let expectedSeed: number | null = null;
  const startSeed = ordered[0]?.startSeed ?? 0;

  for (const batch of ordered) {
    if (!Number.isSafeInteger(batch.index) || batch.index < 0) {
      throw new RangeError(`mergeBatchDigests: invalid batch index ${String(batch.index)}`);
    }
    if (seenIndices.has(batch.index)) {
      throw new RangeError(`mergeBatchDigests: duplicate batch index ${batch.index}`);
    }
    seenIndices.add(batch.index);

    if (!Number.isSafeInteger(batch.startSeed) || !Number.isSafeInteger(batch.count) || batch.count < 0) {
      throw new RangeError(`mergeBatchDigests: invalid seed range in batch ${batch.index}`);
    }
    if (batch.seedDigests.length !== batch.count) {
      throw new RangeError(
        `mergeBatchDigests: batch ${batch.index} has ${batch.seedDigests.length} digests for ${batch.count} seeds`,
      );
    }
    if (expectedSeed !== null && batch.startSeed !== expectedSeed) {
      throw new RangeError(
        `mergeBatchDigests: seed gap or overlap at ${expectedSeed} (batch ${batch.index} starts at ${batch.startSeed})`,
      );
    }
    expectedSeed = batch.startSeed + batch.count;

    seeds += batch.count;
    transitions += batch.transitions;
    checks += batch.checks;
    ops += batch.ops;
    failures.push(...batch.failures);

    if (batch.counters !== undefined) {
      for (const [key, value] of batch.counters) {
        counterMap.set(key, (counterMap.get(key) ?? 0) + value);
      }
    }

    for (const digest of batch.seedDigests) {
      if (!HEX64.test(digest)) {
        throw new RangeError(`mergeBatchDigests: invalid 64-bit hex digest ${JSON.stringify(digest)}`);
      }
      hash.update(digest);
      seedDigests.push(digest);
    }
  }

  const counters = Object.fromEntries(
    [...counterMap].toSorted(([a], [b]) => a.localeCompare(b)),
  );

  return {
    startSeed,
    seeds,
    batches: ordered.length,
    transitions,
    checks,
    ops,
    failures,
    digest: hash.digest('hex').slice(0, 16),
    seedDigests,
    counters,
  };
}

/** Planted negative-control reducer: start-private forgets to take the last room off-air. */
const plantedPrivateLeavesLive: Reducer = (session, command) => {
  const step = reduce(session, command);
  if (command.kind !== 'start-private' || step.outcome !== 'applied') return step;
  const rooms = [...session.rooms];
  for (let i = 0; i < rooms.length - 1; i++) {
    const room = rooms[i];
    if (room !== undefined) {
      rooms[i] = { ...room, mode: room.id === command.room ? 'private' : 'off-air' };
    }
  }
  return { ...step, session: { ...step.session, rooms } };
};

function simConfigForProfile(profile: BuiltinSimProfile): SimConfig {
  return {
    rooms: profile.rooms ?? DEFAULT_SIM.rooms,
    commands: profile.commands ?? DEFAULT_SIM.commands,
    maxResends: profile.maxResends ?? DEFAULT_SIM.maxResends,
    maxEvents: profile.maxEvents ?? DEFAULT_SIM.maxEvents,
    faults: profile.faults === 'calm' ? CALM : DEFAULT_SIM.faults,
    reducer: profile.plantBug === 'private-leaves-live' ? plantedPrivateLeavesLive : DEFAULT_SIM.reducer,
    ...(profile.partition !== undefined ? { partition: profile.partition } : {}),
  };
}

/** Runs one deterministic seed batch through Bedrock's session DST simulator. */
export function runSimulationShard(
  batch: SeedRangeBatch,
  profile: BuiltinSimProfile = {},
): BatchShardResult<SimShardFailure> {
  const config = simConfigForProfile(profile);
  const seedDigests: string[] = [];
  const failures: SimShardFailure[] = [];
  let transitions = 0;
  let checks = 0;
  let ops = 0;
  let applied = 0;
  let rejected = 0;
  let duplicates = 0;

  for (let offset = 0; offset < batch.count; offset++) {
    const seed = batch.startSeed + offset;
    const plan = planSession(seed, config);
    const result = runPlan(plan, config);
    transitions += result.applied + result.rejected + result.duplicates;
    checks += result.delivered.length;
    ops += result.ops;
    applied += result.applied;
    rejected += result.rejected;
    duplicates += result.duplicates;

    const first = result.violations[0];
    if (first !== undefined) {
      const property = first.broken[0] ?? 'invariant-violation';
      failures.push({
        seed,
        property,
        step: first.step,
        detail: first.broken.join(','),
      });
    }

    const breachKey = result.violations.length > 0
      ? result.violations.map((v) => `${v.step}:${v.broken.join(',')}`).join(';')
      : '-';
    seedDigests.push(
      digestSeedOutcome(
        seed,
        `${result.traceHash} ${result.ops} ${result.applied} ${result.rejected} ${result.duplicates} ${breachKey}`,
      ),
    );
  }

  return {
    index: batch.index,
    startSeed: batch.startSeed,
    count: batch.count,
    seedDigests,
    transitions,
    checks,
    ops,
    failures,
    counters: [
      ['applied', applied],
      ['duplicates', duplicates],
      ['rejected', rejected],
    ],
  };
}

function workerExecArgv(raw: readonly string[] = process.execArgv): string[] {
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const arg = raw[i] ?? '';
    const value = raw[i + 1];
    if (WORKER_SWITCHES.has(arg) || (arg.includes('=') && WORKER_FLAGS.has(arg.slice(0, arg.indexOf('='))))) {
      out.push(arg);
    } else if (WORKER_FLAGS.has(arg) && value !== undefined) {
      out.push(arg, value);
      i++;
    }
  }
  return out;
}

function isSeedRangeBatch(value: unknown): value is SeedRangeBatch {
  if (!isRecord(value)) return false;
  return (
    typeof value['index'] === 'number'
    && typeof value['startSeed'] === 'number'
    && typeof value['count'] === 'number'
  );
}

function isWorkerResponse<TFailure>(value: unknown): value is WorkerResponse<TFailure> {
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') return false;
  if (value['ok'] === false) return typeof value['error'] === 'string';
  const result = value['result'];
  return (
    isRecord(result)
    && typeof result['index'] === 'number'
    && typeof result['startSeed'] === 'number'
    && typeof result['count'] === 'number'
    && Array.isArray(result['seedDigests'])
    && Array.isArray(result['failures'])
  );
}

function isBuiltinEnvelope(value: unknown): value is BuiltinWorkerEnvelope {
  return isRecord(value) && value['__sisoShardPool'] === BUILTIN_WORKER_TAG && isRecord(value['profile']);
}

/** Registers a batch handler inside a custom worker_threads script used with runShardPool({ workerUrl }). */
export function startShardWorker<TConfig, TFailure = ShardFailure>(
  handler: (batch: SeedRangeBatch, config: TConfig) => BatchShardResult<TFailure> | Promise<BatchShardResult<TFailure>>,
): void {
  const port = parentPort;
  if (isMainThread || port === null) {
    throw new Error('startShardWorker must only be called inside a worker_threads Worker');
  }
  const config = workerData as TConfig;

  const answer = async (msg: unknown): Promise<void> => {
    if (!isSeedRangeBatch(msg)) {
      port.postMessage({ ok: false, error: 'invalid shard batch message' });
      return;
    }
    try {
      const result = await handler(msg, config);
      port.postMessage({ ok: true, result });
    } catch (err: unknown) {
      port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  port.on('message', (msg: unknown) => {
    void answer(msg);
  });
}

async function runWorkerThreadPool<TWorkerData, TFailure>(
  work: readonly SeedRangeBatch[],
  workers: number,
  url: URL | string,
  data: TWorkerData,
  onBatchComplete?: (result: BatchShardResult<TFailure>, arrivalIndex: number) => void,
): Promise<{
  readonly indexed: readonly BatchShardResult<TFailure>[];
  readonly arrivalOrder: readonly number[];
  readonly batchResultsByArrival: readonly BatchShardResult<TFailure>[];
}> {
  const execArgv = workerExecArgv();
  const poolSize = Math.max(1, Math.min(workers, work.length));
  const running: Worker[] = [];
  const indexed: (BatchShardResult<TFailure> | undefined)[] = Array.from({ length: work.length });
  const arrivalOrder: number[] = [];
  const batchResultsByArrival: BatchShardResult<TFailure>[] = [];

  try {
    await new Promise<void>((resolve, reject) => {
      let next = 0;
      let done = 0;
      let settled = false;

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const feed = (worker: Worker): void => {
        const batch = work[next];
        if (batch === undefined) return;
        next++;
        worker.postMessage(batch, []);
      };

      for (let i = 0; i < poolSize; i++) {
        const worker = new Worker(url, { workerData: data, execArgv });
        running.push(worker);

        worker.on('message', (raw: unknown) => {
          if (settled) return;
          if (!isWorkerResponse<TFailure>(raw)) {
            fail(new Error('shard worker returned malformed response'));
            return;
          }
          if (!raw.ok) {
            fail(new Error(`shard worker failed: ${raw.error}`));
            return;
          }
          const res = raw.result;
          if (!Number.isSafeInteger(res.index) || res.index < 0 || res.index >= work.length) {
            fail(new RangeError(`shard worker returned out-of-range batch index ${String(res.index)}`));
            return;
          }
          if (indexed[res.index] !== undefined) {
            fail(new RangeError(`shard worker returned duplicate batch index ${res.index}`));
            return;
          }
          indexed[res.index] = res;
          const arrivalIndex = arrivalOrder.length;
          arrivalOrder.push(res.index);
          batchResultsByArrival.push(res);
          try {
            onBatchComplete?.(res, arrivalIndex);
          } catch (err: unknown) {
            fail(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          done++;
          if (done === work.length) {
            settled = true;
            resolve();
          } else {
            feed(worker);
          }
        });

        worker.on('error', (err: Error) => {
          fail(err);
        });

        worker.on('exit', (code: number) => {
          if (!settled) {
            fail(new Error(`shard worker exited with code ${code} (${work.length - done} batches remaining)`));
          }
        });

        feed(worker);
      }
    });
  } finally {
    for (const worker of running) {
      await worker.terminate();
    }
  }

  const complete: BatchShardResult<TFailure>[] = [];
  for (let i = 0; i < work.length; i++) {
    const item = indexed[i];
    if (item === undefined) {
      throw new RangeError(`runShardPool: missing completed batch index ${i}`);
    }
    complete.push(item);
  }
  return { indexed: complete, arrivalOrder, batchResultsByArrival };
}

/**
 * Executes a deterministic seed-range DST campaign across worker threads (or inline when workers === 1)
 * and merges all batch shards in strict batch-index / seed order via mergeBatchDigests.
 */
export function runShardPool(options: BuiltinShardPoolOptions): Promise<ShardPoolResult<SimShardFailure>>;
export function runShardPool<TWorkerData = unknown, TFailure = ShardFailure>(
  options: WorkerUrlShardPoolOptions<TWorkerData, TFailure>,
): Promise<ShardPoolResult<TFailure>>;
export function runShardPool<TWorkerData = unknown, TFailure = ShardFailure>(
  options: InlineShardPoolOptions<TWorkerData, TFailure>,
): Promise<ShardPoolResult<TFailure>>;
export async function runShardPool<TWorkerData = BuiltinSimProfile, TFailure = SimShardFailure>(
  options: ShardPoolOptions<TWorkerData, TFailure>,
): Promise<ShardPoolResult<TFailure> | ShardPoolResult<SimShardFailure>> {
  const workers = options.workers ?? 1;
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new RangeError(`runShardPool: workers must be a positive safe integer (got ${String(workers)})`);
  }
  const hasWorkerUrl = 'workerUrl' in options && options.workerUrl !== undefined;
  const hasRunBatch = 'runBatch' in options && options.runBatch !== undefined;
  if (hasWorkerUrl && hasRunBatch) {
    throw new RangeError('runShardPool: pass either workerUrl or runBatch, not both');
  }
  const batchSize = options.batchSize ?? defaultBatchSize(options.count, workers);
  const work = partitionSeedRanges(options.startSeed, options.count, batchSize);

  if (work.length === 0) {
    return {
      ...mergeBatchDigests<TFailure>([]),
      workers,
      batchSize,
      arrivalOrder: [],
      batchResultsByArrival: [],
    };
  }

  if (options.runBatch !== undefined) {
    const { runBatch } = options;
    const config = options.workerData as TWorkerData;
    const arrivalOrder: number[] = [];
    const batchResultsByArrival: BatchShardResult<TFailure>[] = [];
    const results = await mapBounded(work, workers, async (batch) => {
      const res = await runBatch(batch, config);
      const arrivalIndex = arrivalOrder.length;
      arrivalOrder.push(res.index);
      batchResultsByArrival.push(res);
      options.onBatchComplete?.(res, arrivalIndex);
      return res;
    });
    const merged = mergeBatchDigests(results);
    return { ...merged, workers, batchSize, arrivalOrder, batchResultsByArrival };
  }

  if (options.workerUrl !== undefined) {
    const pooled = await runWorkerThreadPool<TWorkerData, TFailure>(
      work,
      workers,
      options.workerUrl,
      options.workerData as TWorkerData,
      options.onBatchComplete,
    );
    const merged = mergeBatchDigests(pooled.indexed);
    return {
      ...merged,
      workers,
      batchSize,
      arrivalOrder: pooled.arrivalOrder,
      batchResultsByArrival: pooled.batchResultsByArrival,
    };
  }

  const profile: BuiltinSimProfile = options.workerData ?? {};
  if (workers === 1 && !options.forceWorkers) {
    const arrivalOrder: number[] = [];
    const batchResultsByArrival: BatchShardResult<SimShardFailure>[] = [];
    const results: BatchShardResult<SimShardFailure>[] = [];
    for (const batch of work) {
      const res = runSimulationShard(batch, profile);
      const arrivalIndex = arrivalOrder.length;
      arrivalOrder.push(res.index);
      batchResultsByArrival.push(res);
      results.push(res);
      options.onBatchComplete?.(res, arrivalIndex);
    }
    const merged = mergeBatchDigests(results);
    return { ...merged, workers, batchSize, arrivalOrder, batchResultsByArrival };
  }

  const envelope: BuiltinWorkerEnvelope = { __sisoShardPool: BUILTIN_WORKER_TAG, profile };
  const pooled = await runWorkerThreadPool<BuiltinWorkerEnvelope, SimShardFailure>(
    work,
    workers,
    new URL('./shard-pool.ts', import.meta.url),
    envelope,
    options.onBatchComplete,
  );
  const merged = mergeBatchDigests(pooled.indexed);
  return {
    ...merged,
    workers,
    batchSize,
    arrivalOrder: pooled.arrivalOrder,
    batchResultsByArrival: pooled.batchResultsByArrival,
  };
}

if (!isMainThread && parentPort !== null && isBuiltinEnvelope(workerData)) {
  const { profile } = workerData;
  startShardWorker<BuiltinWorkerEnvelope, SimShardFailure>(async (batch) => {
    const jitter = profile.jitterMs;
    const delay = jitter !== undefined && jitter.length > 0 ? (jitter[batch.index % jitter.length] ?? 0) : 0;
    if (delay > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
    }
    return runSimulationShard(batch, profile);
  });
}
