// One run of test files (one file in a process of its own, or a shard in one process), optionally traced via ftrace or node:fs hook.
// Pins TZ=UTC, strips NODE_TEST_CONTEXT, kills the process group at cap; skip/todo/empty/crash are red.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { parseJson } from '../contract/contract.api.ts';
import { parseEvents } from './parse.ts';
import { stripOnceFlag } from './strip-cache.ts';
import type { TestEvent } from './parse.ts';
import type { Isolation } from './classify.ts';
/** Does a file started without --test keep to --test-timeout? Node 22 does not: a test that never ends would hold the run to its last limit. */
export const ONE_NODE = Number(process.versions.node.split('.')[0]) >= 24;
export interface Counts { pass: number; fail: number; skip: number; todo: number }
export interface FileResult { readonly file: string; readonly ok: boolean; readonly counts: Counts; readonly ms: number; readonly errors: readonly string[] }
export interface Invocation { readonly files: readonly string[]; readonly isolation: Isolation }
export interface InvokeOptions {
  readonly root: string; readonly reporter: string; readonly timeoutMs: number; readonly tracer: string | null;
  readonly envTrace?: boolean; readonly scratch: string; readonly jsTraceHook?: string | null; readonly extraEnv?: Readonly<Record<string, string>>;
  /** Files that must run as `node --test FILE`, word for word: a verifier names that command, and its run counts for it. */
  readonly named?: ReadonlySet<string>;
}
export interface Invoked {
  readonly results: readonly FileResult[]; readonly startedAt: number; readonly wallMs: number;
  readonly trace: string | null; readonly tail: string; readonly envKeys?: readonly string[];
  /** The file was started itself, as `node FILE`. */
  readonly oneNode: boolean;
}
/** `open`: the files whose root test never ended. A test that ends the process with exit 0 takes the tests after it along, unseen. */
export interface Exit { readonly code: number | null; readonly signal: string | null; readonly timedOut: boolean; readonly open?: readonly string[] }
/** Every test process and its node children compile Node's TypeScript stripper (SWC as wasm) with Liftoff only: a short
 *  process never repays TurboFan's tier-up (siso-gates --help 262 -> 135 ms; suite -11% CPU). NODE_OPTIONS refuses the flag.
 *  Node 22 only: Node 24's compile cache (COMPILE_CACHE) keeps the stripped output itself, which the flag only slows
 *  (siso-check --help 0.61 -> 0.11 CPU-s; the cold suite on 24 cores 52 -> 34 s, 798 -> 647 CPU-s). */
const LIFTOFF = '--import=data:text/javascript,import%20v8%20from%22node:v8%22;v8.setFlagsFromString(%22--liftoff-only%22)';
/** What a test process on this Node major starts with. A file is also stripped once per machine, not in every process
 *  (strip-cache.ts): 35 test files, 43 -> 35 CPU-s. */
export const startFlags = (major: number): string => (major < 24 ? `${LIFTOFF} ${stripOnceFlag(join(import.meta.dirname, 'strip-cache.ts'))}` : '');
export const FAST_START = startFlags(Number(process.versions.node.split('.')[0]));
/** Has every node process of this environment start with `flags`, once, after the caller's own options. */
export function startFast(env: NodeJS.ProcessEnv, flags: string = FAST_START): void {
  const opts = env['NODE_OPTIONS'] ?? '';
  if (flags && !opts.includes(flags)) env['NODE_OPTIONS'] = `${opts} ${flags}`.trim();
}
/** Where every test process caches V8 code and, on Node 24, the TypeScript it stripped: Node keys each entry by its
 *  version and the file's own hash, so worktrees and releases share it safely. A caller's own NODE_COMPILE_CACHE wins. */
export const COMPILE_CACHE = join(tmpdir(), 'siso-node-compile-cache');
/** Config every git a test runs reads (GIT_CONFIG_COUNT): no detached maintenance outlives the command. git 2.56's commit
 *  starts one that wrote .git/objects/maintenance.lock under a test's own walk (CI's disk-invariants ENOENT red). */
