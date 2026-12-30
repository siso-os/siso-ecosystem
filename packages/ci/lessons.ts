// `siso ci lessons`: which failures keep coming back, in which repositories, since which commit, and whether a fix held.
// It reads GitHub Actions, keeps what it read in one private ledger file, and works every answer out from that ledger.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { field, isRecord, mapBounded, parseJson, parseStrictJson, sha256, writeFileWhole } from '../contract/contract.api.ts';
import { logFailures, steady } from './verify-digest.ts';

export const LESSONS_SCHEMA = 'siso.ci-lessons/1';
const DAY = 86_400_000, COMMON = 3, KEEP_DAYS = 30, MAX_PAGES = 10, AT_ONCE = 4, MAX_LEDGER = 64 * 1024 * 1024;

/** What failed, and in which jobs it was ever seen. `machine` is a job that stopped without a failing step: its runner died, never
 * started, or it was cancelled. */
export interface Note { readonly kind: string; readonly name: string; readonly message?: string; readonly jobs: readonly string[] }
export interface RunRow {
  readonly repo: string;
  readonly id: number;
  readonly attempt: number;
  readonly workflow: string;
  readonly branch: string;
  readonly main: boolean;
  readonly sha: string;
  readonly at: string;
  /** Keys into `notes`. Empty when the run passed. */
  readonly failed: readonly string[];
  /** Passed only after a retry on the same commit. */
  readonly retried?: true;
  /** Jobs that were red or cancelled and named no test: whether their tests failed is not known. */
  readonly silent?: readonly string[];
  /** Keys that only jobs named which began after every other red job had ended: they repeat what those said. */
  readonly echo?: readonly string[];
}
export interface Ledger {
  readonly schema: typeof LESSONS_SCHEMA;
  readonly runs: readonly RunRow[];
  readonly notes: Readonly<Record<string, Note>>;
  /** Failures somebody has fixed for good: what guards each, and since when. */
  readonly guards: Readonly<Record<string, { readonly by: string; readonly at: string }>>;
}
export interface Lesson {
  readonly why: 'standing' | 'came-back' | 'common' | 'shared' | 'flaky' | 'machine';
  readonly repos: readonly string[];
  readonly workflow?: string;
  readonly runs: number;
  /** How many different changes it hit, when that is why it is here. */
  readonly changes?: number;
  readonly since: string;
  /** The newest run that failed this way: a lesson last seen before its fix landed needs nobody. */
  readonly last: string;
  /** The first red commit, and the last one before it that did not fail this way. */
  readonly firstBad?: string;
  readonly lastGood?: string;
  readonly keys: readonly string[];
  readonly names: readonly string[];
  readonly guard?: string;
}

/** Reads one GitHub API path. Any failure to read must throw: a missing answer is not an empty one. */
export type Read = (path: string) => Promise<string>;
const run = promisify(execFile);
/** The job name of a run that never got as far as its jobs. */
const EVERY_JOB = '*';
const reason = (error: unknown): string => String(error instanceof Error ? error.message : error);
/** The last line: before it, Node says which command failed, and only then the command says why. */
const cause = (error: unknown): string => reason(error).trim().split('\n').at(-1) ?? '';
const LATER = 'left for the next call';
/** GitHub's hourly limit belongs to everybody on the same login. Its first refusal ends all reading: asking on only takes from them. */
const untilRefused = (read: Read): Read => {
  let refused = false;
  return async (path) => {
    if (refused) throw new Error(LATER);
    try { return await read(path); }
    catch (error) { refused ||= /rate limit/i.test(reason(error)); throw error; }
  };
};
/** gh prints nothing for a log with colour codes in it unless it is told to, and older versions do not know the flag. */
export const readGitHub: Read = async (path) => {
  const ask = async (flags: readonly string[]) => (await run('gh', ['api', ...flags, path], { maxBuffer: 256 * 1024 * 1024 })).stdout;
  if (!path.endsWith('/logs')) return ask([]);
  try { return await ask(['--allow-escape-sequences']); }
  catch (error) { if (/unknown flag/.test(String(field(error, 'stderr')))) return ask([]); throw error; }
};

