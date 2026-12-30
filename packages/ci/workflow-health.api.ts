// Which workflows of a repository are red or have gone quiet, and nobody was told: GitHub mails only whoever last touched a cron, and says
// nothing at all of one that never started. It reads the files of the default branch and asks GitHub how their runs ended.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, mapBounded, parseJson } from '../contract/contract.api.ts';
import type { Ask } from '../host/index.ts';

const HOUR = 3_600_000, DAY = 24 * HOUR, FLOWS = '.github/workflows';
/** Somebody starts these, or another workflow does: no run is no fault. */
const BY_HAND = new Set(['workflow_call', 'workflow_dispatch']);
/** This many red pushes to the default branch in a row are no accident. */
const IN_A_ROW = 3;
/** GitHub also lists each workflow that was ever on a branch, a hundred to a page. */
const PAGES = 20;

export interface Triggers { readonly events: readonly string[]; readonly crons: readonly string[] }
export interface Run {
  readonly event: string; readonly end: string; readonly at: number
  /** Every job that did not pass had waited for a machine and never got one. */
  readonly noMachine: boolean
}
export interface Flow {
  readonly file: string; readonly state: string; readonly triggers: Triggers | null
  /** When the file came to the default branch, and when it last changed there. */
  readonly landed: number; readonly touched: number
  /** Every run there ever was, on any branch. */
  readonly total: number
  /** Runs that came to an end, the newest first: of every kind, of pushes to the default branch, and of the clock. */
  readonly recent: readonly Run[]; readonly pushes: readonly Run[]; readonly clock: readonly Run[]
  /** When the newest green run of any kind started, and the newest green one of the clock; 0 for never. */
  readonly pass: number; readonly clockPass: number
}

