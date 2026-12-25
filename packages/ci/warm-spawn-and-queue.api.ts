// SPDX-License-Identifier: MIT
// The door to the two that make CI wait less: programs on warm Node processes, and the merge queue that checks overlapping sets.
export { Refused, runWarm, WarmPool } from './warm-spawn.ts';
export type { WarmOptions, WarmResult } from './warm-spawn.ts';
export { cpuOf, report } from './warm-spawn-bench.ts';
export type { Measured } from './warm-spawn-bench.ts';
export { gitDriver, mayLand, planWaves, runTomasuloQueue, WaveQueue } from './ooo-queue.ts';
export type { GitQueue, Landing, QueueDriver, QueueJob, QueueOptions, QueueReport, Settled, Verdict, WavePlan } from './ooo-queue.ts';
