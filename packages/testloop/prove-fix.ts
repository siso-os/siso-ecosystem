// prove-fix: a test proves a fix only when it fails on the base commit on a real assertion and passes on head.
// Adapted from pingdotgg/t3code scripts/prove-scenario.ts @ 2df0ccd6 (MIT, (c) 2026 T3 Tools Inc.; THIRD_PARTY_NOTICES.md):
// only an assertion failure on base counts; a crash, an import error, a missing test file or a timeout on base is
// "not proven", never "failed on base", because a dead run fails every test whether or not the bug is there.
// Each side runs in a throwaway detached worktree. --test runs head's copy of each test file on both sides, so a
// regression test added with the fix is tried against the old code. Assertion vs crash is truth's classifier (lib/kill.ts),
// the same one the mutation provers use. With --test, each test that failed on base must itself run and pass on head: one
// that is skipped, todo, renamed or gone there leaves the bug untested. A plain command is judged by its exit alone.
//   node packages/testloop/prove-fix.ts --base REF [--head REF] [--repo DIR] [--timeout-ms N] [--json] (--test FILE... | -- CMD ARG...)
//   exit 0 proven; 1 not proven (base passed, head failed on an assertion, or a test that failed on base did not pass on
//   head); 2 not proven (a side crashed, timed out, lacked the test or ran no test); 3 bad usage
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { failedOnAssertion, INFRA_FAILURE } from '../truth/index.ts';

export type Outcome = 'pass' | 'assertion' | 'crash' | 'timeout' | 'missing' | 'empty';
export interface Side {
  readonly ref: string; readonly sha: string; readonly outcome: Outcome; readonly detail: string;
  /** Test names from the TAP output (none for a plain command); `passed` leaves out the skipped and todo ones. */
  readonly failed: readonly string[]; readonly passed: readonly string[];
}
export interface Proof {
  readonly schema: 'siso.prove-fix/1'; readonly proven: boolean; readonly exit: 0 | 1 | 2; readonly why: string;
  readonly base: Side; readonly head: Side;
}
export interface RunSpec { readonly tests: readonly string[]; readonly cmd: readonly string[]; readonly timeoutMs: number }

const BROKEN: ReadonlySet<Outcome> = new Set(['crash', 'timeout', 'missing', 'empty']);
const BROKE: Readonly<Record<Outcome, string>> = {
  pass: 'passed', assertion: 'failed on an assertion', crash: 'crashed before any assertion', timeout: 'timed out',
  missing: 'has no such test', empty: 'ran no test',
};

/** One run's outcome from its exit, output and whether it was cut off. Pure. */
export function classifyRun(r: { readonly status: number | null; readonly timedOut: boolean; readonly out: string }, tap: boolean): Outcome {
  if (r.timedOut || /failureType: 'testTimeoutFailure'/.test(r.out)) return 'timeout';
  if (r.status === 0) {
    const passed = /^# pass (\d+)$/m.exec(r.out);
    return tap && (passed === null || Number(passed[1]) === 0) ? 'empty' : 'pass';
  }
  if (failedOnAssertion(r.out)) return 'assertion';
  // A plain script (no TAP): an AssertionError with no missing module or file behind it.
  return !tap && !INFRA_FAILURE.test(r.out) && /AssertionError|ERR_ASSERTION/.test(r.out) ? 'assertion' : 'crash';
}

