#!/usr/bin/env node
// strict-test-assert: `node --test` that is green only on a full, real pass (audit sections 4 and 5.5: `npm test` exited
// 0 with 2 skips when Postgres 16 was absent and with 1 skip when bwrap or gcc was absent).
//   node strict-test-assert.ts [--min-tests N] [--report FILE] [--leave-out NAME]... [--] <node --test arguments>...
//   node strict-test-assert.ts --from <report.tap|summary.json> [--min-tests N]
// Runs node --test with the TAP reporter, streams its report, reads the runner's final summary and exits 1 when fail,
// cancelled, skipped or todo is above 0, when tests is 0 (or below --min-tests), when a test file defined no test (node
// counts such a file as one pass), when a file ended before its tests were done (process.exit(0) in a test), or when no summary came out (a crashed or killed runner proves nothing). Otherwise it exits with node's own code. A missing tool therefore has to fail its
// test: skipping is red. Exit 2: bad usage (including a --test-reporter flag, which this wrapper owns).
// A test filter (--test-skip-pattern, --test-name-pattern, --test-only, --test-shard) is refused too: node omits what a
// filter drops instead of counting it as skipped, so a filtered run would read 0 skipped. The one way to leave a test
// out is --leave-out NAME, and every verdict line names each test left out that way.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { notEnded } from '../truth/index.ts';

export interface Summary {
  readonly tests: number;
  readonly assertions?: number;
  readonly suites: number;
  readonly pass: number;
  readonly fail: number;
  readonly cancelled: number;
  readonly skipped: number;
  readonly todo: number;
}
const KEYS = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'] as const;

/**
 * The runner's final summary from a TAP report: the last unindented `# <key> <n>` line of each key. The runner prints
 * its summary after every test has finished, so the last occurrence is the runner's, not a test's own output.
 */
