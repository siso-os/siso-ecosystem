#!/usr/bin/env node
// siso-workflow-health: which workflows of a repository are red or have gone quiet? workflow-health.yml runs it every day.
//   GH_TOKEN=.. GITHUB_REPOSITORY=owner/name siso-workflow-health.ts [--repo DIR] [--branch main] [--except "a.yml b.yml"]
// DIR is a checkout of the default branch. A line for each fault. Exit: 0 none; 1 some; 2 bad usage, or GitHub does not say.
import { parseArgs } from 'node:util';
import { workflowHealth } from '../packages/ci/workflow-health.api.ts';
import { askGitHub } from '../packages/host/index.ts';

const text = { type: 'string' } as const;
try {
  const { values } = parseArgs({ options: { repo: text, branch: text, except: text } });
  const except = (values.except ?? '').split(/[\s,]+/).filter(Boolean);
  const { looked, faults } = await workflowHealth(values.repo ?? '.', values.branch ?? 'main', Date.now(), askGitHub, except);
  for (const f of faults) process.stdout.write(`- ${f}\n`);
  process.stderr.write(`${String(looked)} workflows looked at, ${String(faults.length)} fault(s)\n`);
  process.exitCode = faults.length === 0 ? 0 : 1;
} catch (e) {
  process.stderr.write(`could not look: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 2;
}