/** The names of the tests that failed and of those that really passed, at every depth of a TAP report. Pure. */
export function tapNames(out: string): { readonly failed: readonly string[]; readonly passed: readonly string[] } {
  const failed: string[] = [], passed: string[] = [];
  for (const [, not, name = '', directive] of out.matchAll(/^ *(not )?ok \d+ - (.*?)( # (?:SKIP|TODO)\b.*)?$/gm)) {
    if (directive === undefined) (not === undefined ? passed : failed).push(name);
  }
  return { failed, passed };
}

/** The verdict from the two sides. Pure: an assertion on base, a pass on head, and by the same tests. */
export function verdict(base: Side, head: Side): Pick<Proof, 'proven' | 'exit' | 'why'> {
  if (base.outcome === 'assertion' && head.outcome === 'pass') {
    const lost = base.failed.filter((name) => !head.passed.includes(name));
    if (lost.length > 0) {
      const names = lost.map((n) => `"${n}"`).join(', ');
      return { proven: false, exit: 1, why: `not proven: ${names} failed on base but did not run and pass on head (skipped, todo, renamed or gone)` };
    }
    return { proven: true, exit: 0, why: 'fails on base on an assertion, passes on head' };
  }
  for (const [name, s] of [['base', base], ['head', head]] as const) {
    if (BROKEN.has(s.outcome)) return { proven: false, exit: 2, why: `not proven: ${name} ${BROKE[s.outcome]}; a dead run is never "failed on base"` };
  }
  if (base.outcome === 'pass') return { proven: false, exit: 1, why: 'not proven: the test passes on base, so it does not catch the bug' };
  return { proven: false, exit: 1, why: 'not proven: the test fails on head, so the fix does not make it pass' };
}

const READ_ONLY_GIT = new Set(['show', 'rev-parse']);
const git = (repo: string, ...args: string[]): { ok: boolean; out: string } => {
  const prefix = READ_ONLY_GIT.has(args[0] ?? '') ? ['--no-optional-locks'] : [];
  const r = spawnSync('git', [...prefix, '-C', repo, ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return { ok: r.status === 0, out: r.status === 0 ? r.stdout : r.stderr };
};
const tail = (s: string): string => s.trim().split('\n').slice(-12).join('\n').slice(-1200);

/** Run one command in its own process group and kill the whole group at the deadline: `node --test` runs each file in a
 *  child, and killing only the parent would leave a hung test spinning. */
type Ran = { status: number | null; timedOut: boolean; out: string };
function runCapped(cmd: string, args: readonly string[], cwd: string, timeoutMs: number): Promise<Ran> {
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: 'UTC' };
  delete env['NODE_TEST_CONTEXT'];
  return new Promise((done) => {
    let out = '', timedOut = false;
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const keep = (b: Buffer): void => { if (out.length < 4 * 1024 * 1024) out += b.toString('utf8'); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch (e) { out += `\nprove-fix could not stop the timed-out run: ${String(e)}`; }
    }, timeoutMs);
    child.on('error', (e) => { out += String(e); });
    child.on('close', (status) => { clearTimeout(timer); done({ status, timedOut, out }); });
  });
}

const NONE = { failed: [], passed: [] } as const;

async function runSide(repo: string, ref: string, sha: string, headSha: string, spec: RunSpec): Promise<Side> {
  const dir = mkdtempSync(join(tmpdir(), 'prove-fix-'));
  const tree = join(dir, 'tree');
  try {
    const add = git(repo, 'worktree', 'add', '--detach', '--quiet', tree, sha);
    if (!add.ok) return { ref, sha, outcome: 'crash', detail: `git worktree add failed: ${tail(add.out)}`, ...NONE };
    const deps = join(repo, 'node_modules');
    if (existsSync(deps) && !existsSync(join(tree, 'node_modules'))) symlinkSync(deps, join(tree, 'node_modules'), 'dir');
    for (const file of spec.tests) {
      const body = git(repo, 'show', `${headSha}:${file}`);
      if (!body.ok) return { ref, sha, outcome: 'missing', detail: `${file} is not in head (${headSha.slice(0, 12)})`, ...NONE };
      mkdirSync(dirname(join(tree, file)), { recursive: true });
      writeFileSync(join(tree, file), body.out);
    }
    const tap = spec.tests.length > 0;
    const [cmd = '', ...args] = tap ? [process.execPath, '--test', '--test-reporter=tap', ...spec.tests] : spec.cmd;
    const r = await runCapped(cmd, args, tree, spec.timeoutMs);
    return { ref, sha, outcome: classifyRun(r, tap), detail: tail(r.out), ...(tap ? tapNames(r.out) : NONE) };
  } finally {
    git(repo, 'worktree', 'remove', '--force', tree); // never `worktree prune`: it would drop other people's records too
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function proveFix(repo: string, baseRef: string, headRef: string, spec: RunSpec): Promise<Proof> {
  const sha = (ref: string): string => {
    const r = git(repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
    if (!r.ok) throw new Error(`unknown commit ${ref}`);
    return r.out.trim();
  };
  const baseSha = sha(baseRef), headSha = sha(headRef);
  if (baseSha === headSha) throw new Error(`base and head are the same commit (${baseSha.slice(0, 12)}): nothing to prove`);
  const base = await runSide(repo, baseRef, baseSha, headSha, spec);
  const head = await runSide(repo, headRef, headSha, headSha, spec);
  return { schema: 'siso.prove-fix/1', ...verdict(base, head), base, head };
}

const USAGE = 'usage: prove-fix --base REF [--head REF] [--repo DIR] [--timeout-ms N] [--json] (--test FILE... | -- CMD ARG...)\n';

async function main(argv: readonly string[]): Promise<number> {
  const dash = argv.indexOf('--');
  const own = dash < 0 ? argv : argv.slice(0, dash), cmd = dash < 0 ? [] : argv.slice(dash + 1);
  const opt = (name: string): string | undefined => { const i = own.indexOf(name); return i < 0 ? undefined : own[i + 1]; };
  const tests: string[] = [];
  for (const [i, a] of own.entries()) if (own[i - 1] === '--test') tests.push(a);
  const base = opt('--base'), timeoutMs = Number(opt('--timeout-ms') ?? '120000');
  if (base === undefined || (tests.length === 0) === (cmd.length === 0) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    process.stderr.write(USAGE);
    return 3;
  }
  try {
    const p = await proveFix(resolve(opt('--repo') ?? '.'), base, opt('--head') ?? 'HEAD', { tests, cmd, timeoutMs });
    if (own.includes('--json')) process.stdout.write(`${JSON.stringify(p, null, 2)}\n`);
    else {
      for (const s of [p.base, p.head]) process.stdout.write(`${s.ref} ${s.sha.slice(0, 12)}: ${s.outcome}\n`);
      const show = p.base.outcome === 'assertion' ? p.head : p.base;
      if (!p.proven) process.stdout.write(`${show.detail.replace(/^/gm, '  ')}\n`);
      process.stdout.write(`prove-fix: ${p.proven ? 'PROVEN' : 'NOT PROVEN'}: ${p.why}\n`);
    }
    return p.exit;
  } catch (e) {
    process.stderr.write(`prove-fix: ${e instanceof Error ? e.message : String(e)}\n`);
    return 3;
  }
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(realpathSync(entry)).href) process.exitCode = await main(process.argv.slice(2));
