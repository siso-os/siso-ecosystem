// The one check of a contract that `run` shares out by test file: Node tests through siso-test, or any runner that takes
// files as arguments, such as pytest, over several processes and machines. The check stays a plain command, so it also runs without the kit.
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { isRecord, mapBounded, parseStrictJson, unknownKeys } from '../contract/contract.api.ts';
import { globMatch } from './glob.ts';
import { laneGlob } from './lane-gate.ts';
import { shardOfItems, type Shard } from './shard-cli.ts';

export interface TestLane {
  /** The name of the check it stands for. */ readonly check: string;
  readonly with: 'siso-test' | 'file-shards';
  readonly cmd: readonly string[];
  readonly globs: readonly string[];
  /** Processes at once on one machine. */ readonly processes: number;
}
export interface LaneResult { readonly ok: boolean; readonly files: number; readonly processes: number; readonly ms: number; readonly log: string }

interface Step { readonly name: string; readonly cmd: readonly string[] }
const plainNode = (cmd: readonly string[]): boolean => cmd[0] === 'node' && cmd[1] === '--test' && !cmd.slice(2).some(arg => arg.startsWith('-'));

/** `runner.tests` of a contract: `{ "check": "test", "with": "siso-test" }`, or `"file-shards"` with `globs` and `processes`. */
export function readTestLane(value: unknown, steps: readonly Step[], testGlobs: readonly string[]): TestLane | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || unknownKeys(value, ['check', 'with', 'globs', 'processes']).length) throw new Error('invalid runner.tests');
  const { check, globs, processes = 4 } = value, step = steps.find(({ name }) => name === check);
  if (!step) throw new Error('runner.tests.check needs the name of a check');
  const { name, cmd } = step;
  if (value['with'] === 'siso-test') {
    if (globs !== undefined || value['processes'] !== undefined) throw new Error('siso-test reads testGlobs and picks its own processes');
    const named = cmd.slice(2);
    if (!plainNode(cmd) || !testGlobs.length) throw new Error('siso-test replaces a plain "node --test" check and needs testGlobs');
    const same = JSON.stringify(named.toSorted()) === JSON.stringify(testGlobs.toSorted());
    if (named.length && !same) throw new Error('testGlobs must equal the globs of the check');
    return { check: name, with: 'siso-test', cmd, globs: testGlobs, processes: 1 };
  }
  if (value['with'] !== 'file-shards') throw new Error('runner.tests.with must be siso-test or file-shards');
  if (!Array.isArray(globs) || !globs.length) throw new Error('file-shards needs globs');
  if (typeof processes !== 'number' || !Number.isSafeInteger(processes) || processes < 1 || processes > 64) {
    throw new Error('runner.tests.processes takes 1 to 64');
  }
  return { check: name, with: 'file-shards', cmd, globs: globs.map((glob: unknown) => laneGlob(glob, 'runner.tests.globs')), processes };
}

/** Tracked and new files, without the ones Git ignores. */
function repoFiles(repo: string): string[] {
  const run = spawnSync('git', ['--no-optional-locks', '-C', repo, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 << 20 });
  if (run.status !== 0) throw new Error('the test lane needs a Git checkout to list its files');
  const files = [...new Set(run.stdout.split('\0'))].filter(file => file !== '' && !file.split('/').includes('node_modules'));
  return files.filter(file => existsSync(join(repo, file))).toSorted();
}

const NODE_FINDS = /(?:^|\/)(?:test|test-[^/]*|[^/]*[.\-_]test)\.[cm]?[jt]s$|(?:^|\/)test\/.*\.[cm]?[jt]s$/;
/** The files of this machine. It refuses to leave a test out: none found, too many machines, or one that only `node --test` finds. */
export function laneFiles(lane: TestLane, all: readonly string[], shard?: Shard): string[] {
  const files = all.filter(file => lane.globs.some(glob => globMatch(glob, file)));
  const lost = lane.with === 'siso-test' && lane.cmd.length === 2
    ? all.find(file => NODE_FINDS.test(file) && !/(?:^|\/)\./.test(file) && !file.endsWith('.d.ts') && !files.includes(file)) : undefined;
  if (lost !== undefined) throw new Error(`node --test also runs ${lost}, which testGlobs leaves out: add it, or name the globs in the check`);
  if (!files.length) throw new Error('no test file matches ' + lane.globs.join(' '));
  const mine = shard ? shardOfItems(files, shard) : files;
  if (!mine.length) throw new Error('--shard has more machines than test files');
  return mine;
}