const GIT_TEST_CONFIG: readonly (readonly [string, string])[] = [['maintenance.auto', 'false'], ['gc.auto', '0']];
export function testEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, TZ: 'UTC' };
  delete env['SISO_R2_ACCESS_KEY_ID'];
  delete env['SISO_R2_SECRET_ACCESS_KEY'];
  delete env['SISO_CI_SIGNING_KEY_FILE'];
  return env;
}
/** The environment every test process gets: the caller's, TZ=UTC, FAST_START, COMPILE_CACHE, GIT_TEST_CONFIG, no NODE_TEST_CONTEXT. */
export function childEnv(base: NodeJS.ProcessEnv, flags: string = FAST_START): NodeJS.ProcessEnv {
  const env = testEnv(base);
  delete env['NODE_TEST_CONTEXT'];
  startFast(env, flags);
  env['NODE_COMPILE_CACHE'] ??= COMPILE_CACHE;
  let n = Number(env['GIT_CONFIG_COUNT'] ?? '0') || 0;
  const have = new Set(Array.from({ length: n }, (_, i) => env[`GIT_CONFIG_KEY_${i}`]));
  for (const [key, value] of GIT_TEST_CONFIG) {
    if (have.has(key)) continue;
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n += 1;
  }
  if (n > 0) env['GIT_CONFIG_COUNT'] = String(n);
  return env;
}
let flag: string | null = null;
/** Node 22 spells it --experimental-test-isolation; later majors accept --test-isolation. */
export function isolationFlag(): string {
  if (flag === null) {
    const major = Number(process.versions.node.split('.')[0]);
    const modern = major > 22 && spawnSync(process.execPath, ['--test-isolation=none', '-e', '0']).status === 0;
    flag = modern ? '--test-isolation' : '--experimental-test-isolation';
  }
  return flag;
}
/** The message on one line: an assertion's own message is only its first line, and node puts the actual/expected diff
 * after it, so the first line alone left a CI-only red unreadable (`oxlint.v22.json` with no rule named). */
