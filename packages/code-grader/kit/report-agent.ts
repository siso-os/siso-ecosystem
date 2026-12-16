// The --agent output: NDJSON, one compact sorted-key object per line. Line 1 is the summary (score, ceilings, how many
// groups exist); then the top fix groups, best points-per-edit first. Token-budgeted: `top` groups, 3 samples each.
import { sortKeys } from './canonical.ts';
import { AGENT_SCHEMA } from './agent.ts';
import type { FixGroup } from './agent.ts';
import type { GradeReport } from './types.ts';

export interface AgentView { readonly groups: readonly FixGroup[]; readonly top: number; readonly runtimeMs: number | null; readonly cmd: string }

function line(v: unknown): string {
  return JSON.stringify(sortKeys(v));
}

export function renderAgent(r: GradeReport, view: AgentView): string {
  const shown = view.groups.slice(0, view.top);
  const summary = {
    schema: AGENT_SCHEMA, repo: r.repo, overall: r.overall, raw: r.raw, grade: r.grade, ms: view.runtimeMs,
    ceilings: r.caps.map((c) => ({ id: c.id, ceiling: c.ceiling, binding: c.binding, precision: c.precision, hits: c.count })),
    groups: view.groups.length, shown: shown.length,
    next: shown[0]?.verifyCmd ?? `${view.cmd} --agent`,
  };
  return `${[summary, ...shown].map(line).join('\n')}\n`;
}