const text = (value: unknown, key: string): string => { const found = field(value, key); return typeof found === 'string' ? found : ''; };
const count = (value: unknown, key: string): number => { const found = field(value, key); return typeof found === 'number' ? found : 0; };
const list = (value: unknown, key: string): Record<string, unknown>[] => {
  const found = field(value, key);
  if (!Array.isArray(found)) throw new Error(`GitHub sent no ${key}`);
  return found.filter(isRecord);
};
/** A test keeps its key when its message, its line or its place in the log changes. */
const noteKey = ({ kind, name }: Pick<Note, 'kind' | 'name'>): string => sha256(JSON.stringify([kind, steady(name)])).slice(0, 16);

const namesTest = (note: Note | undefined): boolean => note !== undefined && note.kind !== 'machine' && note.kind !== 'step';

/** What one red job says: the tests its log names, else its failing step, else that its machine stopped. */
async function jobNotes(read: Read, repo: string, job: Record<string, unknown>, logs: boolean): Promise<Note[]> {
  const name = text(job, 'name'), steps = Array.isArray(job['steps']) ? job['steps'].filter(isRecord) : [];
  const broken = steps.find(step => text(step, 'conclusion') === 'failure' || text(step, 'conclusion') === 'timed_out');
  if (!broken) return [{ kind: 'machine', jobs: [name], name: `${name}: ${steps.length ? 'its machine stopped' : 'never started'}` }];
  const step: Note = { kind: 'step', jobs: [name], name: `${name} / ${text(broken, 'name')}` };
  if (!logs) return [step];
  let log: string;
  // GitHub deletes old logs, and loses one when the machine dies while sending it. The failing step is still known.
  try { log = await read(`repos/${repo}/actions/jobs/${String(count(job, 'id'))}/logs`); }
  catch (error) { if (/HTTP 4(?:04|10)\b/.test(reason(error))) return [step]; throw error; }
  // An annotation repeats what the log says, or only that a step failed.
  const named = logFailures(log).filter(one => one.kind !== 'actions');
  return named.length ? named.map(({ kind, name: what, message }) => ({ kind, jobs: [name], name: what, ...(message ? { message } : {}) })) : [step];
}

export interface CollectOptions {
  readonly repo: string;
  /** False for a repository whose logs must stay where they are: only job and step names are read. */
  readonly logs: boolean;
  readonly days: number;
  readonly now: Date;
  readonly read: Read;
  /** How many red runs to read at most, the newest first. */
  readonly most: number;
}
/** `unread` says what is missing, in words. `told` is how many red runs were read. */
interface Collected { readonly ledger: Ledger; readonly unread: readonly string[]; readonly told: number }

const EMPTY: Ledger = { schema: LESSONS_SCHEMA, runs: [], notes: {}, guards: {} };
const rowKey = ({ repo, id, attempt }: Pick<RunRow, 'repo' | 'id' | 'attempt'>): string => `${repo}#${String(id)}.${String(attempt)}`;