const firstLine = (s: string): string => {
  const [head = '', ...rest] = s.trim().split('\n');
  const tail = rest.join(' ').replace(/\s+/g, ' ').trim();
  return (tail === '' ? head : `${head} | ${tail}`).slice(0, 600);
};
/** The files whose root test did not end. In a process of its own a file is summed up by its name; one that shares a process, with the rest. */
function openFiles(inv: Invocation, oneProcess: boolean, root: string, events: readonly TestEvent[]): string[] {
  const ended = new Set(events.filter((e) => e.t === 'end').map((e) => (e.file === '' ? '' : relative(root, e.file).split(sep).join('/'))));
  return inv.files.filter((f) => (oneProcess ? ended.size === 0 : !ended.has(f))); // one process has one root test, and so one summary
}
/** Per-file verdicts from the reporter's events. Node names a file's stand-in test after the path it was given. */
export function attribute(inv: Invocation, root: string, events: readonly TestEvent[], exit: Exit, wallMs: number): FileResult[] {
  const slots = new Map(inv.files.map((f) => [f, { counts: { pass: 0, fail: 0, skip: 0, todo: 0 }, errors: [] as string[], ms: 0, empty: false, failed: false }]));
  const orphan: string[] = [];
  const [only = ''] = inv.files, alone = inv.files.length === 1 ? slots.get(only) : undefined;
  for (const e of events) {
    if (e.t === 'out' || e.t === 'end') continue;
    const rel = e.file ? relative(root, e.file) : '';
    const file = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : e.name;
    // Node files a test under the file that defines it. Run alone, a file answers for all that ran, also what an imported file defines.
    const slot = slots.get(file) ?? alone;
    if (!slot) {
      if (e.t === 'fail') orphan.push(`${e.name}: ${firstLine(e.msg)}`);
      else if (e.skip || e.todo) orphan.push(`${e.name}: ${e.skip ? 'skipped' : 'todo'}, not a clean green`);
      continue;
    }
    if (e.nesting === 0) slot.ms += e.ms;
    const standIn = e.nesting === 0 && (e.name === file || e.name === e.file);
    if (e.t === 'fail') {
      slot.failed = true;
      if (!e.suite && !standIn) slot.counts.fail++;
      slot.errors.push(`${standIn ? 'file failed to load or exited' : e.name}: ${firstLine(e.msg) || 'failed'}`);
    } else if (standIn) slot.empty = true;
    else if (e.suite && !e.skip && !e.todo) continue; // a skipped suite runs none of its tests, and node's own summary counts no skip
    else if (e.skip) slot.counts.skip++;
    else if (e.todo) slot.counts.todo++;
    else slot.counts.pass++;
  }
  const blame = exit.timedOut ? `killed at the hard cap (${wallMs} ms)` : orphan.length ? `unattributed failure: ${orphan.join('; ')}`
    : exit.code !== 0 && ![...slots.values()].some((s) => s.failed) ? `node exited ${String(exit.code ?? exit.signal)} with no failing test event (a crash, a hang or a reporter error)` : '';
  return inv.files.map((file) => {
    const s = slots.get(file);
    if (!s) return { file, ok: false, counts: { pass: 0, fail: 0, skip: 0, todo: 0 }, ms: 0, errors: ['no slot'] };
    const errors = [...s.errors];
    if (blame) errors.push(blame);
    const early = errors.length === 0 && exit.open?.includes(file);
    if (early) errors.push('the process ended before its tests were done, or the file has none: exit 0 is no green');
    const ran = s.counts.pass + s.counts.fail + s.counts.skip + s.counts.todo;
    if (!s.failed && ran === 0) errors.push(s.empty ? 'no test registered: a vacuous green is red' : 'no result reported for this file');
    if (s.counts.skip || s.counts.todo) errors.push(`${s.counts.skip} skipped, ${s.counts.todo} todo: not a clean green`);
    return { file, ok: errors.length === 0, counts: s.counts, ms: Math.round(inv.files.length === 1 ? wallMs : s.ms), errors };
  });
}
/** These start the tracer themselves, and only one tracer can follow a program: running them traced first would be a wasted run. */
const NO_TRACE_TESTS: ReadonlySet<string> = new Set(['test/siso-test.test.ts', 'packages/deploy/traced-cache.test.ts']);
export function invoke(inv: Invocation, o: InvokeOptions): Promise<Invoked> {
  const dir = mkdtempSync(join(o.scratch, 'inv-'));
  const eventsFile = join(dir, 'events.ndjson');
  const traceFile = join(dir, 'trace.txt');
  const tracer = inv.files.some((f) => NO_TRACE_TESTS.has(f)) ? null : o.tracer;
  const useJs = !tracer && Boolean(o.jsTraceHook);
  const envFile = join(dir, 'env.ndjson');
  const capture = tracer && o.envTrace;
  const [only = ''] = inv.files;
  // A file that runs alone is started itself. With --test node starts a second node for it, only to read its events and pass them on.
  const oneNode = ONE_NODE && inv.isolation === 'process' && inv.files.length === 1 && o.named?.has(only) !== true;
  const nodeArgs = [
    ...(capture ? ['--import', join(import.meta.dirname, 'env-trace-hook.ts')] : []),
    ...(useJs && o.jsTraceHook ? ['--import', o.jsTraceHook] : []), ...(oneNode ? [] : ['--test']), `--test-timeout=${o.timeoutMs}`,
    `--test-reporter=${o.reporter}`, `--test-reporter-destination=${eventsFile}`,
    ...(inv.isolation === 'none' ? [`${isolationFlag()}=none`] : []), ...inv.files,
  ];
  const cmd = tracer ?? process.execPath;
  const args = tracer ? [traceFile, process.execPath, ...nodeArgs] : nodeArgs;
  const capMs = o.timeoutMs * Math.max(1, inv.files.length) + 60_000;
  const startedAt = Date.now();
  const t0 = performance.now();
  return new Promise((done) => {
    let tail = '';
    let timedOut = false;
    let settled = false;
    const env: NodeJS.ProcessEnv = { ...testEnv(process.env), ...o.extraEnv, ...(useJs ? { SISO_FS_TRACE_OUT: traceFile } : {}) };
    if (capture) env['SISO_ENV_TRACE_FILE'] = envFile;
    const child = spawn(cmd, args, { cwd: o.root, env: childEnv(env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const add = (b: Buffer): void => { tail = (tail + b.toString('utf8')).slice(-16_000); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const killGroup = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, capMs);
    const finish = (code: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const wallMs = Math.round(performance.now() - t0);
      const events = existsSync(eventsFile) ? parseEvents(readFileSync(eventsFile, 'utf8')) : [];
      const trace = (o.tracer || useJs) && existsSync(traceFile) ? readFileSync(traceFile, 'utf8') : null;
      const names = capture && existsSync(envFile) ? readEnvTrace(envFile) : undefined;
      rmSync(dir, { recursive: true, force: true });
      const open = openFiles(inv, oneNode || inv.isolation === 'none', o.root, events);
      const results = attribute(inv, o.root, events, { code, signal, timedOut, open }, wallMs);
      done({ results, startedAt, wallMs, trace, tail, oneNode, ...(names ? { envKeys: names } : {}) });
    };
    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code, signal) => {
      killGroup(); // reap anything the run left behind in its group
      finish(code, signal);
    });
  });
}

function readEnvTrace(file: string): string[] | undefined {
  try {
    // Enumeration also depends on future names. Never issue an exact proof from a finite list in that case.
    if (existsSync(file + '.enumerated')) return undefined;
    const keys = new Set<string>();
    for (const line of readFileSync(file, 'utf8').trim().split('\n')) {
      const row = parseJson(line);
      if (!Array.isArray(row)) return undefined;
      for (const key of row) {
        if (typeof key !== 'string') return undefined;
        keys.add(key);
      }
    }
    return [...keys].toSorted();
  } catch { return undefined; }
}
