// The queue's question to GitHub: did a run build exactly the pinned program, green in every job? GitHub is played by a list of runs here.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp } from '../test-support/support.ts';
import { isRecord, parseJson } from '../packages/contract/contract.api.ts';
import type { Ask } from '../packages/host/index.ts';
import { pinProblems } from './siso-pin-proof.ts';

const CLI = new URL('siso-pin-proof.ts', import.meta.url).pathname;
const PIN = 'packages/tool/pin.json', FLOW = '.github/workflows/tool.yml';
const START = 'gh workflow run tool.yml --ref <your branch>';
const sum = (c: string): string => c.repeat(64), sha = (c: string): string => c.repeat(40);
const pinText = (o: { source?: string; mac?: string; more?: Record<string, string> } = {}): string => JSON.stringify({
  release: 'r', source: o.source ?? sum('1'), binaries: { 'darwin-arm64': o.mac ?? sum('a'), 'linux-x64': sum('b') }, ...o.more,
});
const flowText = (folder: string): string => `on:\n  pull_request:\n    paths: ['${folder}/**']\n`;

function repoOf(t: TestContext): { dir: string; git: (...a: string[]) => string; put: (files: Record<string, string>) => void } {
  const dir = makeTmp(t, 'pin-proof');
  const who = ['-c', 'user.name=t', '-c', 'user.email=t@localhost'];
  const git = (...a: string[]): string => execFileSync('git', [...who, ...a], { cwd: dir, encoding: 'utf8' }).trim();
  const put = (files: Record<string, string>): void => {
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'x');
  };
  git('init', '-q');
  put({ [PIN]: pinText({ source: sum('0') }), [FLOW]: flowText('packages/tool'), 'packages/other/pin.json': '{"release":"no program"}' });
  return { dir, git, put };
}
interface Job { name: string; conclusion: string | null; status?: string; log: string }
interface Played { id: number; sha: string; state?: string; pin?: string; flow?: string; jobs?: Job[] }
const line = (machine: string, s: string): string => `2026-12-25T00:00:00.0000000Z the pinned ${machine} program is a build of this source (${s})\n`;
const green = (): Job[] => [
  { name: 'mac', conclusion: 'success', log: line('darwin-arm64', sum('a')) }, { name: 'linux', conclusion: 'success', log: line('linux-x64', sum('b')) },
  { name: 'race', conclusion: 'success', log: 'nothing of a pin' }];
/** GitHub with these runs; `mute` is a word in the path it gives no answer to. */
function hub(flowId: string, runs: readonly Played[], mute = 'nothing'): { ask: Ask; asked: string[] } {
  const asked: string[] = [];
  const ask: Ask = async (path, query) => {
    asked.push(path);
    if (path.includes(mute)) return null;
    if (query !== undefined) {
      const blobs = [...query.matchAll(/(\w+): object\(expression: "(\w+):([^"]+)"\)/g)].map(([, name = '', at, file]) => {
        const r = runs.find((x) => x.sha === at);
        return [name, file === PIN ? { text: r?.pin ?? pinText() } : { oid: r?.flow ?? flowId }];
      });
      return JSON.stringify({ data: { repository: Object.fromEntries(blobs) } });
    }
    const job = /jobs\/(\d+)-(\d+)\/logs$/.exec(path), of = /runs\/(\d+)\/jobs/.exec(path);
    if (job) return runs.find((r) => String(r.id) === job[1])?.jobs?.[Number(job[2])]?.log ?? null;
    if (of) {
      const jobs = runs.find((r) => String(r.id) === of[1])?.jobs ?? [];
      return JSON.stringify({ jobs: jobs.map((j, i) => ({ ...j, id: `${of[1] ?? ''}-${String(i)}` })) });
    }
    const wanted = runs.filter((r) => !path.includes('status=success') || (r.state ?? 'success') === 'success');
    return JSON.stringify({ workflow_runs: wanted.map((r) => ({ id: r.id, head_sha: r.sha, status: r.state === 'queued' ? 'queued' : 'completed',
      conclusion: r.state === 'queued' ? null : r.state ?? 'success' })) });
  };
  return { ask, asked };
}
const run = (o: Partial<Played> = {}): Played => ({ id: 7, sha: sha('c'), jobs: green(), ...o });

