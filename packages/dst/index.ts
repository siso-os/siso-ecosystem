// The DST engine's front door: seeded RNG -> simulation clock -> chaotic network -> simulated sessions, plus
// seeded properties, the reference-model differential oracle, the depth-5 exhaustive pass, swarm + magnitude configs,
// state-signature guided search and the always/sometimes/BUGGIFY catalog. The demo session core (demo-session-core.ts) is the system under test; its callers import it
// directly, as they do network.ts and property.ts for their types.
export { SeededRng } from './rng.ts';
export { SimulationClock } from './clock.ts';
export { CALM, CHAOS, SimulatedNetwork } from './network.ts';
export { DEFAULT_SIM, KINDS, planSession, runPlan, SIM_PROPERTIES, simulateMany, simulateSession } from './simulate.ts';
export { divergence, modelReduce, stateKey } from './model.ts';
export { ALPHABET, exhaustive } from './exhaustive.ts';
export type { Action, ExhaustiveResult, Oracle } from './exhaustive.ts';
export { drawConfig, hunt } from './swarm.ts';
export type { HuntResult, SwarmMode } from './swarm.ts';
export { blindSearch, guidedSearch } from './reach.ts';
export type { SearchResult, SearchSpec } from './reach.ts';
export { Catalog } from './catalog.ts';
export type { CatalogReport, CatalogSpec } from './catalog.ts';
export { explore, freshSeedBase, shrink } from './explore.ts';
export type { SeedsReceipt } from './explore.ts';
export type { Plan, SimConfig, SimResult } from './simulate.ts';
export { forAll, gen } from './property.ts';
export { everyOrder } from './every-order.ts';
export type { Pick } from './every-order.ts';
export { ActFailed, AnswerLost, everyStop } from './every-stop.ts';
export type { EveryStopOptions, EveryStopResult, Life, Program } from './every-stop.ts';
export { edges, everyPair, whole } from './every-pair.ts';
export type { EveryPairResult, Rule } from './every-pair.ts';
export { VClock } from './clock.ts';
export { Xoshiro256 } from './rng.ts';
export { VNet } from './vnet.ts';
export type { Faults } from './vnet.ts';
export { runChaosSweep, shrinkTrace } from './runner.ts';
export type { ChaosWorld, Failure, SweepOptions } from './runner.ts';
export { EXHAUSTIVE_UP_TO, minimizeTrace, prefixTo } from './minimize.ts';
export type { MinimizeMetrics, MinimizeOptions, MinimizedTrace } from './minimize.ts';
export {
  defaultBatchSize,
  digestSeedOutcome,
  mergeBatchDigests,
  partitionSeedRanges,
  runShardPool,
  runSimulationShard,
  startShardWorker,
} from './shard-pool.ts';
export type {
  BatchShardResult,
  BuiltinShardPoolOptions,
  BuiltinSimProfile,
  InlineShardPoolOptions,
  MergedCampaign,
  SeedRangeBatch,
  ShardFailure,
  ShardPoolOptions,
  ShardPoolResult,
  SimShardFailure,
  WorkerUrlShardPoolOptions,
} from './shard-pool.ts';
