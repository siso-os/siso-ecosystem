// Familiar v1 upstream T3 Code durable workflow composer (preamble + core familiar + nightly & real weekly tithe).
import { assertCrossVendor, defaultFamiliarPolicy, type FamiliarPolicy } from './familiar-policy.ts'
import { renderCoreFamiliarBody } from './familiar-workflow-body.ts'
import { renderWorkflowPreamble } from './familiar-workflow-preamble.ts'
import { renderTitheWorkflowBody } from './familiar-workflow-tithe.ts'

export type WorkflowRenderOptions = {
  familiarBin: string
  spellBin: string
  defaultRepo: string
  environmentId?: string | undefined
  scratchBase: string
  nightlyAt?: string | undefined
  titheAt?: string | undefined
  policy?: FamiliarPolicy
}

function renderNightlySchedule(nightlyAt: string): string {
  return `
// Scheduled nightly entrypoint (safe by default: requires store key familiar/schedule-enabled = true)
workflow(
  "familiar-nightly",
  { version: 1, payload: Tick, triggers: [daily(${JSON.stringify(nightlyAt)})], concurrency: 1 },
  Effect.fn(function* (tick) {
    yield* title(\`Familiar nightly \${tick.scheduledAt.slice(0, 10)}\`);
    const enabled = yield* step(
      "check-enabled",
      { returns: Schema.Boolean },
      Effect.map(scheduleEnabled.get, (v) => Option.getOrElse(v, () => false)),
    );
    if (!enabled) return yield* skip("schedule disabled (enable via: t3 workflow store set familiar/schedule-enabled true)");
    const repo = yield* step(
      "load-repo",
      { returns: Schema.String },
      Effect.map(targetRepoStore.get, (v) => Option.getOrElse(v, () => DEFAULT_REPO)),
    );
    const openPrs = yield* step(
      "count-open-prs",
      { returns: Schema.Number },
      Effect.gen(function* () {
        const r = yield* runExec("gh", ["pr", "list", "--label", "familiar", "--state", "open", "--json", "number"], repo);
        if (r.status !== 0) return 0;
        try { const list = JSON.parse(r.stdout.trim()); return Array.isArray(list) ? list.length : 0; } catch { return 0; }
      }),
    );
    return yield* invoke("run-cycle", familiar, { repo, dryRun: false, openPrs, requireApproval: true });
  }),
);
`
}

/** Render a complete, loadable upstream T3 Code durable workflow file (`~/.t3/workflows/familiar.ts`). */
export function renderFamiliarWorkflow(opts: WorkflowRenderOptions): string {
  const policy = opts.policy ?? defaultFamiliarPolicy()
  const xv = assertCrossVendor(policy.lanes.author.vendor, policy.lanes.judge.vendor)
  if (!xv.ok) throw new Error(xv.error ?? 'invalid cross-vendor lanes')
  return (
    renderWorkflowPreamble(opts, policy)
    + renderCoreFamiliarBody()
    + renderNightlySchedule(opts.nightlyAt ?? '03:00')
    + renderTitheWorkflowBody(opts.titheAt ?? '04:30')
  )
}