test('a changed pin lands on a green run that built it, of this commit or an earlier one; without a change nobody is asked', async (t) => {
  const r = repoOf(t);
  r.put({ 'notes.md': 'x', [PIN]: pinText({ source: sum('0'), more: { release: 'another', twins: 'moved' } }) });
  const none = hub('', []);
  assert.deepEqual([await pinProblems(r.dir, 'HEAD^', none.ask), none.asked], [[], []], 'the same programs from the same source');
  r.put({ [PIN]: pinText() });
  const id = r.git('rev-parse', `HEAD:${FLOW}`), red = run({ id: 9, sha: sha('d'), state: 'failure', jobs: [{ name: 'mac', conclusion: 'failure', log: '' }] });
  assert.deepEqual(await pinProblems(r.dir, 'HEAD^', hub(id, [red, run()]).ask), []);
});

test('PLANTED: every pin that nobody proved is red, and says what to start', async (t) => {
  const r = repoOf(t);
  r.put({ [PIN]: pinText() });
  const id = r.git('rev-parse', `HEAD:${FLOW}`), ahead = green().map((j) => ({ ...j, log: 'the source is ahead of the pin' }));
  const cancelled = green().map((j) => (j.name === 'mac' ? { ...j, conclusion: 'cancelled' } : j));
  const waiting = green().map((j) => (j.name === 'mac' ? { ...j, conclusion: null, status: 'queued' } : j));
  const other = green().map((j) => (j.name === 'mac' ? { ...j, log: line('darwin-arm64', sum('e')) } : j));
  for (const [what, runs, said, mute] of [
    ['one sum changed since the green run', [run({ pin: pinText({ mac: sum('e') }) })], /no run of tool\.yml had this source/],
    ['a green run of another source', [run({ pin: pinText({ source: sum('2') }) })], /no run of tool\.yml/],
    ['a green run by another workflow file', [run({ flow: sha('9') })], /no run of tool\.yml/],
    ['a run of a commit with a pin nobody can read', [run({ pin: '{' })], /no run of tool\.yml/],
    ['no run at all', [], /no run of tool\.yml/],
    ['a cancelled job', [run({ state: 'cancelled', jobs: cancelled })], /run 7 is cancelled: "mac" is cancelled \(gh run rerun 7 --failed\)/],
    ['a cancelled job in a run that calls itself green', [run({ jobs: cancelled })], /run 7 is success: "mac" is cancelled/],
    ['a run without jobs', [run({ jobs: [] })], /run 7 is success/],
    ['a run that still waits for a machine', [run({ state: 'queued', jobs: waiting })], /run 7 is queued: "mac" is queued\. Or start/],
    ['green, for its source was ahead of the pin', [run({ jobs: ahead })], /run 7 is green and never compared the pinned darwin-arm64, linux-x64/],
    ['green, and one machine built another program', [run({ jobs: other })], /never compared the pinned darwin-arm64\. /],
    ['no answer about the runs', [run()], /no answer/, 'status=success'], ['no answer about their commits', [run()], /no answer/, 'graphql'],
    ['no answer about the jobs', [run()], /no answer/, '/jobs?'], ['no answer about a log', [run()], /no answer/, '/logs'],
  ] as const) {
    const problems = await pinProblems(r.dir, 'HEAD^', hub(id, runs, mute).ask);
    assert.equal(problems.length, 1, what);
    assert.match(problems[0] ?? '', said, what);
    assert.ok(mute !== undefined || problems[0]?.includes(START), what);
  }
});

test('PLANTED: a new pinned program without a workflow is red, changed or not, and so is one with two or one that is no pin', async (t) => {
  const r = repoOf(t), third = 'packages/deep/third/pin.json', ask = hub('', []).ask;
  r.put({ [third]: pinText() });
  r.put({ 'notes.md': 'x' });
  assert.deepEqual(await pinProblems(r.dir, 'HEAD^', ask), [
    `${third}: no workflow builds it: one in .github/workflows has to have 'packages/deep/third/**' in its paths`]);
  r.put({ '.github/workflows/third.yml': flowText('packages/deep/third') });
  assert.deepEqual(await pinProblems(r.dir, 'HEAD^', ask), []);
  assert.match((await pinProblems(r.dir, 'HEAD~3', ask)).join('\n'), /^packages\/deep\/third\/pin\.json: no run of third\.yml/);
  r.put({ '.github/workflows/also.yml': flowText('packages/deep/third') });
  assert.match((await pinProblems(r.dir, 'HEAD^', ask)).join('\n'), /also\.yml and third\.yml both build it/);
  for (const text of ['{', '{"binaries":{}}', '{"source":"s","binaries":{}}', pinText({ mac: 'short' })]) {
    r.put({ [PIN]: text });
    assert.match((await pinProblems(r.dir, 'HEAD^', ask)).join('\n'), /packages\/tool\/pin\.json: not a pin/, text);
  }
});