/** Adds the runs the ledger does not have yet. A run it has is never read again, so one that could not be read whole is left out and counted. */
async function collect(before: Ledger, options: CollectOptions): Promise<Collected> {
  const { read, now, repo, logs } = options;
  const rows = new Map(before.runs.map(row => [rowKey(row), row])), notes: Record<string, Note> = { ...before.notes }, unread: string[] = [];
  const from = new Date(now.getTime() - options.days * DAY).toISOString().slice(0, 10);
  const main = text(parseJson(await read(`repos/${repo}`)), 'default_branch');
  const found: Record<string, unknown>[] = [];
  for (const status of ['failure', 'timed_out', 'startup_failure', 'success']) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const query = `status=${status}&created=%3E%3D${from}&per_page=100&page=${String(page)}`;
      const batch = list(parseJson(await read(`repos/${repo}/actions/runs?${query}`)), 'workflow_runs');
      found.push(...batch);
      if (batch.length < 100) break;
    }
  }
  const fresh = found.flatMap((one) => {
    const green = text(one, 'conclusion') === 'success', attempt = Math.max(1, count(one, 'run_attempt')), branch = text(one, 'head_branch');
    const row: RunRow = { repo, id: count(one, 'id'), attempt, workflow: text(one, 'name') || text(one, 'path'), branch,
      main: branch === main && text(one, 'event') !== 'pull_request', sha: text(one, 'head_sha'), at: text(one, 'created_at'), failed: [] };
    return rows.has(rowKey(row)) || (green && !row.main && attempt === 1) ? [] : [{ row, green }];
  });
  const tell = async ({ row, green }: (typeof fresh)[number]): Promise<RunRow> => {
    // A run that passed on a retry: what failed the time before is what is flaky.
    const attempt = green ? row.attempt - 1 : row.attempt;
    const jobs = list(parseJson(await read(`repos/${repo}/actions/runs/${String(row.id)}/attempts/${String(attempt)}/jobs?per_page=100`)), 'jobs');
    const red = jobs.filter(job => ['failure', 'timed_out', 'startup_failure'].includes(text(job, 'conclusion')));
    const cancelled = green ? [] : jobs.filter(job => text(job, 'conclusion') === 'cancelled').map(job => text(job, 'name'));
    const byJob = await mapBounded(red, AT_ONCE, job => jobNotes(read, repo, job, logs)), said = byJob.flat();
    const ends = red.map(job => text(job, 'completed_at'));
    const last = red.length < 2 ? -1 : red.findIndex((job, at) => ends.every((end, other) => other === at || end <= text(job, 'started_at')));
    const first = new Set(byJob.flatMap((notesOf, at) => at === last ? [] : notesOf.map(noteKey)));
    const echo = (byJob[last] ?? []).map(noteKey).filter(key => !first.has(key));
    // GitHub also calls a run failed when no job failed but one was cancelled, as when no runner ever took it.
    if (!said.length) said.push(...cancelled.map(job => ({ kind: 'machine', jobs: [job], name: `${job}: cancelled before it finished` })));
    if (!green && !said.length) said.push({ kind: 'step', jobs: [EVERY_JOB], name: `${row.workflow}: did not start` });
    const keys = said.map((note) => {
      const key = noteKey(note);
      notes[key] = { ...note, jobs: [...new Set([...notes[key]?.jobs ?? [], ...note.jobs])].toSorted() };
      return key;
    });
    const silent = [...new Set([...cancelled, ...said.flatMap(note => namesTest(note) ? [] : note.jobs)])].toSorted();
    return { ...row, failed: [...new Set(keys)].toSorted(), ...(echo.length ? { echo } : {}),
      ...(green ? { retried: true as const } : silent.length ? { silent } : {}) };
  };
  // A run that passed at once says all there is to say in the list.
  const plain = fresh.filter(({ row, green }) => green && row.attempt === 1), costly = fresh.filter(one => !plain.includes(one));
  for (const { row } of plain) rows.set(rowKey(row), row);
  const told = costly.toSorted((a, b) => b.row.at.localeCompare(a.row.at)).slice(0, options.most);
  if (costly.length > told.length) unread.push(`${repo}: ${String(costly.length - told.length)} red runs ${LATER}`);
  await mapBounded(told, AT_ONCE, async (one) => {
    try { rows.set(rowKey(one.row), await tell(one)); }
    catch (error) { unread.push(`could not read ${repo} run ${String(one.row.id)}: ${cause(error)}`); }
  });
  const oldest = new Date(now.getTime() - KEEP_DAYS * DAY).toISOString();
  const runs = [...rows.values()].filter(row => row.at >= oldest).toSorted((a, b) => a.at.localeCompare(b.at) || a.id - b.id);
  const used = new Set([...runs.flatMap(row => row.failed), ...Object.keys(before.guards)]);
  const kept = Object.fromEntries(Object.entries(notes).filter(([key]) => used.has(key)).toSorted(([a], [b]) => a.localeCompare(b)));
  return { ledger: { ...before, runs, notes: kept }, unread, told: told.length };
}

