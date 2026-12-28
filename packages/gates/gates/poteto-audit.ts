// poteto-audit v2: one policy for suppressions and flaky tests (the v0.2 kit had two that contradicted each other),
// teeth that run, and a factory ratio that cannot read 0 by accident.
//   suppress/ts-ignore, ts-nocheck, lint-disable   a checker silenced
//   suppress/ts-expect-error-bare                   @ts-expect-error without `Ticket: <id>` or `Bug #<id>` (named debt passes)
//   suppress/as-any                                 a type escape in TS code
//   suppress/focused-test, skipped-test, todo-test  in test files; a conditional skip passes: `skip: !tool && '...'`,
//                                                   or `t.skip(...)` under an if, &&, || or ?
//   flaky/retry                                     a retry option in a test (`retry: false`, `retries: 0` turn it off and pass)
//   flaky/fixed-sleep                               a fixed wait of sleepMinMs or more, unless the file installs a fake clock
// English words in comments are never matched: a comment that explains a quirk is the program's theory.
//   teeth/*        every rule in a doctrine file names a gate and a planted-bug fixture, and the gate is RUN on the
//                  fixture: an engine gate must report an error there, a command must exit 1 (0 = no teeth, 2/126/127 =
//                  broken). reviewBy is a real date no more than reviewMaxDays out, and not past.
//   audit/factory-ratio        factory code (tooling: ops, scripts, bin, CI) over factory + product passes the limit
//   audit/factory-ratio-blind  the factory and product globs match no code at all, so the ratio would be a fake 0
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { mapBounded, readJsonFile } from '../../contract/contract.api.ts';
import { globMatcher, lexJs } from '../../scan/index.ts';
import { finder } from '../types.ts';
import type { Finding, Gate, GateContext } from '../types.ts';

const ID = 'poteto-audit';
const SEE = 'packages/gates/gates/poteto-audit.ts';
const find = finder(ID, SEE);
const DAY = 86_400_000;

const FIX: Record<string, string> = {
  'suppress/ts-ignore': 'Fix the type error; if it is a known upstream bug use `@ts-expect-error Ticket: <id>`.',
  'suppress/ts-nocheck': 'Remove @ts-nocheck and fix the file, or move it out of the checked tree.',
  'suppress/lint-disable': 'Fix what the linter found, or change the rule in its config for everyone with a reason.',
  'suppress/ts-expect-error-bare': 'Name the debt: `// @ts-expect-error Ticket: <id>` or `Bug #<id>`.',
  'suppress/as-any': 'Parse the value into its type at the boundary; use `unknown` and narrow.',
  'suppress/focused-test': 'Remove .only: a focused test silently skips every other test.',
  'suppress/skipped-test': 'Fix or delete the test; a conditional skip (`skip: !hasTool && "why"`) is allowed.',
  'suppress/todo-test': 'Write the test or delete the stub.',
  'flaky/retry': 'Remove the retry and fix the race it hides.',
  'flaky/fixed-sleep': 'Wait for the condition (an event, a poll with a deadline) or install a fake clock.',
};

function parseIsoDay(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value ? null : ms;
}

interface DoctrineRule {
  readonly id?: unknown;
  readonly gate?: unknown;
  readonly fixture?: unknown;
  readonly reviewBy?: unknown;
}

/** A command's verdict without blocking the event loop: exit status, or the signal that ended it (30 s cap). */
function runCommand(cmd: string, args: readonly string[], cwd: string): Promise<{ status: number | null; signal: string | null }> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd, stdio: 'ignore', timeout: 30_000 });
    child.on('error', () => done({ status: null, signal: 'spawn-error' }));
    child.on('close', (status, signal) => done({ status, signal }));
  });
}

type ToothTask =
  | { readonly kind: 'command'; readonly gate: string; readonly fixture: string; readonly verdict: (status: number | null, signal: string | null) => void }
  | { readonly kind: 'fixture'; readonly fixture: string; readonly gate: string; readonly miss: () => void };

