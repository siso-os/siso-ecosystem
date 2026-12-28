#!/usr/bin/env node
// siso-dst-explore: run N sessions from a fresh base seed (optionally sharded across worker threads),
// algebraically minimize failures, and write the seeds.json receipt.
//   siso-dst-explore.ts [--runs 2000] [--workers 1|N|auto] [--batch N] [--out seeds.json] [--tree SHA]
//   replay: SISO_DST_SEED=<base> node packages/dst/bin/siso-dst-explore.ts --runs 1
// --out's directory is created first: on a fresh checkout .siso/receipts does not exist yet.
// Prints the base seed first, so any run can be replayed exactly. Exit 0 = no failure, 1 = failures, 2 = usage.
import { mkdirSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { must, parseCents } from '../../contract/index.ts';
import { addCents, splitCents } from '../../contract/contract.api.ts';
import { freshSeedBase } from '../explore.ts';
import type { Failing, SeedsReceipt } from '../explore.ts';
import { minimizeTrace, prefixTo } from '../minimize.ts';
import { CALM } from '../network.ts';
import { runShardPool } from '../shard-pool.ts';
import { DEFAULT_SIM, planSession, runPlan } from '../simulate.ts';
import type { Plan, SimConfig } from '../simulate.ts';

type PlanCommand = Plan['commands'][number];
const ONE_CENT = must(parseCents(1));

const firstBroken = (plan: Plan, config: SimConfig): string | null =>
  runPlan(plan, config).violations[0]?.broken[0] ?? null;

const showCommand = (draft: PlanCommand['draft']): string =>
  `${draft.kind} ${draft.room}${draft.kind === 'tip' ? ` ${draft.cents}` : ''}`;

function simplifyPlanCommand(entry: PlanCommand): readonly PlanCommand[] {
  const out: PlanCommand[] = [];
  if (entry.draft.kind === 'tip' && entry.draft.cents > ONE_CENT) {
    out.push({ at: entry.at, draft: { ...entry.draft, cents: ONE_CENT } });
    const [, half] = splitCents(entry.draft.cents, [5000, 5000]);
    if (half !== undefined && half > ONE_CENT && half < entry.draft.cents) {
      out.push({ at: entry.at, draft: { ...entry.draft, cents: half } });
    }
  }
  return out;
}

function mergePlanCommands(a: PlanCommand, b: PlanCommand): PlanCommand | null {
  if (a.draft.kind === 'tip' && b.draft.kind === 'tip' && a.draft.room === b.draft.room) {
    return {
      at: a.at,
      draft: { ...a.draft, cents: addCents(a.draft.cents, b.draft.cents) },
    };
  }
  return null;
}

function shrinkFailure(seed: number, config: SimConfig): Failing | null {
  const plan = planSession(seed, config);
  const run = runPlan(plan, config);
  const first = run.violations[0];
  const property = first?.broken[0];
  if (first === undefined || property === undefined) return null;

  const calmCfg: SimConfig = { ...config, faults: CALM };
  const deliveredPrefix = prefixTo(run.delivered, first.step - 1);
  const calmPlan: Plan = {
    seed,
    cut: null,
    commands: deliveredPrefix.map((draft, i) => ({ at: i + 1, draft })),
  };
  const calm = firstBroken(calmPlan, calmCfg) === property;
  const cfg = calm ? calmCfg : config;
  const basePlan = calm ? calmPlan : plan;
  const minimized = minimizeTrace(
    basePlan.commands,
    (commands) => firstBroken({ ...basePlan, commands }, cfg) === property,
    { simplify: simplifyPlanCommand, merge: mergePlanCommands },
  );

  return {
    id: `seed:${property}:${seed}`,
    property,
    seed,
    original: config.commands,
    cmd: `SISO_DST_SEED=${seed} node packages/dst/bin/siso-dst-explore.ts --runs 1`,
    shrunk: {
      faults: calm ? 'calm' : 'chaos',
      partition: basePlan.cut !== null,
      commands: minimized.ops.map((c) => showCommand(c.draft)),
    },
  };
}

let values: { runs?: string; out?: string; tree?: string; workers?: string; batch?: string };
try {
  values = parseArgs({
    options: {
      runs: { type: 'string', default: '2000' },
      out: { type: 'string' },
      tree: { type: 'string' },
      workers: { type: 'string', default: '1' },
      batch: { type: 'string' },
    },
  }).values;
} catch (e) {
  console.error(`siso-dst-explore: ${String(e)}`);
  process.exit(2);
}

const runs = Number(values.runs);
if (!Number.isSafeInteger(runs) || runs < 1) {
  console.error('siso-dst-explore: --runs must be a positive integer');
  process.exit(2);
}

const rawWorkers = values.workers ?? '1';
const workers = rawWorkers === 'auto' ? Math.max(1, availableParallelism()) : Number(rawWorkers);
if (!Number.isSafeInteger(workers) || workers < 1) {
  console.error('siso-dst-explore: --workers must be a positive integer or "auto"');
  process.exit(2);
}

const batchSize = values.batch !== undefined ? Number(values.batch) : undefined;
if (batchSize !== undefined && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
  console.error('siso-dst-explore: --batch must be a positive integer');
  process.exit(2);
}

const base = freshSeedBase();
console.log(`dst: seed base ${base} (replay: SISO_DST_SEED=${base})`);

const campaign = await runShardPool({
  startSeed: base,
  count: runs,
  workers,
  ...(batchSize !== undefined ? { batchSize } : {}),
});

const failing: Failing[] = [];
for (const hit of campaign.failures.slice(0, 3)) {
  const shrunk = shrinkFailure(hit.seed, DEFAULT_SIM);
  if (shrunk !== null) failing.push(shrunk);
}

const receipt: SeedsReceipt & { readonly digest: string; readonly workers: number } = {
  schema: 'siso.seeds/1',
  tree: values.tree ?? null,
  base,
  freshRuns: campaign.seeds,
  failures: campaign.failures.length,
  ops: campaign.ops,
  failing,
  digest: campaign.digest,
  workers: campaign.workers,
};

if (values.out) {
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(receipt, null, 2)}\n`);
}

console.log(
  `dst: ${receipt.freshRuns} fresh runs, ${receipt.failures} failures, ${receipt.ops} ops, `
  + `digest ${receipt.digest} (workers=${receipt.workers})`,
);
for (const f of receipt.failing) {
  console.log(`FAIL ${f.id}: ${f.shrunk.commands.join(' ; ')} (${f.shrunk.faults})`);
}
process.exit(receipt.failures === 0 ? 0 : 1);