const bare = (s: string): string => s.replace(/\s+#.*$/, '').replace(/^#.*$/, '').trim().replaceAll(/^['"]|['"]$/g, '');

/** What starts a workflow, from the `on:` of its file; null when that cannot be read. */
export function triggersOf(text: string): Triggers | null {
  const lines = text.split(/\r?\n/), at = lines.findIndex((l) => /^(?:on|'on'|"on")\s*:/.test(l));
  if (at === -1) return null;
  const inline = bare((lines[at] ?? '').replace(/^[^:]*:/, ''));
  if (inline !== '') {
    const events = inline.replace(/^\[(.*)\]$/, '$1').split(',').map(bare);
    return events.every((e) => /^[a-z_]+$/.test(e)) ? { events, crons: [] } : null;
  }
  const rest = lines.slice(at + 1), stop = rest.findIndex((l) => /^[^\s#-]/.test(l));
  const block = (stop === -1 ? rest : rest.slice(0, stop)).filter((l) => bare(l) !== '');
  const depth = Math.min(...block.map((l) => l.search(/\S/)));
  const events = block.filter((l) => l.search(/\S/) === depth).map((l) => /^(?:- *)?['"]?([a-z_]+)['"]?\s*(?::|$)/.exec(bare(l))?.[1] ?? '');
  const crons = block.flatMap((l) => /\bcron\s*:\s*(?:'([^']+)'|"([^"]+)"|([^#}]+))/.exec(l)?.slice(1).filter(Boolean) ?? []).map((c) => c.trim());
  const whole = events.length > 0 && events.every(Boolean) && events.includes('schedule') === crons.length > 0;
  return whole ? { events, crons } : null;
}

/** The days a cron may leave between two runs. */
function everyDays(cron: string): number {
  const [, , day = '*', month = '*', week = '*'] = cron.split(/\s+/);
  if (month !== '*') return 366;
  if (week !== '*' && week !== '?') return 7;
  return day === '*' || day === '?' ? 1 : 31;
}

const day = (at: number): string => (at === 0 ? 'none ever' : new Date(at).toISOString().slice(0, 10));

/** What is wrong with one workflow. It names dates and never "3 days ago", so the same fault reads the same tomorrow. */
export function faultsOf(f: Flow, now: number): readonly string[] {
  if (f.state === 'disabled_manually') return []; // somebody decided that
  if (f.state.startsWith('disabled')) return [`GitHub switched it off (${f.state}); its last green run: ${day(f.pass)}`];
  if (f.triggers === null) return ['its `on:` could not be read, so nothing was checked'];
  const { events, crons } = f.triggers, out: string[] = [];
  if (events.every((e) => BY_HAND.has(e))) return [];
  const began = Math.max(f.clockPass, f.landed); // a workflow of three days cannot have been silent for seven
  if (f.total === 0) return now - f.landed > 2 * DAY ? [`it never ran since it landed on ${day(f.landed)}`] : [];

  if (crons.length > 0) {
    const every = Math.min(...crons.map(everyDays)), last = f.clock.find((r) => !r.noMachine), quiet = every === 1 ? 7 : every + 2;
    if (f.clock[0]?.noMachine === true && now - began > quiet * DAY) {
      out.push(`no scheduled run has passed in ${String(quiet)} days, for want of a machine; the last that did: ${day(f.clockPass)}`);
    } else if (last === undefined) {
      if (f.clock.length === 0 && now - f.touched > (every + 1) * DAY) out.push(`its schedule never started it; the file last changed on ${day(f.touched)}`);
    } else if (last.end !== 'success') out.push(`its last scheduled run did not pass; the last that did: ${day(f.clockPass)}`);
    else if (now - f.clockPass > quiet * DAY) out.push(`its schedule has not started it since ${day(f.clockPass)}`);
  }
  const pushed = f.pushes.slice(0, IN_A_ROW);
  if (pushed.length === IN_A_ROW && pushed.every((r) => r.end !== 'success')) out.push(`the last ${IN_A_ROW} pushes to the default branch are all red`);
  // Nothing started it for a week: no fault. It was started and nothing passed: one.
  const newest = f.recent[0];
  if (out.length === 0 && newest !== undefined && newest.end !== 'success' && now - newest.at < 7 * DAY && now - f.pass > 7 * DAY) {
    if (now - f.landed > 7 * DAY) out.push(`no run of it has passed in 7 days; the last that did: ${day(f.pass)}`);
  }
  return out;
}

/** GitHub said nothing, or nothing that can be read: then no workflow is called healthy. */
class NoAnswer extends Error {}
async function list(ask: Ask, path: string, key: string | null): Promise<{ all: readonly Record<string, unknown>[]; total: number }> {
  const text = await ask(path), v: unknown = text === null ? null : parseJson(text);
  const all = key === null ? v : isRecord(v) ? v[key] : null;
  if (!Array.isArray(all)) throw new NoAnswer(`GitHub gives no answer to ${path}`);
  return { all: all.filter(isRecord), total: isRecord(v) ? Number(v['total_count'] ?? 0) : all.length };
}
const time = (v: unknown): number => { const t = Date.parse(String(v)); return Number.isNaN(t) ? 0 : t; };

/** A run that was skipped whole says nothing; a cancelled push gave way to the next one. A cancelled scheduled run proved nothing: it counts. */
const runsOf = (all: readonly Record<string, unknown>[]): readonly (Run & { readonly id: string })[] => all
  .map((r) => ({ event: String(r['event']), end: String(r['conclusion']), at: time(r['created_at']), noMachine: false, id: String(r['id']) }))
  .filter((r) => r.end !== 'skipped' && r.end !== 'neutral' && (r.event === 'schedule' || r.end !== 'cancelled'));

async function flowOf(ask: Ask, branch: string, file: string, text: string, known: Record<string, unknown> | undefined): Promise<Flow> {
  const triggers = triggersOf(text), state = typeof known?.['state'] === 'string' ? known['state'] : 'active', main = encodeURIComponent(branch);
  const none = { file, state, triggers, landed: 0, touched: 0, total: 0, recent: [], pushes: [], clock: [], pass: 0, clockPass: 0 };
  if (state === 'disabled_manually' || (triggers !== null && triggers.events.every((e) => BY_HAND.has(e)))) return none;
  const runs = (query: string) => list(ask, `actions/workflows/${file}/runs?${query}`, 'workflow_runs'), nothing = { all: [], total: 0 };
  const timed = known !== undefined && (triggers?.crons.length ?? 0) > 0, pushed = known !== undefined && (triggers?.events.includes('push') ?? false);
  const [commits, any, push, green, clock, clockGreen] = await Promise.all([
    list(ask, `commits?path=${encodeURIComponent(`${FLOWS}/${file}`)}&sha=${main}&per_page=100`, null),
    known === undefined ? nothing : runs('status=completed&per_page=30'),
    pushed ? runs(`event=push&branch=${main}&status=completed&per_page=10`) : nothing,
    known === undefined ? nothing : runs('status=success&per_page=1'),
    timed ? runs('event=schedule&status=completed&per_page=10') : nothing,
    timed ? runs('event=schedule&status=success&per_page=1') : nothing,
  ]);
  const when = commits.all.map((c) => isRecord(c['commit']) && isRecord(c['commit']['committer']) ? time(c['commit']['committer']['date']) : 0);
  return {
    ...none, landed: when.at(-1) ?? 0, touched: when[0] ?? 0, total: any.total,
    recent: runsOf(any.all), pushes: runsOf(push.all), clock: await machines(ask, runsOf(clock.all)),
    pass: time(green.all[0]?.['created_at'] ?? ''), clockPass: time(clockGreen.all[0]?.['created_at'] ?? ''),
  };
}

/** The red runs of the clock up to the first that says something, each asked whether it had machines at all. */
async function machines(ask: Ask, runs: readonly (Run & { readonly id: string })[]): Promise<readonly Run[]> {
  const out: Run[] = [];
  for (const r of runs) {
    if (r.end === 'success' || out.some((o) => !o.noMachine)) { out.push(r); continue; }
    const { all } = await list(ask, `actions/runs/${r.id}/jobs?per_page=100`, 'jobs');
    const red = all.filter((j) => j['conclusion'] !== 'success' && j['conclusion'] !== 'skipped');
    out.push({ ...r, noMachine: red.length > 0 && red.every((j) => j['conclusion'] === 'cancelled' && !Number(j['runner_id'])) });
  }
  return out;
}

export interface Health { readonly looked: number; readonly faults: readonly string[] }

/** Every workflow file of `repo` (a checkout of its default branch), but for those named in `except`. */
export async function workflowHealth(repo: string, branch: string, now: number, ask: Ask, except: readonly string[] = []): Promise<Health> {
  const files = readdirSync(join(repo, FLOWS)).filter((f) => /\.ya?ml$/.test(f)).toSorted();
  const unknown = except.filter((e) => !files.includes(e));
  const known: Record<string, unknown>[] = [];
  for (let page = 1; page <= PAGES; page += 1) {
    const { all, total } = await list(ask, `actions/workflows?per_page=100&page=${String(page)}`, 'workflows');
    known.push(...all);
    if (all.length === 0 || known.length >= total) break;
  }
  const looked = files.filter((f) => !except.includes(f));
  const said = await mapBounded(looked, 4, async (file) => {
    const text = readFileSync(join(repo, FLOWS, file), 'utf8');
    const flow = await flowOf(ask, branch, file, text, known.find((k) => k['path'] === `${FLOWS}/${file}`));
    return faultsOf(flow, now).map((s) => `\`${file}\`: ${s}`);
  });
  return { looked: looked.length, faults: [...unknown.map((u) => `\`${u}\` is excepted and does not exist`), ...said.flat()] };
}