export interface LaneRun {
  readonly repo: string; readonly env: NodeJS.ProcessEnv; readonly shard?: Shard | undefined;
  /** The siso-test program, when the whole kit is there. */ readonly sisoTest?: string;
  /** Serve verdicts of unchanged files. */ readonly cached?: boolean;
}

interface Ended { readonly code: number | null; readonly stdout: string; readonly stderr: string }
function start(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Ended> {
  return new Promise(done => {
    const child = execFile(command, [...args], { cwd, env, timeout: 900_000, maxBuffer: 256 << 20 }, (error, stdout, stderr) => {
      done({ code: error ? child.exitCode : 0, stdout, stderr: error && child.exitCode === null ? `${stderr}\n${error.message}\n` : stderr });
    });
  });
}

/** siso-test's report as lines that the failure digest reads. */
function sisoTestLog({ code, stdout, stderr }: Ended): { ok: boolean; log: string } {
  const parsed = parseStrictJson(stdout), report = parsed.ok && isRecord(parsed.value) ? parsed.value : {}, { files, ok, counts } = report;
  if (!Array.isArray(files) || !files.length) return { ok: false, log: `FAIL siso-test: ended without a report\n${stderr}\n${stdout}` };
  const red = files.filter(isRecord).filter(file => file['status'] === 'fail').flatMap(file => {
    const errors = Array.isArray(file['errors']) ? file['errors'].map(String) : [];
    return (errors.length ? errors : ['failed']).map(text => {
      const [name = '', ...rest] = text.split(': ');
      return `not ok 1 - ${String(file['file'])} > ${name}\n  error: ${JSON.stringify(rest.join(': ') || name)}`;
    });
  });
  const green = code === 0 && ok === true && !red.length;
  return { ok: green, log: [...red, `siso-test: ${JSON.stringify(counts)}`, green ? '' : stderr].join('\n') };
}

export async function runTestLane(lane: TestLane, { repo, env, shard, sisoTest, cached }: LaneRun): Promise<LaneResult> {
  const startedAt = performance.now(), files = laneFiles(lane, repoFiles(repo), shard);
  const ended = (ok: boolean, processes: number, log: string): LaneResult =>
    ({ ok, files: files.length, processes, ms: Math.round(performance.now() - startedAt), log });
  if (lane.with === 'siso-test' && sisoTest !== undefined) {
    // Without the tracer a file that reads the disk is keyed on the whole tree, and warm workers can run it.
    const flags = ['--repo', repo, '--json', '--trace=off', `--mode=${cached ? 'cached' : 'cold'}`];
    const run = await start(process.execPath, [sisoTest, ...flags, '--', ...files], repo, env);
    const { ok, log } = sisoTestLog(run);
    return ended(ok, 1, log);
  }
  const [command = '', ...args] = lane.cmd;
  if (lane.with === 'siso-test') {
    const { code, stdout, stderr } = await start(command, ['--test', ...files], repo, env);
    return ended(code === 0, 1, stdout + stderr);
  }
  const room = Number(env['SISO_TEST_MAX_CONCURRENCY']) || availableParallelism(), count = Math.min(lane.processes, room, files.length);
  const parts = Array.from({ length: count }, (_, i) => shardOfItems(files, { index: i + 1, count })).filter(part => part.length);
  const runs = await mapBounded(parts, count, async (part, i) => {
    // Two processes of one runner may not meet in a temporary or state folder.
    const own: NodeJS.ProcessEnv = { ...env };
    for (const key of ['TMPDIR', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) {
      const dir = env[key];
      if (!dir) continue;
      own[key] = join(dir, `shard-${String(i + 1)}`);
      mkdirSync(own[key], { recursive: true, mode: 0o700 });
    }
    return start(command, [...args, ...part], repo, own);
  });
  // A failed process first: its lines are what the digest is for.
  const ordered = runs.toSorted((a, b) => Number(a.code === 0) - Number(b.code === 0));
  return ended(runs.every(({ code }) => code === 0), parts.length, ordered.map(({ stdout, stderr }) => stdout + stderr).join('\n'));
}
