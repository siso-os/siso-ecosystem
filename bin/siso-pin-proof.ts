#!/usr/bin/env node
// siso-pin-proof: a pinned program lands only when its own workflow built it from its source and every job of that run was green.
//   siso-pin-proof.ts --base <commit>       run by the merge queue (verify.yml, `plan`), for everything that lands with the run
// A pin is a pin.json under packages/ with `binaries`; its workflow is the one that a change to that folder starts. The run may be of
// an earlier commit with the same source, the same sums and the same workflow file, so nobody waits twice for a machine. Green alone is
// no proof: a build whose source has moved on from the pin compares nothing and is green. So each sum has to stand in a job's log.
// Exit: 0 proved, or no pin changed; 1 not proved, or GitHub does not say; 2 bad usage.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, mapBounded, parseJson } from '../packages/contract/contract.api.ts';

/** The text GitHub answers to a path of this repository, or to a GraphQL query; null when it does not answer. */
export type Ask = (path: string, query?: string) => Promise<string | null>;
interface Pin { readonly source: string; readonly sums: Readonly<Record<string, string>> }
interface Run { readonly id: string; readonly sha: string; readonly state: string }
const FLOWS = '.github/workflows', PINS = 'packages/**/pin.json';
const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(rec) : []);

function git(repo: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${args[0] ?? ''}: ${r.stderr.trim()}`);
  return r.stdout;
}

/** What a pin.json pins: null when it pins no programs; it throws on one that cannot be read. */
function pinOf(text: string): Pin | null {
  const v = rec(parseJson(text));
  if (v['binaries'] === undefined) return null;
  const sums = Object.entries(rec(v['binaries'])).map(([m, s]) => [m, String(s)] as const).toSorted(([a], [b]) => a.localeCompare(b));
  const whole = sums.length > 0 && sums.every(([, s]) => /^[0-9a-f]{64}$/.test(s));
  if (typeof v['source'] !== 'string' || !whole) throw new Error('no source, or no sums');
  return { source: v['source'], sums: Object.fromEntries(sums) };
}
/** The same programs from the same source? What else a pin says (its release, the tools it stands in for) is not the program. */
const same = (text: unknown, pin: Pin): boolean => {
  try { return typeof text === 'string' && JSON.stringify(pinOf(text)) === JSON.stringify(pin); } catch { return false; }
};
/** The pin files of a commit. */
const pinsAt = (repo: string, ref: string): string[] =>
  git(repo, 'ls-tree', '-r', '-z', '--name-only', ref, 'packages/').split('\0').filter((f) => f.endsWith('/pin.json'));

/** The workflows that a change to this folder starts. */
const flowsOf = (repo: string, folder: string): string[] => readdirSync(join(repo, FLOWS)).filter((f) => /\.ya?ml$/.test(f)
  && readFileSync(join(repo, FLOWS, f), 'utf8').split('\n').some((l) => /^\s+paths:/.test(l) && l.includes(`'${folder}/**'`)));

/** Null when a green run of `flow` built exactly this pin, else why not and what to start. */
async function unproved(repo: string, file: string, pin: Pin, flow: string, ask: Ask): Promise<string | null> {
  const silent = 'GitHub gives no answer about its runs: queue the change again';
  const listed = (q: string): Promise<string | null> => ask(`actions/workflows/${flow}/runs?${q}`);
  const lists = await Promise.all([listed('status=success&per_page=100'), listed('per_page=50')]);
  if (lists.includes(null)) return silent;
  const runs = new Map(lists.flatMap((t) => list(rec(parseJson(t ?? ''))['workflow_runs'])).map((r): [string, Run] =>
    [String(r['id']), { id: String(r['id']), sha: String(r['head_sha']), state: String(r['conclusion'] ?? r['status']) }]));
  const shas = [...new Set([...runs.values()].map((r) => r.sha))].filter((s) => /^[0-9a-f]{40}$/.test(s));
  const at = shas.map((s, i) => `p${String(i)}: object(expression: "${s}:${file}") { ... on Blob { text } } `
    + `w${String(i)}: object(expression: "${s}:${FLOWS}/${flow}") { oid }`);
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${at.join(' ')} } }`;
  const told = shas.length === 0 ? '{}' : await ask('graphql', query);
  const blobs = told === null ? null : rec(rec(parseJson(told))['data'])['repository'];
  if (shas.length > 0 && !isRecord(blobs)) return silent;
  const own = git(repo, 'rev-parse', `HEAD:${FLOWS}/${flow}`).trim(), blob = (name: string, i: number) => rec(rec(blobs)[name + String(i)]);
  const ours = new Set(shas.filter((_, i) => same(blob('p', i)['text'], pin) && blob('w', i)['oid'] === own));
  const start = `start it with: gh workflow run ${flow} --ref <your branch>, and queue the change when it is green`;
  const seen: string[] = [];
  for (const run of [...runs.values()].filter((r) => ours.has(r.sha)).toSorted((a, b) => Number(b.id) - Number(a.id))) { // the newest first
    const answer = await ask(`actions/runs/${run.id}/jobs?per_page=100`);
    if (answer === null) return silent;
    const jobs = list(rec(parseJson(answer))['jobs']), bad = jobs.filter((j) => j['conclusion'] !== 'success');
    if (run.state !== 'success' || jobs.length === 0 || bad.length > 0) {
      const which = bad.map((j) => `"${String(j['name']).slice(0, 40)}" is ${String(j['conclusion'] ?? j['status'])}`).join(', ');
      const again = bad.some((j) => j['conclusion'] === null) ? '' : ` (gh run rerun ${run.id} --failed)`;
      seen.push(`run ${run.id} is ${run.state}${which && `: ${which}`}${again}`);
      continue;
    }
    const logs = await mapBounded(jobs, 8, (j) => ask(`actions/jobs/${String(j['id'])}/logs`));
    if (logs.includes(null)) return silent;
    const missing = Object.entries(pin.sums).filter(([machine, sum]) =>
      !logs.some((l) => new RegExp(`Z the pinned ${machine} \\w+ is a build of this source \\(${sum}\\)`).test(l ?? '')));
    if (missing.length === 0) { process.stdout.write(`${file}: built from its source and green in every job, run ${run.id}\n`); return null; }
    seen.push(`run ${run.id} is green and never compared the pinned ${missing.map(([m]) => m).join(', ')}`);
  }
  return seen.length > 0 ? `${seen.slice(0, 3).join('; ')}. Or ${start}` : `no run of ${flow} had this source, these sums and this workflow file: ${start}`;
}