async function teeth(ctx: GateContext, known: ReadonlySet<string>): Promise<{ findings: Finding[]; rules: number; bitten: number }> {
  // One slot of findings per doctrine file problem or rule, in file order; tasks fill their own slot concurrently.
  const slots: Finding[][] = [];
  const tasks: ToothTask[] = [];
  let rules = 0;
  let bitten = 0;
  const today = parseIsoDay(ctx.today) ?? 0;
  for (const rel of ctx.config.audit.doctrineFiles) {
    const abs = join(ctx.root, rel);
    if (!existsSync(abs)) continue;
    let list: DoctrineRule[];
    try {
      const doc = readJsonFile(abs);
      const arr = Array.isArray(doc) ? doc : (doc as { rules?: unknown }).rules;
      if (!Array.isArray(arr)) throw new Error('expected an array of rules or { "rules": [...] }');
      list = arr as DoctrineRule[];
    } catch (e) {
      slots.push([find({ rule: 'teeth/invalid-doctrine', file: rel, line: 1, message: `doctrine file unreadable: ${e instanceof Error ? e.message : String(e)}`, fix: 'Make it valid JSON: { "rules": [{ "id", "gate", "fixture", "reviewBy" }] }.' })]);
      continue;
    }
    for (const rule of list) {
      rules++;
      const id = typeof rule.id === 'string' ? rule.id : `#${rules}`;
      const mine: Finding[] = [];
      slots.push(mine);
      const at = (rule_: string, message: string, fix: string): void => { mine.push(find({ rule: rule_, file: rel, line: 1, message: `rule ${id}: ${message}`, fix })); };
      const fixture = typeof rule.fixture === 'string' ? rule.fixture : null;
      const fixtureAbs = fixture ? join(ctx.root, fixture) : null;
      const fixtureOk = fixtureAbs !== null && existsSync(fixtureAbs) && statSync(fixtureAbs).isDirectory();
      if (!fixtureOk) at('teeth/missing-fixture', `fixture ${JSON.stringify(rule.fixture ?? null)} is not a directory`, 'Plant the bug the rule catches in a fixture directory and name it.');
      const due = parseIsoDay(rule.reviewBy);
      if (due === null) at('teeth/bad-review-date', `reviewBy ${JSON.stringify(rule.reviewBy ?? null)} is not YYYY-MM-DD`, 'Set reviewBy to a real date.');
      else if (due < today) at('teeth/expired', `reviewBy ${String(rule.reviewBy)} has passed`, 'Renew it with evidence the rule still catches its bug, or delete the rule.');
      else if (due - today > ctx.config.audit.reviewMaxDays * DAY) at('teeth/review-too-far', `reviewBy ${String(rule.reviewBy)} is more than ${ctx.config.audit.reviewMaxDays} days out`, 'Pick a nearer review date.');
      if (typeof rule.gate !== 'string' || !fixtureOk || !fixture) {
        if (typeof rule.gate !== 'string') at('teeth/missing-gate', 'names no gate', 'Name an engine gate id or a command that exits 1 on the fixture.');
        continue;
      }
      if (known.has(rule.gate)) {
        if (!ctx.runFixture) continue;
        const gateId = rule.gate;
        tasks.push({ kind: 'fixture', fixture, gate: gateId, miss: () => { at('teeth/no-teeth', `gate ${gateId} reports nothing on its planted bug ${fixture}`, 'Fix the gate so it catches the planted bug, or fix the fixture so it plants one.'); } });
      } else {
        const gate = rule.gate;
        tasks.push({ kind: 'command', gate, fixture, verdict: (status, signal) => {
          if (status === 1) bitten++;
          else if (status === 0) at('teeth/no-teeth', `command "${gate}" passes its planted bug ${fixture}`, 'Make the command exit 1 when it finds the planted bug.');
          else at('teeth/broken-gate', `command "${gate}" exited ${status ?? signal ?? 'error'} (not a verdict)`, 'Exit 1 for a finding and 0 for clean; 2, 126 and 127 are usage or missing-tool errors.');
        } });
      }
    }
  }
  const runFixture = ctx.runFixture;
  await mapBounded(tasks, availableParallelism(), async (task) => {
    if (task.kind === 'command') {
      const [cmd, ...args] = task.gate.split(/\s+/);
      const r = await runCommand(cmd ?? '', [...args, task.fixture], ctx.root);
      task.verdict(r.status, r.signal);
      return;
    }
    if (!runFixture) return;
    const found = await runFixture(task.fixture, task.gate);
    if (found.some((f) => f.severity === 'error')) bitten++;
    else task.miss();
  });
  return { findings: slots.flat(), rules, bitten };
}

const RUNNER_CALL = /^(?:(?:test|it|describe|suite|before|after|beforeEach|afterEach)(?:\.(?:describe|use|configure|concurrent|sequential|skip|only|todo|fixme|fail|each))*|defineConfig|defineProject)$/;
const RUNNER_CONFIG_FILE = /(?:^|\/)(?:vitest|playwright|jest)\.config\.[a-z]+$/i;

function prevNonWs(code: string, from: number): number {
  let i = from;
  while (i >= 0 && /\s/.test(code[i] ?? '')) i--;
  return i;
}

