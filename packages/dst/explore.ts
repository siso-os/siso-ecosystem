// The explorer: fresh seeds every run (printed for replay), then deterministic shrinking of any failure to a
// minimal command sequence, then a seeds.json receipt that the work router reads as R1 `regress-seed` items.
// FABLE-2 §2.1 P2: pinned seeds search the same points forever, so the base seed rotates unless BEDROCK_DST_SEED pins it.
import { randomInt } from 'node:crypto';
import { requireRuns } from '../contract/contract.api.ts';
import { CALM } from './network.ts';
import { runPlan, planSession } from './simulate.ts';
import type { Plan, SimConfig } from './simulate.ts';

export type Shrunk = { readonly faults: 'calm' | 'chaos'; readonly partition: boolean; readonly commands: readonly string[] };
export type Failing = { readonly id: string; readonly property: string; readonly seed: number; readonly cmd: string; readonly original: number; readonly shrunk: Shrunk };
export type SeedsReceipt = {
  readonly schema: 'bedrock.seeds/1'; readonly tree: string | null; readonly base: number; readonly freshRuns: number;
  readonly failures: number; readonly ops: number; readonly failing: readonly Failing[];
};

/** A fresh base seed per run, unless BEDROCK_DST_SEED replays one. */
export function freshSeedBase(env: NodeJS.ProcessEnv = process.env): number {
  const pinned = env['BEDROCK_DST_SEED'];
  if (pinned !== undefined && /^\d+$/.test(pinned)) return Number(pinned);
  return randomInt(1, 2 ** 31 - 1);
}

const firstBroken = (plan: Plan, config: SimConfig): string | null => runPlan(plan, config).violations[0]?.broken[0] ?? null;

/** ddmin over the command list: the result still breaks `property`, and removing any single command fixes it. */
export function ddmin<T>(items: readonly T[], fails: (xs: readonly T[]) => boolean): readonly T[] {
  let cur = items;
  let n = 2;
  while (cur.length >= 2) {
    const size = Math.ceil(cur.length / n);
    let reduced = false;
    for (let i = 0; i < cur.length; i += size) {
      const complement = [...cur.slice(0, i), ...cur.slice(i + size)];
      if (fails(complement)) { cur = complement; n = Math.max(n - 1, 2); reduced = true; break; }
    }
    if (!reduced) { if (n >= cur.length) break; n = Math.min(n * 2, cur.length); }
  }
  for (let i = cur.length - 1; i >= 0 && cur.length > 1; i--) {
    const without = [...cur.slice(0, i), ...cur.slice(i + 1)];
    if (fails(without)) cur = without;
  }
  return cur;
}

/**
 * Shrinks a failing seed deterministically. The core is pure, so the delivered prefix up to the first violation,
 * replayed in order on a calm network with no partition, reproduces it; ddmin then cuts that sequence to 1-minimal.
 * If the calm replay does not reproduce (a fault-dependent bug), ddmin runs on the original chaotic plan instead.
 */
export function shrink(seed: number, config: SimConfig): { property: string; plan: Plan; calm: boolean } | null {
  const plan = planSession(seed, config);
  const run = runPlan(plan, config);
  const first = run.violations[0];
  const property = first?.broken[0];
  if (first === undefined || property === undefined) return null;
  const calmCfg = { ...config, faults: CALM };
  const calmPlan: Plan = { seed, cut: null, commands: run.delivered.slice(0, first.step).map((draft, i) => ({ at: i + 1, draft })) };
  const calm = firstBroken(calmPlan, calmCfg) === property;
  const cfg = calm ? calmCfg : config;
  const base = calm ? calmPlan : plan;
  const commands = ddmin(base.commands, (cs) => firstBroken({ ...base, commands: cs }, cfg) === property);
  return { property, plan: { ...base, commands }, calm };
}

const show = (d: Plan['commands'][number]['draft']): string => `${d.kind} ${d.room}${d.kind === 'tip' ? ` ${d.cents}` : ''}`;

export function explore(runs: number, base: number, config: SimConfig, tree: string | null = null): SeedsReceipt {
  requireRuns('explore runs', runs);
  const failing: Failing[] = [];
  let failures = 0;
  let ops = 0;
  for (let i = 0; i < runs; i++) {
    const seed = base + i;
    const r = runPlan(planSession(seed, config), config);
    ops += r.ops;
    if (r.violations.length === 0) continue;
    failures++;
    if (failing.length >= 3) continue; // shrink the first three; the count keeps every failure
    const s = shrink(seed, config);
    if (s === null) continue;
    failing.push({
      id: `seed:${s.property}:${seed}`, property: s.property, seed, original: config.commands,
      cmd: `BEDROCK_DST_SEED=${seed} node packages/dst/bin/dst-explore.ts --runs 1`,
      shrunk: { faults: s.calm ? 'calm' : 'chaos', partition: s.plan.cut !== null, commands: s.plan.commands.map((c) => show(c.draft)) },
    });
  }
  return { schema: 'bedrock.seeds/1', tree, base, freshRuns: runs, failures, ops, failing };
}