/** Every pin that changed since `base` and is not proved, and every pinned program that has no workflow to prove it. */
export async function pinProblems(repo: string, base: string, ask: Ask): Promise<string[]> {
  const before = new Set(pinsAt(repo, base)), out: string[] = [];
  await mapBounded(pinsAt(repo, 'HEAD'), 4, async (file) => {
    const say = (why: string): void => { out.push(`${file}: ${why}`); };
    const text = git(repo, 'show', `HEAD:${file}`);
    let pin: Pin | null;
    try { pin = pinOf(text); } catch (e) { say(`not a pin (${e instanceof Error ? e.message : String(e)})`); return; }
    if (pin === null) return;
    const flows = flowsOf(repo, dirname(file)), flow = flows[0];
    if (flow === undefined || flows.length > 1) {
      const who = flow === undefined ? 'no workflow builds' : `${flows.join(' and ')} both build`;
      say(`${who} it: one in ${FLOWS} has to have '${dirname(file)}/**' in its paths`);
      return;
    }
    if (before.has(file) && same(git(repo, 'show', `${base}:${file}`), pin)) return;
    const why = await unproved(repo, file, pin, flow, ask);
    if (why !== null) say(why);
  });
  return out.toSorted();
}

const askGitHub: Ask = async (path, query) => {
  const repo = process.env['GITHUB_REPOSITORY'] ?? '', [owner, name] = repo.split('/'), token = process.env['GH_TOKEN'] ?? '';
  const url = `${process.env['GITHUB_API_URL'] ?? 'https://api.github.com'}/${query === undefined ? `repos/${repo}/${path}` : path}`;
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` };
  const body = query === undefined ? {} : { method: 'POST', body: JSON.stringify({ query, variables: { owner, name } }) };
  const once = async (): Promise<string | null> => {
    try {
      const r = await fetch(url, { headers, ...body, signal: AbortSignal.timeout(20_000) });
      if (r.ok) return await r.text();
      process.stderr.write(`GitHub answers ${String(r.status)} to ${path}\n`);
    } catch (e) { process.stderr.write(`GitHub does not answer ${path}: ${String(e)}\n`); }
    return null;
  };
  return await once() ?? once(); // a second time, for a connection that broke
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { base } = parseArgs({ options: { base: { type: 'string' } } }).values;
  if (!base) { process.stderr.write('usage: siso-pin-proof.ts --base <commit>\n'); process.exit(2); }
  const problems = await pinProblems(process.cwd(), base, askGitHub);
  for (const p of problems) process.stdout.write(`::error::${p}\n`);
  if (problems.length === 0) process.stdout.write(`pinned programs: every one in ${PINS} that changed is proved\n`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
