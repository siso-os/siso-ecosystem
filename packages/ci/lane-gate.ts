// Decide in milliseconds whether one CI job can be skipped. It reads that job's own block in the workflow, never the whole
// file, so a pin bump in another job leaves this one alone. Any doubt runs the job.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseBedrockCi, parseStrictJson, sha256 } from '../contract/contract.api.ts';
import { globMatch } from './glob.ts';

export const LANE_GATE_SCHEMA = 'siso.ci-lane-gate/1';

export interface Lane {
  readonly workflow: string;
  readonly job: string;
  readonly paths: readonly string[];
}

export type LaneReason = 'untouched' | 'path-changed' | 'job-changed' | 'workflow-settings-changed' | 'self-edit' | 'deletion'
  | 'missing-base' | 'missing-job' | 'unreadable-workflow' | 'dirty-checkout';

export interface LaneDecision {
  readonly schema: typeof LANE_GATE_SCHEMA;
  readonly job: string;
  readonly skip: boolean;
  readonly reason: LaneReason;
  /** The file that decided it. */
  readonly detail?: string;
  readonly base?: string;
  readonly head?: string;
  /** Digest of the job block and the workflow settings it inherits. */
  readonly jobSha256?: string;
}

const LANE_GLOB = /^[\w.@+*?{},-]+(?:\/[\w.@+*?{},-]+)*$/;
/** A repo-relative glob without traversal. */
export function laneGlob(value: unknown, where: string): string {
  if (typeof value !== 'string' || !LANE_GLOB.test(value) || value.split('/').some(part => part === '.' || part === '..')) {
    throw new Error(`${where} needs relative globs without traversal`);
  }
  return value;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;
const KEY = /^(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))\s*:(?:\s|$)/;
const keyOf = (line: string): string | undefined => {
  const match = KEY.exec(line.trimStart());
  return match?.[1] ?? match?.[2] ?? match?.[3];
};

/** The lines of each key at the first level of `lines`, or null when the shape is not plain block YAML. */
function blocks(lines: readonly string[]): Map<string, string[]> | null {
  const found = new Map<string, string[]>();
  const first = lines.find(line => line.trim() !== '' && !line.trimStart().startsWith('#'));
  if (first === undefined) return found;
  const level = indentOf(first);
  let current: string[] | undefined;
  for (const line of lines) {
    const text = line.trimStart();
    // A comment at this level or further left stands between two keys and belongs to neither.
    if (text === '' || (text.startsWith('#') && indentOf(line) <= level)) continue;
    if (indentOf(line) > level) { if (!current) return null; current.push(line); continue; }
    const key = indentOf(line) === level ? keyOf(line) : undefined;
    if (key === undefined || found.has(key)) return null;
    current = [line];
    found.set(key, current);
  }
  return found;
}

export interface JobBlock {
  readonly job: string;
  /** `env`, `defaults` and `permissions` of the workflow: the job inherits them. */
  readonly settings: string;
  /** Local actions and workflows the job calls. */
  readonly uses: readonly string[];
}