test('the command asks GitHub with its token, a second time where the first answer broke, and its exit code is the verdict', async (t) => {
  const r = repoOf(t);
  r.put({ [PIN]: pinText() });
  const { ask } = hub(r.git('rev-parse', `HEAD:${FLOW}`), [run({ id: 6, sha: sha('d'), state: 'failure', jobs: [] }), run()]), first = new Set<string>();
  let down = false;
  const server = createServer((q, res) => {
    const chunks: Buffer[] = [];
    q.on('data', (c: Buffer) => { chunks.push(c); });
    q.on('end', () => {
      const path = q.url ?? '', graph = path === '/graphql', again = first.has(path);
      first.add(path);
      const body = graph ? parseJson(Buffer.concat(chunks).toString()) : null, of = isRecord(body) && isRecord(body['variables']) ? body['variables'] : {};
      const asked = isRecord(body) && of['owner'] === 'me' && of['name'] === 'tool' ? String(body['query']) : undefined;
      const known = q.headers.authorization === 'Bearer word' && (!graph || asked !== undefined);
      if (down || !again || !known) { res.writeHead(502).end('{"jobs":[]}'); return; }
      void ask(graph ? 'graphql' : path.replace('/repos/me/tool/', ''), asked).then((text) => res.end(text));
    });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.close(); });
  const at = server.address();
  const cli = (url: string, ...args: string[]): Promise<{ code: unknown; out: string; err: string }> => new Promise((done) => {
    const env = { ...process.env, GITHUB_API_URL: url, GITHUB_REPOSITORY: 'me/tool', GH_TOKEN: 'word' };
    execFile(process.execPath, [CLI, ...args], { cwd: r.dir, env }, (e, out, err) => { done({ code: e === null ? 0 : e.code, out, err }); });
  });
  const url = `http://127.0.0.1:${String(typeof at === 'object' ? at?.port : 0)}`, good = await cli(url, '--base', 'HEAD^');
  assert.deepEqual([good.code, good.out], [0, `${PIN}: built from its source and green in every job, run 7\n`
    + 'pinned programs: every one in packages/**/pin.json that changed is proved\n'], good.err);
  assert.match(good.err, /GitHub answers 502 to graphql\n/);
  down = true;
  const red = await cli(url, '--base', 'HEAD^'), gone = await cli('http://127.0.0.1:1', '--base', 'HEAD^');
  for (const no of [red, gone]) assert.deepEqual([no.code, no.out], [1, `::error::${PIN}: GitHub gives no answer about its runs: queue the change again\n`]);
  assert.match(gone.err, /GitHub does not answer actions\/workflows\/tool\.yml\/runs/);
  const none = await cli(url);
  assert.deepEqual([none.code, none.err], [2, 'usage: siso-pin-proof.ts --base <commit>\n']);
});

test('the queue asks, on what `plan` says lands with the run, and both programs of today have their workflow', async () => {
  const flow = readFileSync(new URL('../.github/workflows/verify.yml', import.meta.url), 'utf8');
  const plan = flow.slice(flow.indexOf('\n  plan:'), flow.indexOf('\n  tests:'));
  assert.match(plan, /- if: github\.event_name == 'merge_group'\n\s+run: node bin\/siso-pin-proof\.ts --base "\$BASE"\n/);
  assert.match(plan, /BASE: \$\{\{ steps\.decide\.outputs\.base \}\}/);
  const repo = new URL('../', import.meta.url).pathname, asked = hub('', []);
  assert.deepEqual([await pinProblems(repo, 'HEAD', asked.ask), asked.asked], [[], []]);
});