function readCallee(code: string, parenIdx: number): string {
  const end = prevNonWs(code, parenIdx - 1);
  if (end < 0) return '';
  let i = end;
  while (i >= 0 && /[A-Za-z0-9_$.]/.test(code[i] ?? '')) i--;
  return code.slice(i + 1, end + 1);
}

function isRetryPropInRunnerOption(code: string, pos: number, filePath: string): boolean {
  let braceDepth = 0;
  let parenDepth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = code[i];
    if (ch === '}') { braceDepth++; continue; }
    if (ch === ')') { parenDepth++; continue; }
    if (ch === '{') {
      if (braceDepth > 0) { braceDepth--; continue; }
      const before = prevNonWs(code, i - 1);
      if (before < 0) return false;
      const bch = code[before];
      if (bch === ')' || (bch === '>' && code[before - 1] === '=')) return false;
      if (RUNNER_CONFIG_FILE.test(filePath) && code.slice(Math.max(0, before - 6), before + 1) === 'default') return true;
      continue;
    }
    if (ch === '(') {
      if (parenDepth > 0) { parenDepth--; continue; }
      const callee = readCallee(code, i);
      return RUNNER_CALL.test(callee);
    }
  }
  return false;
}

function isRealFlakyRetry(root: string, filePath: string, line: number, detail: string, cache: Map<string, string>): boolean {
  if (!/(?:retry|retries):\s*$/.test(detail)) return true;
  let code = cache.get(filePath);
  if (code === undefined) {
    const abs = join(root, filePath);
    if (!existsSync(abs)) return true;
    code = lexJs(readFileSync(abs, 'utf8'), filePath.endsWith('x')).code;
    cache.set(filePath, code);
  }
  let curLine = 1;
  let start = 0;
  while (curLine < line && start < code.length) {
    const nl = code.indexOf('\n', start);
    if (nl === -1) return true;
    start = nl + 1;
    curLine++;
  }
  const nl = code.indexOf('\n', start);
  const end = nl === -1 ? code.length : nl;
  const slice = code.slice(start, end);
  let sawKey = false;
  for (const m of slice.matchAll(/\b(?:retry|retries)\s*:/g)) {
    sawKey = true;
    if (isRetryPropInRunnerOption(code, start + m.index, filePath)) return true;
  }
  return !sawKey;
}

export function potetoAudit(knownGates: readonly string[]): Gate {
  const known = new Set(knownGates);
  return {
    id: ID,
    see: SEE,
    async run(ctx) {
      const findings: Finding[] = [];
      const isFactory = globMatcher(ctx.config.audit.factoryGlobs);
      const isProduct = ctx.config.audit.productGlobs.length ? globMatcher(ctx.config.audit.productGlobs) : null;
      const lexedCache = new Map<string, string>();
      let factory = 0;
      let product = 0;
      for (const f of ctx.scan.files) {
        for (const s of f.suppressions) findings.push(find({ rule: s.rule, file: f.path, line: s.line, message: s.detail, fix: FIX[s.rule] ?? 'Remove the escape hatch.' }));
        for (const s of f.flakyCalls) {
          if (s.rule === 'flaky/retry' && !isRealFlakyRetry(ctx.root, f.path, s.line, s.detail, lexedCache)) continue;
          findings.push(find({ rule: s.rule, file: f.path, line: s.line, message: s.detail, fix: FIX[s.rule] ?? 'Remove the flake mask.' }));
        }
        if (f.kind !== 'source' || f.isTest) continue;
        if (isFactory(f.path)) factory += f.codeLoc;
        else if (!isProduct || isProduct(f.path)) product += f.codeLoc;
      }
      const ratio = factory + product ? Math.round((factory / (factory + product)) * 1000) / 1000 : null;
      if (ratio === null) {
        findings.push(find({ rule: 'audit/factory-ratio-blind', file: '.', line: 1, message: 'factory and product globs match no source, so the ratio means nothing',
          fix: 'Set audit.factoryGlobs and audit.productGlobs to this repo\'s tooling and product folders.' }));
      } else if (ratio > ctx.config.audit.factoryRatioFail) {
        findings.push(find({ rule: 'audit/factory-ratio', file: '.', line: 1, message: `factory code is ${(ratio * 100).toFixed(1)}% of code (limit ${ctx.config.audit.factoryRatioFail * 100}%)`,
          fix: 'Delete tooling that no gate or release runs, before adding more.' }));
      }
      const t = await teeth(ctx, known);
      findings.push(...t.findings);
      return { findings, metrics: { factoryLoc: factory, productLoc: product, factoryRatio: ratio, doctrineRules: t.rules, rulesWithTeeth: t.bitten } };
    },
  };
}