/** The exact block of one job. `missing` when there is no such job, null when the file needs a real YAML reader to be sure. */
export function readJobBlock(text: string, job: string): JobBlock | 'missing' | null {
  const lines = text.replaceAll('\r\n', '\n').split('\n').map(line => line.trimEnd());
  // An anchor, alias, merge key or second document can move content between jobs. A tab breaks the indentation count.
  if (lines.some(line => /^\s*\t|^(?:---|\.\.\.|%)|(?:^|[:\-[{,]\s+)[&*][\w-]+(?:\s|[\],}]|$)|<<\s*:/.test(line))) return null;
  const top = blocks(lines), body = top?.get('jobs');
  if (!top || (body?.[0] !== undefined && !/^(?:jobs|"jobs"|'jobs')\s*:\s*(?:#.*)?$/.test(body[0]))) return null;
  if (!body) return 'missing';
  const jobs = blocks(body.slice(1));
  if (!jobs) return null;
  const block = jobs.get(job);
  if (!block) return 'missing';
  const uses = block.flatMap(line => /^\s*(?:-\s+)?uses:\s*["']?\.\/([^\s"'#]+)/.exec(line)?.[1] ?? []);
  return {
    job: block.join('\n'), uses: uses.map(path => path.replace(/\/+$/, '')),
    settings: ['env', 'defaults', 'permissions'].flatMap(key => top.get(key) ?? []).join('\n'),
  };
}

export interface LaneFacts {
  readonly base: string | null;
  readonly head: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly changed: readonly { readonly path: string; readonly deleted: boolean }[];
  /** Files or folders that decide how checks run: `proofLockout` and the contract itself. */
  readonly lockout: readonly string[];
  readonly dirty: boolean;
}

const under = (path: string, parent: string): boolean => path === parent || path.startsWith(parent.endsWith('/') ? parent : parent + '/');

/** Pure decision. Skips only when every question has a clear answer. */
export function decideLane(lane: Lane, facts: LaneFacts): LaneDecision {
  const { base, head, before, after, changed, lockout, dirty } = facts;
  const said = (reason: LaneReason, detail?: string, jobSha256?: string): LaneDecision => ({
    schema: LANE_GATE_SCHEMA, job: lane.job, skip: reason === 'untouched', reason, ...(detail === undefined ? {} : { detail }),
    ...(base === null ? {} : { base }), ...(head === '' ? {} : { head }), ...(jobSha256 === undefined ? {} : { jobSha256 }),
  });
  if (base === null || head === '') return said('missing-base');
  if (dirty) return said('dirty-checkout');
  if (before === null || after === null) return said('missing-job', lane.workflow);
  const was = readJobBlock(before, lane.job), now = readJobBlock(after, lane.job);
  if (was === null || now === null) return said('unreadable-workflow', lane.workflow);
  if (was === 'missing' || now === 'missing') return said('missing-job', lane.workflow);
  const digest = sha256(JSON.stringify([now.job, now.settings]));
  if (was.job !== now.job) return said('job-changed', lane.workflow, digest);
  if (was.settings !== now.settings) return said('workflow-settings-changed', lane.workflow, digest);
  for (const { path } of changed) if (lockout.some(item => under(path, item))) return said('self-edit', path, digest);
  const gone = changed.find(file => file.deleted);
  if (gone) return said('deletion', gone.path, digest);
  for (const { path } of changed) {
    if (lane.paths.some(glob => globMatch(glob, path)) || now.uses.some(item => under(path, item))) return said('path-changed', path, digest);
  }
  return said('untouched', undefined, digest);
}

/** What git knows about the change. A question it cannot answer leaves `base` empty, which runs the job. */
function readLaneFacts(repo: string, workflow: string, baseRef: string, lockout: readonly string[]): LaneFacts {
  const git = (...args: string[]): string | null => {
    const run = spawnSync('git', ['--no-optional-locks', '-C', repo, ...args], { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 << 20 });
    return run.status === 0 ? run.stdout : null;
  };
  const commit = (ref: string) => git('rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}')?.trim();
  const head = commit('HEAD') ?? '', from = baseRef === '' ? undefined : commit(baseRef);
  const base = head && from ? git('merge-base', from, head)?.trim() || null : null;
  const diff = base === null ? null : git('diff', '--name-status', '--no-renames', '-z', base, head, '--');
  const status = git('status', '--porcelain', '--untracked-files=no');
  if (base === null || diff === null) return { base: null, head, before: null, after: null, changed: [], lockout, dirty: status !== '' };
  const cells = diff.split('\0'), changed: { path: string; deleted: boolean }[] = [];
  for (let i = 0; i + 1 < cells.length; i += 2) changed.push({ path: cells[i + 1] ?? '', deleted: cells[i] === 'D' });
  const show = (sha: string) => git('show', `${sha}:${workflow}`);
  return { base, head, before: show(base), after: show(head), changed, lockout, dirty: status !== '' };
}

export interface NamedLane extends Lane { readonly id: string }

/** The `lanes` of a contract. */
export function readLanes(value: unknown): NamedLane[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length) throw new Error('lanes needs a nonempty list');
  const seen = new Set<string>();
  return value.map((item: unknown) => {
    if (!isRecord(item) || Object.keys(item).some(key => !['id', 'workflow', 'job', 'paths'].includes(key))) throw new Error('invalid lane');
    const { id, job, paths } = item, workflow = laneGlob(item['workflow'] ?? '.github/workflows/ci.yml', 'lane workflow');
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id) || seen.has(id)) throw new Error('a lane needs a distinct id');
    if (typeof job !== 'string' || !/^[\w-]+$/.test(job)) throw new Error(`lane ${id} needs a job`);
    if (!Array.isArray(paths) || !paths.length) throw new Error(`lane ${id} needs paths`);
    seen.add(id);
    return { id, workflow, job, paths: paths.map((path: unknown) => laneGlob(path, `lane ${id}`)) };
  });
}

function contract(repo: string, path: string): { lanes: NamedLane[]; lockout: string[] } {
  let text: string;
  try { text = readFileSync(join(repo, path), 'utf8'); } catch { return { lanes: [], lockout: [path] }; }
  const parsed = parseStrictJson(text);
  if (!parsed.ok || !isRecord(parsed.value)) throw new Error(`${path} is not valid`);
  return { lanes: readLanes(parsed.value['lanes']), lockout: [path, ...parseBedrockCi(parsed.value).proofLockout] };
}

const USAGE = 'usage: siso ci lane-gate --base SHA (--lane ID | --workflow FILE --job NAME --paths "glob1,glob2")'
  + ' [--config-path bedrock-ci.json] [--github-output]\n';

/** `siso ci lane-gate`: one JSON line. Exit 0 with a decision, 2 for a wrong call. With --github-output it also writes `skip=true|false`. */
export function laneGateMain(args: readonly string[], repo: string, env: NodeJS.ProcessEnv, out: (s: string) => void): number {
  const str = { type: 'string' } as const;
  const { values: v } = parseArgs({ args: [...args], options: {
    base: str, lane: str, workflow: str, job: str, paths: str, 'config-path': { type: 'string', default: 'bedrock-ci.json' },
    'github-output': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (v.help) { out(USAGE); return 0; }
  const direct = v.workflow !== undefined && v.job !== undefined && v.paths !== undefined;
  if (v.base === undefined || direct === (v.lane !== undefined)) throw new Error(USAGE.trim());
  const { lanes, lockout } = contract(repo, laneGlob(v['config-path'], '--config-path'));
  const [lane] = direct ? readLanes([{ id: 'cli', workflow: v.workflow, job: v.job, paths: v.paths?.split(/,(?![^{]*\})/).map(s => s.trim()) }])
    : lanes.filter(item => item.id === v.lane);
  if (!lane) throw new Error(`no lane ${v.lane ?? ''} in ${v['config-path']}`);
  const decision = decideLane(lane, readLaneFacts(repo, lane.workflow, v.base, lockout));
  out(JSON.stringify(decision) + '\n');
  if (v['github-output'] && env['GITHUB_OUTPUT']) appendFileSync(env['GITHUB_OUTPUT'], `skip=${String(decision.skip)}\n`);
  return 0;
}
