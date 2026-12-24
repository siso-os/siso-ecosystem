#!/usr/bin/env node
// The same files are proven once. A pull request is tested merged into main as it was then; when main has not moved, the merge
// queue gets the very same files, and the push after it the same again. Of 168 queue runs from 16 to 24 Dec 2026, 119 had exactly
// the files their pull request had just passed with. The checks both runs share went red in one of them, on a stopwatch.
//
// `certified` leaves an artifact named after the tree it was green on. `plan` asks here whether this tree has one. Any doubt, and any
// error, is a no: then everything runs. A release still certifies from nothing, and so do the weekly and the manual runs.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';

const WORKFLOW = '.github/workflows/verify.yml';
export const provenName = (tree: string): string => `proven-tree-${tree}`;
type Ask = (path: string) => Promise<unknown>;
const list = (v: unknown, key: string): readonly unknown[] => { const l = isRecord(v) ? v[key] : null; return Array.isArray(l) ? l : []; };

/** Why this run is no proof of the tree, or null when it is one: our own repo, this workflow, on the way to main, green to the end. */
function noProof(run: unknown, repo: string): string | null {
  if (!isRecord(run)) return 'its run cannot be read';
  const from = (key: string): unknown => (isRecord(run[key]) ? run[key]['full_name'] : null);
  if (from('repository') !== repo || from('head_repository') !== repo) return 'its run came from another repo';
  if (run['path'] !== WORKFLOW) return `its run was of ${String(run['path'])}`;
  if (run['event'] !== 'pull_request' && run['event'] !== 'merge_group') return `its run was a ${String(run['event'])}`;
  return run['status'] === 'completed' && run['conclusion'] === 'success' ? null : 'its run is not green';
}

/** The run that was green on exactly these files, or null and why there is none. */
export async function provenBy(tree: string, repo: string, ask: Ask): Promise<{ readonly run: string | null; readonly why: string }> {
  if (!/^[0-9a-f]{40}$/.test(tree)) return { run: null, why: `${JSON.stringify(tree)} is not a tree` };
  let why = 'nothing was green on exactly these files yet';
  for (const a of list(await ask(`/repos/${repo}/actions/artifacts?per_page=20&name=${provenName(tree)}`), 'artifacts')) {
    if (!isRecord(a) || a['name'] !== provenName(tree) || a['expired'] !== false || !isRecord(a['workflow_run'])) continue;
    const id = String(a['workflow_run']['id']), no = noProof(await ask(`/repos/${repo}/actions/runs/${id}`), repo);
    if (no === null) return { run: id, why: `run ${id} was green on exactly these files` };
    why = no;
  }
  return { run: null, why };
}

/** A release takes the receipts of its own run, so it never leans on another's. */
export const mayReuse = (event: string, certify: string): boolean =>
  (event === 'pull_request' || event === 'push' || (event === 'merge_group' && certify === 'false')) && certify !== 'true';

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
  const got = !mayReuse(v.event, v.certify) ? { run: null, why: 'this run proves everything itself' }
    : await provenBy(tree, repo, ask).catch((e: unknown) => ({ run: null, why: `could not ask: ${e instanceof Error ? e.message : String(e)}` }));
  if (v['github-output'] !== undefined) appendFileSync(v['github-output'], `tree=${tree}\nproven=${String(got.run !== null)}\n`);
  process.stdout.write(`same-tree: ${tree.slice(0, 12)} ${got.run === null ? 'runs in full' : 'is proven'}: ${got.why}\n`);
}
if (import.meta.main) await main();
