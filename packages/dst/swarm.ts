// Swarm plus magnitude (Frontier-3 U2). A fixed config tests the same mix forever; swarm testing flips each feature
// (every command kind, drop, rate-limit, duplicate, reorder, the partition) in or out at 50% per session, and magnitude also draws the
// sizes and rates: rooms 1-5, commands 4-60, fault rates in [0, 0.4], delay spread 1-500 ms. The config derives from
// the session seed, so one seed still replays the run exactly. Measured on planted depth bugs (5 repeats, mean sessions
// to first failure): a 12-tip streak bug fixed 35,442 / coin-flip 774 / swarm+magnitude 53 (669x); a 20-id dedup
// window bug 9,732 / 11,253 / 48 (203x). Coin flips alone can be worse than fixed (0.3x on the dedup bug), and fixed
// was as good or better on shallow bugs, so a fixed-config batch stays beside it.
import { requireRuns } from '../contract/contract.api.ts';
import { SeededRng } from './rng.ts';
import { DEFAULT_SIM, KINDS, planSession, runPlan } from './simulate.ts';
import type { Command } from './demo-session-core.ts';
import type { SimConfig, SimResult } from './simulate.ts';

export type SwarmMode = 'fixed' | 'swarm' | 'magnitude';

/** The config one session runs under. `fixed` is `base`; the other modes are drawn from the seed. */
export function drawConfig(seed: number, mode: SwarmMode, base: SimConfig = DEFAULT_SIM): SimConfig {
  if (mode === 'fixed') return base;
  const rng = new SeededRng((seed ^ 0x5bd1e995) >>> 0);
  const on = (): boolean => rng.chance(0.5);
  const rate = (fixed: number): number => (on() ? (mode === 'magnitude' ? rng.int(0, 400) / 1000 : fixed) : 0);
  const f = base.faults;
  const faults = {
    dropRate: rate(f.dropRate), rateLimitRate: rate(f.rateLimitRate), duplicateRate: rate(f.duplicateRate),
    minDelayMs: f.minDelayMs, maxDelayMs: on() ? (mode === 'magnitude' ? rng.int(1, 500) : f.maxDelayMs) : f.minDelayMs,
  };
  const all = [...new Set(KINDS)] as Command['kind'][];
  const picked = all.filter(() => on());
  const kinds = picked.length ? picked : all;
  const partition = on();
  const sized = mode === 'magnitude' ? { rooms: rng.int(1, 5), commands: rng.int(4, 60) } : {};
  return { ...base, ...sized, faults, kinds, partition };
}

export interface HuntResult { readonly sessions: number; readonly failingSeed: number | null; readonly first: SimResult | null }

/** Runs sessions base, base+1, ... until one violates a property or `budget` sessions have run. */
export function hunt(budget: number, base: number, mode: SwarmMode, config: SimConfig = DEFAULT_SIM): HuntResult {
  requireRuns('hunt budget', budget);
  for (let i = 0; i < budget; i++) {
    const seed = base + i;
    const cfg = drawConfig(seed, mode, config);
    const r = runPlan(planSession(seed, cfg), cfg);
    if (r.violations.length > 0) return { sessions: i + 1, failingSeed: seed, first: r };
  }
  return { sessions: budget, failingSeed: null, first: null };
}
