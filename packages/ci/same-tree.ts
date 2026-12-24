#!/usr/bin/env node
// The same files are proven once. A pull request is tested merged into main as it was then; when main has not moved, the merge
// queue gets the very same files. Of 168 queue runs from 16 to 24 Dec 2026, 119 did. The checks both runs share went red in one of
// them, on a stopwatch.
//
// Every run leaves a paper, an artifact named after the tree it tests, as soon as it starts. `plan` asks here whether a run with this
// tree's paper has a green `certified`: the check without which nothing merges. It does not wait for the rest of that run, because the
// queue starts seconds after it. Any doubt, and any error, is a no: then everything runs. The proofs run in the queue whatever it says,
// for a pull request does not run them. A release still certifies from nothing, and so do the weekly and the manual runs.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';

const WORKFLOW = '.github/workflows/verify.yml';
export const paperName = (tree: string): string => `tests-tree-${tree}`;
type Ask = (path: string) => Promise<unknown>;
type Answer = { readonly run: string | null; readonly why: string };
const list = (v: unknown, key: string): readonly unknown[] => { const l = isRecord(v) ? v[key] : null; return Array.isArray(l) ? l : []; };

/** Why this run is no proof of the tree, or null when it is one: our own repo, this workflow, on the way to main. */
function noProof(run: unknown, repo: string): string | null {
  if (!isRecord(run)) return 'its run cannot be read';
  const from = (key: string): unknown => (isRecord(run[key]) ? run[key]['full_name'] : null);
  if (from('repository') !== repo || from('head_repository') !== repo) return 'its run came from another repo';
  if (run['path'] !== WORKFLOW) return `its run was of ${String(run['path'])}`;
  return run['event'] === 'pull_request' || run['event'] === 'merge_group' ? null : `its run was a ${String(run['event'])}`;
}

/** The run that was green on exactly these files, or null and why there is none. */
export async function provenBy(tree: string, repo: string, ask: Ask): Promise<Answer> {
  if (!/^[0-9a-f]{40}$/.test(tree)) return { run: null, why: `${JSON.stringify(tree)} is not a tree` };
  let why = 'nothing was green on exactly these files yet';
  const found = await ask(`/repos/${repo}/actions/artifacts?name=${paperName(tree)}&per_page=20`);
  for (const paper of list(found, 'artifacts')) {
    if (!isRecord(paper) || paper['name'] !== paperName(tree) || paper['expired'] !== false || !isRecord(paper['workflow_run'])) continue;
    const run = String(paper['workflow_run']['id']);
    const no = noProof(await ask(`/repos/${repo}/actions/runs/${run}`), repo);
    if (no !== null) { why = `run ${run} has them, but ${no}`; continue; }
    const jobs = list(await ask(`/repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100`), 'jobs');
    const verdicts = jobs.filter((j) => isRecord(j) && j['name'] === 'certified').map((j) => (isRecord(j) ? j['conclusion'] : null));
    if (verdicts.length === 1 && verdicts[0] === 'success') return { run, why: `run ${run} was green on exactly these files` };
    const [verdict] = verdicts;
    why = `run ${run} has them, but its verdict is ${typeof verdict === 'string' ? verdict : 'not there yet'}`;
  }
  return { run: null, why };
}

/** A release takes the receipts of its own run, so it never leans on another's. */
export const mayReuse = (event: string, certify: string): boolean => (event === 'pull_request' || event === 'merge_group') && certify === 'false';

async function main(): Promise<void> {
  const text = { type: 'string', default: '' } as const;
  const { values: v } = parseArgs({ options: { event: text, certify: text, 'github-output': { type: 'string' } } });
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim(), repo = process.env['GITHUB_REPOSITORY'] ?? '';
  const ask: Ask = async (path) => {
    const res = await fetch(`${process.env['GITHUB_API_URL'] ?? 'https://api.github.com'}${path}`, {
      headers: { authorization: `Bearer ${process.env['GITHUB_TOKEN'] ?? ''}`, accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return parseJson(await res.text());
  };
  const got: Answer = !mayReuse(v.event, v.certify) ? { run: null, why: 'this run proves everything itself' }
    : await provenBy(tree, repo, ask).catch((e: unknown) => ({ run: null, why: `could not ask: ${e instanceof Error ? e.message : String(e)}` }));
  if (v['github-output'] !== undefined) appendFileSync(v['github-output'], `proven=${String(got.run !== null)}\n`);
  process.stdout.write(`same-tree: ${tree.slice(0, 12)} ${got.run === null ? 'runs in full' : 'is proven'}: ${got.why}\n`);
}
if (import.meta.main) await main();