const groups = <T>(items: readonly T[], by: (item: T) => string): T[][] => {
  const out = new Map<string, T[]>();
  for (const item of items) { const key = by(item), group = out.get(key); if (group) group.push(item); else out.set(key, [item]); }
  return [...out.values()];
};
/** The message without the names in it, so that two repositories can be seen to fail for one reason. */
const shape = (note: Note): string => {
  const said = steady(note.message ?? '').replace(/(['"`]).*?\1/g, '*').replace(/[\w.-]*\/[\w./-]+/g, '*');
  return said.replace(/[^a-z]/gi, '').length >= 20 ? said : `${note.kind}: ${steady(note.name)}`;
};

/** The change a run was for. A merge queue makes a new branch for each try of one pull request. */
const change = ({ branch }: RunRow): string => /^gh-readonly-queue\/.*\/(pr-\d+)-/.exec(branch)?.[1] ?? branch;

/** Everything worth somebody's time, the most urgent first. */
function lessons(ledger: Ledger): Lesson[] {
  const { runs, notes, guards } = ledger, out: Lesson[] = [];
  const name = (key: string): string => notes[key]?.name ?? key;
  const isMachine = (key: string): boolean => notes[key]?.kind === 'machine';
  const lesson = (why: Lesson['why'], unsorted: readonly string[], rows: readonly RunRow[], more: Partial<Lesson> = {}): Lesson => {
    const keys = unsorted.toSorted((a, b) => name(a).localeCompare(name(b)));
    return { why, repos: [...new Set(rows.map(row => row.repo))].toSorted(), runs: rows.length, since: rows[0]?.at ?? '', last: rows.at(-1)?.at ?? '',
      keys, names: keys.map(name), ...more };
  };

  for (const line of groups(runs.filter(row => row.main), row => `${row.repo}\0${row.workflow}`)) {
    // A run whose machine died says nothing about the code, for or against.
    const told = line.filter(row => row.retried || !row.failed.length || !row.failed.every(isMachine));
    const streaks = [...new Set(told.flatMap(row => row.failed))].filter(key => !isMachine(key)).flatMap((key) => {
      // Only a run that would have named this test says that it did not fail.
      const mute = (row: RunRow): boolean => row.silent?.some(job => job === EVERY_JOB || notes[key]?.jobs.includes(job) === true) === true;
      const heard = !namesTest(notes[key]) ? told : told.filter(row => row.failed.includes(key) || !mute(row));
      const from = heard.findLastIndex(row => row.retried === true || !row.failed.includes(key)) + 1, rows = heard.slice(from);
      return rows.length < 2 ? [] : [{ key, rows, good: heard[from - 1]?.sha }];
    });
    for (const together of groups(streaks, one => one.rows.map(rowKey).join())) {
      const { rows, good } = together[0] ?? { rows: [] };
      out.push(lesson('standing', together.map(one => one.key), rows,
        { workflow: rows[0]?.workflow ?? '', firstBad: rows[0]?.sha ?? '', ...(good ? { lastGood: good } : {}) }));
    }
  }
  const standing = new Set(out.flatMap(one => one.keys.map(key => `${one.repos.join()}\0${key}`)));
  const common: { key: string; rows: RunRow[] }[] = [], flaky: typeof common = [];
  const byKey = groups(runs.flatMap(row => row.failed.map(key => ({ key, row }))), one => one.key);
  for (const seen of byKey) {
    const key = seen[0]?.key ?? '', guard = guards[key], after = guard ? seen.map(one => one.row).filter(row => row.at > guard.at) : [];
    if (guard && after.length) out.push(lesson('came-back', [key], after, { guard: guard.by }));
    const retried = seen.map(one => one.row).filter(row => row.retried);
    if (retried.length && !isMachine(key)) flaky.push({ key, rows: retried });
    if (guard || isMachine(key)) continue;
    for (const rows of groups(seen.map(one => one.row).filter(row => !row.retried && !row.echo?.includes(key)), row => row.repo)) {
      if (new Set(rows.map(change)).size >= COMMON && !standing.has(`${rows[0]?.repo ?? ''}\0${key}`)) common.push({ key, rows });
    }
  }
  // What failed in exactly the same runs is one lesson.
  const sameRuns = (seen: typeof common): typeof common[] => groups(seen, one => one.rows.map(rowKey).join());
  for (const same of sameRuns(common)) {
    const rows = same[0]?.rows ?? [];
    out.push(lesson('common', same.map(one => one.key), rows, { changes: new Set(rows.map(change)).size }));
  }
  for (const same of sameRuns(flaky)) out.push(lesson('flaky', same.map(one => one.key), same[0]?.rows ?? []));
  for (const alike of groups(byKey, seen => { const note = notes[seen[0]?.key ?? '']; return note ? shape(note) : ''; })) {
    const keys = alike.map(seen => seen[0]?.key ?? ''), rows = [...new Set(alike.flat().map(one => one.row))].toSorted((a, b) => a.at.localeCompare(b.at));
    if (keys.every(key => guards[key])) continue;
    if (keys.every(isMachine)) { if (rows.length > 1) out.push(lesson('machine', keys, rows)); }
    else if (new Set(rows.map(row => row.repo)).size > 1) out.push(lesson('shared', keys, rows));
  }
  const order: readonly Lesson['why'][] = ['standing', 'came-back', 'common', 'shared', 'flaky', 'machine'];
  return out.toSorted((a, b) => order.indexOf(a.why) - order.indexOf(b.why) || b.runs - a.runs || a.since.localeCompare(b.since));
}

const TITLES: Readonly<Record<Lesson['why'], string>> = {
  'standing': 'Red on the main branch right now', 'came-back': 'Came back after it was guarded',
  'common': 'Hits one change after another', 'shared': 'The same failure in more than one repository',
  'flaky': 'Passed only on a retry', 'machine': 'The machine stopped, not the code' };

const minute = (at: string): string => at.replace(/:\d\d(?:\.\d+)?Z$/, 'Z');
function formatLessons(found: readonly Lesson[], ledger: Ledger, top = 10): string {
  const repos = new Set(ledger.runs.map(row => row.repo)).size;
  const lines = [`CI lessons from ${String(ledger.runs.length)} runs in ${String(repos)} repositories. Private: it names repositories and tests.`];
  for (const same of groups(found, one => one.why)) {
    const why = same[0]?.why ?? 'machine';
    lines.push('', `${TITLES[why]} (${String(same.length)})`);
    for (const one of same.slice(0, top)) {
      const where = `${one.repos.join(', ')}${one.workflow ? ` · ${one.workflow}` : ''}`;
      const runs = `${String(one.runs)} runs${one.changes ? ` of ${String(one.changes)} changes` : ''}`;
      const from = one.firstBad ? `, first at ${one.firstBad.slice(0, 10)}` : '';
      const good = one.lastGood ? ` (${one.lastGood.slice(0, 10)} did not fail this way)` : '', guard = one.guard ? `, guarded by ${one.guard}` : '';
      lines.push(`- ${where}: ${String(one.keys.length)} failing, ${runs}, since ${minute(one.since)}, last ${minute(one.last)}${from}${good}${guard}`);
      for (const [at, name] of one.names.slice(0, 3).entries()) lines.push(`    ${one.keys[at] ?? ''} ${name}`);
      if (one.names.length > 3) lines.push(`    and ${String(one.names.length - 3)} more`);
    }
    if (same.length > top) lines.push(`- and ${String(same.length - top)} more`);
  }
  if (!found.length) lines.push('', 'Nothing repeats.');
  return `${lines.join('\n')}\n`;
}

const isLedger = (value: unknown): value is Ledger => isRecord(value) && value['schema'] === LESSONS_SCHEMA
  && Array.isArray(value['runs']) && value['runs'].every(row => isRecord(row) && typeof row['at'] === 'string' && Array.isArray(row['failed']))
  && isRecord(value['notes']) && isRecord(value['guards']);
function readLedger(file: string): Ledger {
  if (!existsSync(file)) return EMPTY;
  const read = parseStrictJson(readFileSync(file, 'utf8'), { maxBytes: MAX_LEDGER });
  // A ledger that cannot be read must not be replaced by an empty one: it holds what was guarded.
  if (!read.ok || !isLedger(read.value)) throw new Error(`${file} is not a ${LESSONS_SCHEMA} ledger`);
  return read.value;
}
const writeLedger = (file: string, ledger: Ledger): void => { writeFileWhole(file, `${JSON.stringify(ledger)}\n`, { mode: 0o600 }); };

const USAGE = `usage: siso ci lessons --ledger FILE [--repos OWNER/A,OWNER/B] [--no-logs OWNER/C] [--days 2] [--max-runs 150] [--json]
                       [--fail-on standing,came-back]
       siso ci lessons --ledger FILE --guard KEY --by "the rule or test that stops it"
Without --repos it only reads the ledger. --no-logs reads job and step names of those repositories, never their logs.
A red run costs about four calls of the hourly limit that everybody on one login shares: --max-runs reads the newest, the next call goes on.
Exit 1 when --fail-on finds one, 2 on a wrong call or a repository that could not be read. Keep the ledger out of public repositories.
`;
export async function lessonsMain(args: readonly string[], cwd: string, out: (s: string) => void, read: Read = readGitHub, now = new Date()): Promise<number> {
  const { values: v } = parseArgs({ args: [...args], options: {
    'ledger': { type: 'string' }, 'repos': { type: 'string', default: '' }, 'no-logs': { type: 'string', default: '' },
    'days': { type: 'string', default: '2' }, 'guard': { type: 'string' }, 'by': { type: 'string' }, 'fail-on': { type: 'string', default: '' },
    'max-runs': { type: 'string', default: '150' }, 'json': { type: 'boolean' }, 'help': { type: 'boolean', short: 'h' } } });
  if (v.help) { out(USAGE); return 0; }
  const split = (value: string): string[] => value.split(',').map(one => one.trim()).filter(Boolean);
  const noLogs = split(v['no-logs']), repos = [...new Set([...split(v.repos), ...noLogs])], failOn = split(v['fail-on']), days = Number(v.days);
  let most = Number(v['max-runs']);
  if (!v.ledger || !(days > 0 && days <= KEEP_DAYS) || !(Number.isInteger(most) && most >= 0) || (v.guard !== undefined) !== (v.by !== undefined)
    || repos.some(one => !/^[\w.-]+\/[\w.-]+$/.test(one)) || failOn.some(one => !(one in TITLES))) { out(USAGE); return 2; }
  const file = resolve(cwd, v.ledger);
  let ledger = readLedger(file);
  if (v.guard !== undefined && v.by !== undefined) {
    if (!ledger.notes[v.guard]) { out(`${v.guard} is not in the ledger\n`); return 2; }
    ledger = { ...ledger, guards: { ...ledger.guards, [v.guard]: { by: v.by, at: now.toISOString() } } };
  }
  if (v.guard !== undefined) writeLedger(file, ledger);
  // Saved after each repository, so a stop loses one at most. One that cannot be read never hides the others.
  const unread: string[] = [], ask = untilRefused(read);
  for (const repo of repos) {
    try {
      const got = await collect(ledger, { repo, logs: !noLogs.includes(repo), days, now, read: ask, most });
      most -= got.told;
      ledger = got.ledger;
      writeLedger(file, ledger);
      unread.push(...got.unread);
    } catch (error) { unread.push(`could not read ${repo}: ${cause(error)}`); }
  }
  const found = lessons(ledger);
  out(v.json ? `${JSON.stringify({ schema: LESSONS_SCHEMA, runs: ledger.runs.length, unread, lessons: found }, null, 2)}\n`
    : formatLessons(found, ledger) + unread.map(one => `${one}\n`).join(''));
  if (unread.length) return 2;
  return found.some(one => failOn.includes(one.why)) ? 1 : 0;
}
