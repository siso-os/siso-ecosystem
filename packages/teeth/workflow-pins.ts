// The kit's own workflow, pinned job by job. The laws in workflow-and-lint-lock.ts name the weakenings somebody thought of;
// a review found twelve more that passed all of them (a second --base, a dead `if false`, a matrix spelled another way). A
// changed job is red until somebody writes down that everything in it still runs. Comments and blank lines are free.
import { isRecord, sha256 } from '../contract/contract.api.ts';
import type { V2Finding as Finding } from '../gates/index.ts';
import { workflowJobs } from './workflow-and-lint-lock.ts';

export const WORKFLOW_PINS = 'packages/teeth/workflow-pins.json';
const AROUND = 'around the jobs';
const finding = (file: string, line: number, message: string, fix: string): Finding => ({
  gate: 'workflow-lock', rule: 'workflow/changed-job', file, line, message, fix, see: 'packages/teeth/workflow-pins.ts', severity: 'error', kind: 'safety',
});
export const pin = (text: string): string =>
  sha256(text.split('\n').map((l) => l.trimEnd()).filter((l) => !/^\s*(?:#|$)/.test(l)).join('\n')).slice(0, 16);

export function checkWorkflowPins(file: string, text: string, pins: unknown): Finding[] {
  const jobs = workflowJobs(text), pinned = isRecord(pins) ? pins : {};
  const now = new Map([[AROUND, { line: 1, sha: pin(jobs.reduce((rest, j) => rest.replace(j.body, () => ''), text)) }],
    ...jobs.map((j) => [j.name, { line: j.line, sha: pin(j.body) }] as const)]);
  const out = [...now].filter(([name, { sha }]) => pinned[name] !== sha).map(([name, { line, sha }]) => finding(file, line,
    `${name === AROUND ? 'what stands around the jobs' : `job ${name}`} is not what was last checked.`,
    `read your change: does every test, proof, mutant and repeat still run, as often? Then set "${name}": "${sha}" in ${WORKFLOW_PINS}.`));
  const gone = Object.keys(pinned).filter((name) => !now.has(name) && !name.startsWith('.github/')).map((name) => finding(file, 1, `job ${name} is gone.`,
    `say in the commit what runs in its place, then delete "${name}" from ${WORKFLOW_PINS}.`));
  return [...out, ...gone];
}