export function parseTap(text: string): Summary | null {
  const found = new Map<string, number>();
  for (const m of text.matchAll(/^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) {
    if (m[1] !== undefined && m[2] !== undefined) found.set(m[1], Number(m[2]));
  }
  const get = (k: string): number | undefined => found.get(k);
  const tests = get('tests');
  const pass = get('pass');
  const fail = get('fail');
  if (tests === undefined || pass === undefined || fail === undefined) return null;
  const counts = [...text.matchAll(/^# assertions (.*)$/gm)].map((m) => Number(m[1]));
  const assertions = counts.length > 0 ? Math.min(...counts) : undefined;
  return { ...(assertions === undefined ? {} : { assertions }),
    tests, suites: get('suites') ?? 0, pass, fail, cancelled: get('cancelled') ?? 0, skipped: get('skipped') ?? 0, todo: get('todo') ?? 0 };
}

/** Each failing test of a TAP report with its first error line (`not ok 3 - name :: message`), subtests too, wherever it
 *  printed: a red run's last lines are usually the summary, after the failures. At most `max`. */
export function tapFailures(text: string, max = 8): string[] {
  const lines = text.split('\n'), out: string[] = [];
  for (const [i, l] of lines.entries()) {
    if (out.length >= max || !/^\s*not ok \d+ - /.test(l)) continue;
    const next = lines.slice(i + 1, i + 40), stop = next.findIndex((x) => /^\s*(?:not )?ok \d+ - /.test(x));
    const e = next.slice(0, stop < 0 ? undefined : stop).findIndex((x) => /^\s*error:/.test(x)), m = /^\s*error:\s*(.*)$/.exec(next[e] ?? '');
    const msg = (/^[|>]-?$/.test(m?.[1] ?? '') ? next[e + 1] ?? '' : m?.[1] ?? '').trim().replace(/^'(.*)'$/, '$1');
    out.push(`${l.trim()}${msg ? ` :: ${msg.slice(0, 200)}` : ''}`);
  }
  return out;
}

/**
 * Test files that defined no test. node --test reports such a file as one passing top-level test named by its path,
 * so an emptied test file would otherwise count as a pass.
 */
export function emptyTestFiles(text: string): string[] {
  return [...text.matchAll(/^ok \d+ - (\S*\.(?:test|spec)\.[cm]?[jt]sx?)$/gm)].map((m) => m[1] ?? '');
}

/** A JSON summary ({ tests, pass, fail, ... } or { summary: {...} }), as CI artifacts store it. */
export function parseJsonSummary(value: unknown): Summary | null {
  const v = isRecord(value) && isRecord(value['summary']) ? value['summary'] : value;
  if (!isRecord(v)) return null;
  const out: Record<string, number> = {};
  for (const k of KEYS) {
    const n = v[k];
    if (n === undefined && (k === 'suites' || k === 'cancelled' || k === 'skipped' || k === 'todo')) { out[k] = 0; continue; }
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return null;
    out[k] = n;
  }
  const assertions = v['assertions'];
  if (assertions !== undefined && typeof assertions !== 'number') return null;
  return { ...(assertions === undefined ? {} : { assertions }),
    tests: out['tests'] ?? 0, suites: out['suites'] ?? 0, pass: out['pass'] ?? 0, fail: out['fail'] ?? 0,
    cancelled: out['cancelled'] ?? 0, skipped: out['skipped'] ?? 0, todo: out['todo'] ?? 0 };
}

/** Green only when every test ran and passed: the reasons list says why not. */
export function verdict(summary: Summary | null, exitCode: number | null, minTests = 1, emptyFiles: readonly string[] = [], open = ''): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (emptyFiles.length) reasons.push(`${emptyFiles.length} test file(s) defined no test and were counted as a pass: ${emptyFiles.join(', ')}`);
  if (summary === null) reasons.push('no test summary was printed: the runner crashed, was killed, or ran nothing');
  else {
    if (summary.assertions !== undefined && (!Number.isSafeInteger(summary.assertions) || summary.assertions < 1)) reasons.push('no assertions observed');
    if (summary.tests < Math.max(1, minTests)) reasons.push(`${summary.tests} test(s) ran; at least ${Math.max(1, minTests)} must`);
    if (summary.fail > 0) reasons.push(`${summary.fail} failed`);
    if (summary.cancelled > 0) reasons.push(`${summary.cancelled} cancelled`);
    if (summary.skipped > 0) reasons.push(`${summary.skipped} skipped (a missing tool must fail its test, not skip it)`);
    if (summary.todo > 0) reasons.push(`${summary.todo} todo`);
    if (summary.pass + summary.skipped + summary.todo + summary.fail + summary.cancelled !== summary.tests) reasons.push('the summary does not add up');
  }
  if (open !== '') reasons.push(open);
  if (exitCode !== null && exitCode !== 0) reasons.push(`node --test exited ${exitCode}`);
  return { ok: reasons.length === 0, reasons };
}

/** The child's environment: the caller's, minus a parent test context (which would switch the child's reporter off). */
export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env['NODE_TEST_CONTEXT'];
  return env;
}

/** Node's own TAP, which also says which test files ran to their end. */
export const TAP_ENDED = `--test-reporter=${join(import.meta.dirname, '../truth/bin/tap-ended.ts')}`;
/** Why a report made with TAP_ENDED does not show that every file ran to its end; '' when it does. */
export const endedEarly = (report: string): string => notEnded('node --test --test-reporter=tap', report);

/** node --test flags that drop tests without counting them. */
export const TEST_FILTER_FLAG = /^--test-(?:skip-pattern|name-pattern|only|shard)(?:=|$)/;
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function runTests(args: readonly string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((done) => {
    const argv = ['--test', TAP_ENDED, '--test-reporter-destination=stdout', ...args];
    const child = spawn(process.execPath, argv, { env: childEnv(), stdio: ['ignore', 'pipe', 'inherit'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => { chunks.push(d); process.stdout.write(d); });
    child.on('error', (e) => done({ code: 1, out: `# strict-test-assert: ${e.message}\n` }));
    child.on('close', (code, signal) => done({ code: code ?? (signal === null ? 1 : 128), out: Buffer.concat(chunks).toString('utf8') }));
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = [...argv];
  let minTests = 1;
  let from: string | null = null;
  let report: string | null = null;
  const leaveOut: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') { rest.push(...args.slice(i + 1)); break; }
    if (a === '--min-tests') { minTests = Number(args[++i]); continue; }
    if (a === '--from') { from = args[++i] ?? ''; continue; }
    if (a === '--report') { report = args[++i] ?? ''; continue; }
    if (a === '--leave-out') { leaveOut.push(args[++i] ?? ''); continue; }
    rest.push(a);
  }
  if (!Number.isInteger(minTests) || minTests < 1) { process.stderr.write('strict-test-assert: --min-tests takes a whole number >= 1\n'); return 2; }
  if (rest.some((a) => a.startsWith('--test-reporter'))) { process.stderr.write('strict-test-assert: the wrapper sets the reporter; drop --test-reporter\n'); return 2; }
  if (report === '') { process.stderr.write('strict-test-assert: --report needs a file\n'); return 2; }
  if (rest.some((a) => TEST_FILTER_FLAG.test(a))) {
    process.stderr.write('strict-test-assert: a test filter drops tests without counting them as skipped; leave one out by name with --leave-out NAME, which the verdict names\n');
    return 2;
  }
  if (leaveOut.some((n) => n.trim() === '')) { process.stderr.write('strict-test-assert: --leave-out needs a test name\n'); return 2; }
  if (leaveOut.length && from !== null) { process.stderr.write('strict-test-assert: --leave-out applies to a run, not to --from\n'); return 2; }
  let summary: Summary | null;
  let code: number | null = null;
  let empty: string[] = [];
  let open = '';
  if (from !== null) {
    if (!from) { process.stderr.write('strict-test-assert: --from needs a file\n'); return 2; }
    const text = readFileSync(from, 'utf8');
    summary = text.trimStart().startsWith('{') ? parseJsonSummary(parseJson(text)) : parseTap(text);
    if (!text.trimStart().startsWith('{')) empty = emptyTestFiles(text);
  } else {
    const r = await runTests([...leaveOut.flatMap((n) => ['--test-skip-pattern', escapeRegExp(n)]), ...rest]);
    if (report !== null) {
      mkdirSync(dirname(report), { recursive: true });
      writeFileSync(report, r.out);
    }
    summary = parseTap(r.out);
    code = r.code;
    empty = emptyTestFiles(r.out);
    open = endedEarly(r.out);
  }
  const v = verdict(summary, code, minTests, empty, open);
  const named = leaveOut.length ? `; left out by name: ${leaveOut.map((n) => JSON.stringify(n)).join(', ')}` : '';
  const counts = `${summary ? `${summary.tests} tests, ${summary.pass} pass, ${summary.fail} fail, ${summary.skipped} skipped, ${summary.todo} todo, ${summary.cancelled} cancelled` : 'no summary'}${named}`;
  if (v.ok) process.stderr.write(`strict-test-assert: GREEN (${counts})\n`);
  else process.stderr.write(`strict-test-assert: RED (${counts}): ${v.reasons.join('; ')}\nFix: make every test run and pass; a test that cannot run must fail, never skip.\nSee: packages/teeth/strict-test-assert.ts\n`);
  return v.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
