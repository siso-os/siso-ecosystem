import { failedOnAssertion, INFRA_FAILURE } from '../truth/kill.api.ts';
import { stripVTControlCharacters } from 'node:util';

export interface Run {
  readonly status: number | null;
  readonly output: string;
  readonly problem?: string;
}

const LOAD = new RegExp(
  'SyntaxError|ImportError|ModuleNotFoundError|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION'
  + '|ERR_REQUIRE_ESM|Cannot find (?:module|package)|at ModuleJob\\.run\\b|at asyncRunEntryPointWithESMLoader\\b|at Module\\._compile\\b',
  'i',
);
const MISSING_DEP = /ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ModuleNotFoundError/i;
const CRASH = /command not found|: not found\b|No such file or directory|\b(?:ENOENT|EACCES)\b|failed to load|build failed|failed to compile|error collecting/i;
const TIMEOUT = /testTimeoutFailure|cancelledByParent|timeout(?: of \d+\s*m?s)? exceeded|exceeded timeout|(?:test|command|operation) timed out/i;
const HARD_TIMEOUT = /testTimeoutFailure|cancelledByParent/;
const EMPTY = /\b(?:0 tests? (?:executed|run)|all (?:tests? )?skipped|no tests? (?:found|ran|to run|collected)|collected 0 items)\b/i;
const TITLE_LINE = /^[ \t]*(?:(?:not )?ok +\d+\b|--- (?:PASS|FAIL): |[✔✖✓✗] |# Subtest:)/;
const TAP_REPORT = /^( *)not ok \d+[^\n]*\n\1 {2}---\n([^]*?)\n\1 {2}\.\.\.$/gm;

const nonTitle = (out: string): string => out.split('\n').filter((line) => !TITLE_LINE.test(line)).join('\n');

function runtimeExceptionInTest(out: string): boolean {
  return [...out.matchAll(TAP_REPORT)].some(([, pad = '', report = '']) => {
    const has = (field: string): boolean => `\n${report}\n`.includes(`\n${pad}  ${field}`);
    if (INFRA_FAILURE.test(report) || /\bexitCode: \d+/.test(report)) return false;
    return has("failureType: 'testCodeFailure'\n") && (has("name: 'TypeError'\n") || has("name: 'RangeError'\n"));
  });
}

export function tapNames(out: string) {
  const failed: string[] = [], passed: string[] = [];
  for (const [, no, title = ''] of out.matchAll(/^[ \t]*(not )?ok +\d+\b(?: +-)?[ \t]*([^\n]*)$/gm)) {
    if (/#\s*(?:skip|todo)\b/i.test(title)) continue;
    (no ? failed : passed).push(title.trim());
  }
  return { failed, passed };
}

function specNames(out: string) {
  const failed: string[] = [], passed: string[] = [];
  const head = out.split(/\n[✖✗] failing tests:\n/, 1)[0] ?? out;
  const suites = new Set<string>();
  for (const [, pad = '', title = ''] of head.matchAll(/^([ \t]*)▶ +([^\n]+)$/gm)) suites.add(`${pad}:${title.trim()}`);
  for (const [, pad = '', mark = '', title = ''] of head.matchAll(/^([ \t]*)([✔✖✓✗]) +([^\n]+?) +\(\d+(?:\.\d+)?(?:ms|s)\)[ \t]*$/gm)) {
    const name = title.trim();
    if (suites.has(`${pad}:${name}`) || /#\s*(?:skip|todo)\b/i.test(name)) continue;
    (mark === '✖' || mark === '✗' ? failed : passed).push(name);
  }
  return { failed, passed };
}

function evidence(out: string) {
  const { failed, passed } = tapNames(out);
  for (const [, result, title = ''] of out.matchAll(/^\s*--- (PASS|FAIL): (\S+)/gm)) (result === 'FAIL' ? failed : passed).push(title);
  if (!failed.length && !passed.length) {
    const spec = specNames(out);
    failed.push(...spec.failed);
    passed.push(...spec.passed);
  }
  // Jest and Vitest count tests separately from suites. Pytest has a final result line.
  const summaries = out.split('\n').filter((line) => /^\s*(?:Tests\s*:?\s+\d|=+ +\d|\d+ (?:passed|failed|skipped)\b)/.test(line));
  const counts = (kind: string): number => summaries.reduce((sum, line) => sum + Number(new RegExp(`(\\d+) ${kind}\\b`).exec(line)?.[1] ?? 0), 0);
  const count = (label: string): number | undefined => {
    const rows = [...out.matchAll(new RegExp(`^[#ℹ] ${label} (\\d+)$`, 'gm'))];
    return rows.length ? rows.reduce((sum, row) => sum + Number(row[1]), 0) : undefined;
  };
  const tests = count('tests');
  return {
    failed, passed,
    fail: count('fail') ?? (failed.length || counts('failed')),
    pass: count('pass') ?? (passed.length || counts('passed')),
    empty: EMPTY.test(out) || (tests !== undefined && tests <= (count('skipped') ?? 0) + (count('todo') ?? 0)),
  };
}

export function classify(run: Run) {
  const out = stripVTControlCharacters(run.output).replaceAll('\r', '');
  const { status, problem } = run;
  const { fail, pass, failed, passed, empty } = evidence(out);
  const result = { status, failed, passed, executed: fail + pass };
  const invalid = (summary: string) => ({ ...result, outcome: 'invalid', summary } as const);
  const body = nonTitle(out);
  if (problem) return invalid(problem);
  if (status === null || status === 126 || status === 127 || status >= 128) return invalid('command failed to run');
  if (HARD_TIMEOUT.test(body)) return invalid('load error, crash or timeout');
  if (status === 0 && !fail && pass && !empty) return { ...result, outcome: 'pass', summary: `${pass} passed` } as const;
  if (MISSING_DEP.test(body)) return invalid('missing module or dependency (install dependencies in the repo first)');
  if (LOAD.test(body) || CRASH.test(body) || TIMEOUT.test(body)) return invalid('load error, crash or timeout');
  if (empty || (!fail && !pass)) return invalid('no executed tests detected');
  if (status === 0 || !fail || /failureType: 'hookFailed'|error: 'test failed'|^[ \t]*'test failed'$|\bexitCode: \d+/m.test(body)) {
    return invalid('inconsistent test result');
  }
  if (/^ *---$|failureType: 'testCodeFailure'/m.test(out) && !failedOnAssertion(out) && !runtimeExceptionInTest(out)) {
    return invalid('no assertion failure detected');
  }
  const specFailing = out.split(/\n[✖✗] failing tests:\n/, 2)[1];
  if (specFailing !== undefined && !/AssertionError|ERR_ASSERTION|TypeError|RangeError/.test(specFailing)) {
    return invalid('no assertion failure detected');
  }
  const label = failed[0] ? ` — ${failed[0].slice(0, 120)}` : '';
  return { ...result, outcome: 'fail', summary: `${fail} failed${label}` } as const;
}

// Testloop also accepts plain assertion scripts. Its TAP mode uses exactly the standalone evidence.
export function classifyRun(r: { readonly status: number | null; readonly timedOut: boolean; readonly out: string }, tap: boolean) {
  if (r.timedOut || /failureType: 'testTimeoutFailure'/.test(r.out)) return 'timeout';
  if (!tap) {
    if (r.status === 0) return 'pass';
    return !INFRA_FAILURE.test(r.out) && /AssertionError|ERR_ASSERTION/.test(r.out) ? 'assertion' : 'crash';
  }
  const result = classify({ status: r.status, output: r.out });
  if (result.outcome === 'pass') return 'pass';
  if (result.outcome === 'fail' && failedOnAssertion(r.out)) return 'assertion';
  return r.status === 0 && result.executed === 0 ? 'empty' : 'crash';
}

type Side = Pick<ReturnType<typeof classify>, 'outcome' | 'status' | 'executed'> & {
  readonly failed: readonly string[];
  readonly passed: readonly string[];
};

export function missingTests(failed: readonly string[], passed: readonly string[]): string[] {
  const unmatched = [...passed];
  return failed.filter((title) => {
    const i = unmatched.indexOf(title);
    if (i < 0) return true;
    unmatched.splice(i, 1);
    return false;
  });
}

export function verdict(base: Side, head: Side) {
  if (base.outcome === 'pass') return { exit: 1, reason: 'vacuous-test' } as const;
  if (base.outcome !== 'fail') return { exit: 2, reason: 'invalid-base-failure' } as const;
  if (head.status !== 0) return { exit: 1, reason: 'head-failed' } as const;
  if (head.outcome !== 'pass' || head.executed < base.executed) return { exit: 1, reason: 'vacuous-head-pass' } as const;
  if (missingTests(base.failed, head.passed).length) return { exit: 1, reason: 'vacuous-head-pass' } as const;
  return { exit: 0, reason: 'proven' } as const;
}
