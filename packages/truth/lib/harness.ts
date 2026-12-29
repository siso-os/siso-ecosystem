// Silent harness lie guard. A node:test or siso-test run is a clean GREEN only when its own summary says so:
// at least one test, every test passed, nothing skipped, todo or cancelled, and for siso-test a fresh cold run
// (--mode=cold, 0 cached, 0 unaffected). An exit 0 with no summary (truncated output, a crashed reporter, or a
// reporter such as `dot` that hides the counts) cannot prove anything, so it is not a pass.
// Reads TAP (`# tests 3`), spec (`ℹ tests 3`), and siso-test human/JSON (`siso.test/1`) summaries.
import { join } from 'node:path';
import { isRecord, parseJson } from '../../contract/contract.api.ts';

const KEYS = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'] as const;
type Key = (typeof KEYS)[number];
export type Counts = Record<Key, number>;
export type HarnessVerdict = { readonly ok: boolean; readonly reason: string; readonly counts: Counts | null };

const LINE = /^(?:#|ℹ) (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) (\d+(?:\.\d+)?)\s*$/gmu;
/** The line of a test or suite that was left out. Node's summary counts no skip for a skipped `describe`: only its own line says so. In TAP,
 *  node escapes a `#` in a name and comments out what a test prints, so neither can pass for the mark; spec prints the reason after the time. */
const LEFT_OUT = /^ *(?:(?:not )?ok \d+ - (.*[^\\]# (?:SKIP|TODO)\b.*)|[^\w\s] (.*\([\d.]+ms\) # .+))$/mu;
const NODE_TEST_CMD = /\bnode\b[^|;&]*\s--test\b/;
const SISO_TEST_CMD = /\bsiso-test(?:\.ts)?(?:\s|$)/;
const SISO_TEST_OUT = /^siso-test:\s+\d+\s+files:|"schema"\s*:\s*"siso\.test\/1"/m;
const COLD_FLAG = /--mode(?:=|\s+)cold\b/;
const SISO_LINE = /^siso-test:\s*(\d+)\s+files:\s*(\d+)\s+cached,\s*(\d+)\s+ran\s+\((\d+)\s+pass,\s*(\d+)\s+fail\)(?:,\s*(\d+)\s+unaffected)?/m;
const SISO_MODE = /^\s*mode=(cached|cold)\b/m;

/** A `node --test` verifier with TAP pinned, as prove-anti-forge pins it: Node 23+ prints spec, whose failures carry no
 *  `not ok` line for failTail to name, so receipts read the same on every Node. A command's own reporter is kept. */
export const pinTap = (cmd: string): string =>
  (/--test-reporter\b/.test(cmd) ? cmd : cmd.replace(/(\bnode\b[^|;&]*?\s)--test(?=\s|$)/g, '$1--test --test-reporter=tap'));

/** One word for a shell, whatever is in it. */
export const quoted = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

const TAP_REPORTER = /(\bnode\b[^|;&]*?\s--test-reporter=)tap(?=\s|$)/g;
const ENDED = /^# files ended (\d+) of (\d+)(?:, not (.+))?$/gmu;
/** The same command, whose TAP also says which files ended (tap-ended.ts). `runCmd` starts a command this way; its written form stays. */
export const tellEnds = (cmd: string): string => {
  const reporter = join(import.meta.dirname, '../bin/tap-ended.ts');
  const path = /^[\w@%+:,./-]+$/.test(reporter) ? reporter : quoted(reporter);
  return cmd.replace(TAP_REPORTER, (_, before: string) => before + path);
};
/** Why this output does not show that every file ran to its end; '' when it does. One summary, one such line, and it is the last. */
export function notEnded(cmd: string, out: string): string {
  const runs = [...cmd.matchAll(TAP_REPORTER)].length, lines = [...out.matchAll(ENDED)];
  if (runs === 0) return '';
  const open = lines.flatMap((l) => l[3] ?? []);
  if (open.length > 0) return `${open.join(' ')} ended before all its tests were done, or has none: exit 0 is no GREEN`;
  return lines.length < runs ? 'node:test did not say which files ran to their end: not a provable GREEN' : '';
}

function summaries(out: string): Record<string, number>[] {
  const runs: Record<string, number>[] = [];
  let cur: Record<string, number> | null = null;
  for (const m of out.matchAll(LINE)) {
    const [, key = '', value = '0'] = m;
    if (key === 'tests') { cur = {}; runs.push(cur); }
    if (cur) cur[key] = Number(value);
  }
  return runs;
}

/** Summed node:test counts from a run's output, or null when no complete summary was printed. */
function testSummary(runs: readonly Record<string, number>[]): Counts | null {
  if (!runs.length || !runs.every((r) => KEYS.every((k) => Number.isFinite(r[k])))) return null;
  const sum = (k: Key): number => runs.reduce((n, r) => n + (r[k] ?? 0), 0);
  return { tests: sum('tests'), pass: sum('pass'), fail: sum('fail'), cancelled: sum('cancelled'), skipped: sum('skipped'), todo: sum('todo') };
}

function num(v: unknown): number { return typeof v === 'number' && Number.isSafeInteger(v) ? v : -1; }

function parseSisoJson(cmd: string, out: string): HarnessVerdict | null {
  const trimmed = out.trim();
  if (!trimmed.startsWith('{')) return null;
  let raw: unknown;
  try { raw = parseJson(trimmed); } catch { return null; }
  if (!isRecord(raw) || raw['schema'] !== 'siso.test/1' || !isRecord(raw['counts'])) return null;
  const c = raw['counts'];
  const files = num(c['files']), cached = num(c['cached']), ran = num(c['ran']), pass = num(c['pass']), fail = num(c['fail']);
  const unaffected = c['unaffected'] === undefined ? 0 : num(c['unaffected']);
  if ([files, cached, ran, pass, fail, unaffected].some((n) => n < 0)) {
    return { ok: false, reason: 'siso-test JSON summary is incomplete: not a provable GREEN', counts: null };
  }
  if (c['assertions'] !== undefined && num(c['assertions']) < 1) return { ok: false, reason: 'no assertions observed', counts: null };
  const fileRows = Array.isArray(raw['files']) ? raw['files'].filter(isRecord) : [];
  let tests = 0, tPass = 0, tFail = 0, cancelled = 0, skipped = 0, todo = 0, withCounts = 0;
  for (const row of fileRows) {
    const fc = row['counts'];
    if (row['status'] !== 'pass' || !isRecord(fc) || num(fc['tests']) < 1 || fc['tests'] !== fc['pass']
      || (fc['assertions'] !== undefined && num(fc['assertions']) < 1)) {
      return { ok: false, reason: 'a file did not report an executed passing suite', counts: null };
    }
    withCounts++;
    tests += Math.max(0, num(fc['tests']));
    tPass += Math.max(0, num(fc['pass']));
    tFail += Math.max(0, num(fc['fail']));
    cancelled += Math.max(0, num(fc['cancelled']));
    skipped += Math.max(0, num(fc['skipped']));
    todo += Math.max(0, num(fc['todo']));
  }
  const counts: Counts = withCounts > 0
    ? { tests, pass: tPass, fail: Math.max(tFail, fail), cancelled, skipped, todo }
    : { tests: ran, pass, fail, cancelled: 0, skipped: 0, todo: 0 };
  const mode = typeof raw['mode'] === 'string' ? raw['mode'] : 'unknown';
  if (mode !== 'cold' || cached > 0 || (SISO_TEST_CMD.test(cmd) && !COLD_FLAG.test(cmd))) {
    return { ok: false, reason: `siso-test used mode=${mode} with ${cached} cached file(s): pass --mode=cold for a provable GREEN`, counts };
  }
  if (unaffected > 0) return { ok: false, reason: `siso-test left ${unaffected} unaffected file(s) out: not a full GREEN`, counts };
  if (files === 0 || ran === 0 || counts.tests === 0) return { ok: false, reason: 'siso-test ran 0 tests: a vacuous GREEN', counts };
  for (const k of ['skipped', 'todo', 'cancelled', 'fail'] as const) {
    if (counts[k] > 0) return { ok: false, reason: `siso-test summary shows ${counts[k]} ${k}: not a clean GREEN`, counts };
  }
  if (files !== ran || withCounts !== files || raw['ok'] !== true || pass !== ran || counts.pass !== counts.tests) {
    return { ok: false, reason: `siso-test passed ${counts.pass} of ${counts.tests} tests (${pass}/${ran} files)`, counts };
  }
  return { ok: true, reason: `${counts.pass}/${counts.tests} passed across ${ran} files, 0 skipped (cold)`, counts };
}

function sisoTestVerdict(cmd: string, out: string): HarnessVerdict {
  const fromJson = parseSisoJson(cmd, out);
  if (fromJson !== null) return fromJson;
  const line = SISO_LINE.exec(out);
  if (line === null) return { ok: false, reason: 'siso-test printed no complete summary: not a provable GREEN', counts: null };
  const files = Number(line[1]), cached = Number(line[2]), ran = Number(line[3]), pass = Number(line[4]), fail = Number(line[5]);
  const unaffected = line[6] === undefined ? 0 : Number(line[6]);
  const mode = SISO_MODE.exec(out)?.[1] ?? 'unknown';
  const countDiag = (word: string): number => [...out.matchAll(new RegExp(`\\b(\\d+)\\s+${word}\\b`, 'gi'))]
    .reduce((n, m) => n + Number(m[1] ?? '0'), 0);
  const skipped = countDiag('skipped');
  const todo = countDiag('todo');
  const cancelled = countDiag('cancelled');
  const counts: Counts = { tests: ran, pass, fail, cancelled, skipped, todo };
  if (mode !== 'cold' || cached > 0 || (SISO_TEST_CMD.test(cmd) && !COLD_FLAG.test(cmd))) {
    return { ok: false, reason: `siso-test used mode=${mode} with ${cached} cached file(s): pass --mode=cold for a provable GREEN`, counts };
  }
  if (unaffected > 0) return { ok: false, reason: `siso-test left ${unaffected} unaffected file(s) out: not a full GREEN`, counts };
  if (files === 0 || ran === 0) return { ok: false, reason: 'siso-test ran 0 tests: a vacuous GREEN', counts };
  if (/vacuous green/i.test(out)) return { ok: false, reason: 'siso-test reported a vacuous green file: not a clean GREEN', counts };
  for (const k of ['skipped', 'todo', 'cancelled', 'fail'] as const) {
    if (counts[k] > 0) return { ok: false, reason: `siso-test summary shows ${counts[k]} ${k}: not a clean GREEN`, counts };
  }
  if (files !== ran || pass !== ran || !/^PASS every selected test file is green$/m.test(out)) {
    return { ok: false, reason: `siso-test passed ${pass} of ${ran} files without a clean PASS line`, counts };
  }
  return { ok: true, reason: `${pass}/${ran} files passed, 0 skipped (cold)`, counts };
}

/** Whether an exit-0 run's output really is a clean, complete node:test or siso-test GREEN. */
export function harnessVerdict(cmd: string, out: string): HarnessVerdict {
  if (/^(?:(?:#|ℹ) )?(?:(?:assertions|cases|executed)[: ]+0|0 (?:assertions|cases|executed))\b/im.test(out)) {
    return { ok: false, reason: 'zero observations reported', counts: null };
  }
  const isNodeTest = NODE_TEST_CMD.test(cmd);
  if (!isNodeTest && (SISO_TEST_CMD.test(cmd) || SISO_TEST_OUT.test(out))) return sisoTestVerdict(cmd, out);
  const runs = summaries(out);
  const counts = testSummary(runs);
  if (!isNodeTest && runs.length === 0) return { ok: true, reason: 'not a node:test run', counts: null };
  if (counts === null) return { ok: false, reason: 'node:test printed no complete summary (truncated output or a reporter that hides the counts): not a provable GREEN', counts };
  if (runs.some((run) => run['tests'] === 0)) return { ok: false, reason: 'node:test ran 0 tests: a vacuous GREEN', counts };
  for (const k of ['skipped', 'todo', 'cancelled', 'fail'] as const) {
    if (counts[k] > 0) return { ok: false, reason: `node:test summary shows ${counts[k]} ${k}: not a clean GREEN`, counts };
  }
  const early = notEnded(cmd, out);
  if (early) return { ok: false, reason: early, counts };
  const left = LEFT_OUT.exec(out);
  if (left !== null) return { ok: false, reason: `node:test left out ${left[1] ?? left[2] ?? ''}: not a clean GREEN`, counts };
  if (counts.pass !== counts.tests) return { ok: false, reason: `node:test passed ${counts.pass} of ${counts.tests} tests`, counts };
  return { ok: true, reason: `${counts.pass}/${counts.tests} passed, 0 skipped`, counts };
}
