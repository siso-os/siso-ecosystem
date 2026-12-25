// Check pinned workflow tools, mandatory jobs and strict lint rules before CI runs them.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson, strings } from '../contract/contract.api.ts';
import type { V2Finding as Finding } from '../gates/index.ts';

const SEE_WF = 'packages/teeth/workflow-and-lint-lock.ts';
const finding = (gate: string, rule: string, file: string, line: number, message: string, fix: string): Finding =>
  ({ gate, rule, file, line, message, fix, see: SEE_WF, severity: 'error', kind: 'safety' });

export interface RunCommand { readonly line: number; readonly text: string }

const PIN = /^[0-9a-f]{40}$/;
/** `npm test`, or `npm run test:cold` (the same strict runner with its cache off). */
const TEST_CMD = /(^|[\s;&|(])npm\s+(?:(?:run\s+|run-script\s+)?(?:test|t)|(?:run\s+|run-script\s+)test:cold)(?=$|[\s;&|)])/m;
const VERIFY_CMD = /\bnpm\s+run\s+verify\b/;
const TYPECHECK_CMD = /(?:^|[\s;&|(])(?:npm\s+run\s+typecheck|(?:npx\s+|(?:\.?\/)?node_modules\/(?:\.bin|@[\w/]+bin)\/)?(?:tsc|tsgo))(?=$|[\s;&|)])/m;
/**
 * Flags that drop tests from a run: node's filters, and strict-test-assert's --leave-out. A test dropped by a filter is
 * neither run nor counted as skipped; one left out by name is named in the verdict, but the gating run must still run it.
 */
export const TEST_FILTER = /--test-(?:skip-pattern|name-pattern|only|shard)\b|--leave-out\b|--changed\b/;
/** A test runner that turns a skip, a todo, an empty file or a zero-test run red: the kit's strict-test-assert, or
 *  siso-test (packages/testloop/exec.ts holds a skipped or todo test to red, cached or not). */
export const STRICT_RUNNER = /strict-test-assert|siso-test\.ts/;

/** The workflow lock. `testScript` is package.json's scripts.test (strictness may live there). */
export function checkWorkflow(file: string, text: string, testScript: string | null): Finding[] {
  const out: Finding[] = [];
  const lines = text.split('\n');
  const add = (rule: string, line: number, message: string, fix: string): void => { out.push(finding('workflow-lock', rule, file, line, message, fix)); };
  for (const [i, raw] of lines.entries()) {
    const l = raw.replace(/\s+#.*$/, '');
    const uses = /^\s*(?:-\s+)?uses:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(l);
    if (uses?.[1]) {
      const ref = uses[1];
      const local = ref.startsWith('./') || /^docker:\/\/[^@]+@sha256:[0-9a-f]{64}$/.test(ref);
      const at = ref.lastIndexOf('@');
      if (!local && (at < 0 || !PIN.test(ref.slice(at + 1)))) {
        add('workflow/unpinned-action', i + 1, `${ref} is not pinned to a commit SHA: a moved tag runs new code in CI.`, 'pin it: uses: owner/action@<40-hex commit> # vX.Y.Z (git ls-remote https://github.com/owner/action refs/tags/vX.Y.Z).');
      }
      if (ref.startsWith('actions/checkout@')) {
        let persist = false;
        for (let j = i + 1; j < lines.length && j < i + 8; j++) {
          const n = lines[j] ?? '';
          if (/^\s*-\s/.test(n)) break;
          if (/^\s*persist-credentials:\s*false\b/.test(n)) persist = true;
        }
        if (!persist) add('workflow/persist-credentials', i + 1, 'checkout leaves the token in .git/config for every later step.', 'add `with: persist-credentials: false` to the checkout step.');
      }
    }
    const nodeVersion = /^\s*node-version:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(l);
    if (nodeVersion?.[1] !== undefined && !/^\d+\.\d+\.\d+$/.test(nodeVersion[1])) {
      add('workflow/node-not-exact', i + 1, `node-version ${nodeVersion[1]} floats: CI and laptops can run different Node releases.`, 'pin the exact release, e.g. node-version: 22.23.5.');
    }
    if (/\bpull_request_target\b/.test(l)) add('workflow/pull-request-target', i + 1, 'pull_request_target runs fork code with the base repo\'s secrets.', 'use pull_request.');
  }
  if (/setup-node@/.test(text) && !/^\s*node-version:/m.test(text)) add('workflow/node-not-exact', 1, 'setup-node has no node-version.', 'pin node-version to an exact release.');
  const perm = lines.findIndex((l) => l.startsWith('permissions:'));
  if (perm < 0) add('workflow/permissions', 1, 'no top-level permissions: the token gets the repository default, often write.', 'add `permissions: contents: read` at the top.');
  else {
    const block = [lines[perm] ?? ''];
    for (let j = perm + 1; j < lines.length && /^\s+\S/.test(lines[j] ?? ''); j++) block.push(lines[j] ?? '');
    if (/write-all|:\s*write\b/.test(block.join('\n'))) add('workflow/permissions', perm + 1, 'the top-level token can write.', 'use `permissions: contents: read`; grant write per job only where needed.');
  }
  const jobs = workflowJobs(text);
  for (const job of jobs) {
    for (const field of [...job.fields, ...job.steps.flatMap((s) => s.fields)]) {
      if (field.key !== 'continue-on-error') continue;
      const value = scalar(field);
      if (value !== 'false') {
        add('workflow/swallowed-failure', field.line, `continue-on-error: ${value} can keep the job green when the step fails.`,
          'delete it; a red step must fail the job.');
      }
    }
  }
  const runs = jobs.flatMap((j) => j.runs);
  const has = (re: RegExp): boolean => runs.some((r) => re.test(r.text));
  if (!has(TEST_CMD)) add('workflow/missing-test', 1, 'no step runs `npm test`: the suite never runs in CI.', 'add `- run: npm test`.');
  if (!has(VERIFY_CMD)) add('workflow/missing-verify', 1, 'no step runs `npm run verify`.', 'add `- run: npm run verify`.');
  if (!has(TYPECHECK_CMD)) add('workflow/missing-typecheck', 1, 'no step typechecks: .ts and .tsx errors reach main.', 'add `- run: npm run typecheck`.');
  if (!has(/--verify-live\b|\bprove:verify-live\b/)) add('workflow/prove-live', 1, 'receipts are compared by hash only; a re-hashed receipt passes (the 154 ms forgery).', 'add `- run: npm run prove:verify-live` (prove-anti-forge.ts check --verify-live).');
  out.push(...npmInstallFindings(file, jobs));
  const strictScript = testScript !== null && STRICT_RUNNER.test(testScript);
  for (const r of runs) {
    if (TEST_CMD.test(r.text) && !strictScript && !STRICT_RUNNER.test(r.text)) {
      add('workflow/fail-on-skip', r.line, '`npm test` runs plain node --test: a skipped or todo test stays green.', 'make scripts.test run packages/teeth/strict-test-assert.ts.');
    }
    if (/(^|[^\w-])node\s+(?:[^\n]*\s)?--test\b/.test(r.text) && !STRICT_RUNNER.test(r.text)) {
      add('workflow/fail-on-skip', r.line, 'node --test runs directly: a skip stays green.', 'run it through packages/teeth/strict-test-assert.ts.');
    }
    if ((TEST_CMD.test(r.text) || /--test\b|strict-test-assert/.test(r.text)) && TEST_FILTER.test(r.text)) {
      add('workflow/test-filter', r.line, `\`${r.text.split('\n')[0] ?? ''}\` filters tests: a test left out is neither run nor counted as skipped.`, 'drop the filter; CI runs the whole suite.');
    }
    if (/\|\|\s*(?:true|:|exit\s+0|echo\b)|;\s*exit\s+0\b|^exit\s+0\b|\bset\s+\+e\b/m.test(r.text)) {
      add('workflow/swallowed-failure', r.line, `\`${r.text.split('\n')[0] ?? ''}\` hides a failing exit code.`, 'drop the `|| true`, `set +e` or bare `exit 0`; a red command must fail the step.');
    }
  }
  for (const j of jobs) {
    const cmds = j.runs.map((r) => uncommented(r.text));
    for (const r of j.runs) {
      const cmd = uncommented(r.text);
      if (!VERIFY_CMD.test(cmd) && !/\bsiso-kit\.ts\s+verify\b/.test(cmd)) continue;
      if (/--no-test\b/.test(cmd) && !cmds.some((t) => TEST_CMD.test(t))) {
        add('workflow/missing-test', r.line,
          `job ${j.name} passes --no-test to verify without \`npm test\` in the same job.`,
          'run `npm test` in the same job or drop --no-test.');
      }
      if (/--no-typecheck\b/.test(cmd) && !cmds.some((t) => TYPECHECK_CMD.test(t))) {
        add('workflow/missing-typecheck', r.line,
          `job ${j.name} passes --no-typecheck to verify without typecheck in the same job.`,
          'run `npm run typecheck` in the same job or drop --no-typecheck.');
      }
    }
  }
  return out;
}

/** A job step that runs ast-grep: verify, the sg script, the check runner, or ast-grep itself. */
const RUNS_AST_GREP = /\bnpm\s+run\s+(?:verify|sg|check:fast)\b|\bsiso-check\.ts\b|(?<![\w@/-])ast-grep\s+(?:scan|test)\b/;
const NPM_CI = /(?<![\w-])npm\s+ci\b[^\n;&|]*/g;
const NPM_INSTALL = /(?<![\w-])npm\s+(?:install|i|add|isntall)(?![\w-])([^\n;&|]*)/g;
/** Require locked installs without lifecycle scripts. Rebuild the pinned ast-grep binary explicitly. */
function npmInstallFindings(file: string, jobs: ReturnType<typeof workflowJobs>): Finding[] {
  const out: Finding[] = [];
  const add = (rule: string, line: number, message: string, fix: string): void => { out.push(finding('workflow-lock', rule, file, line, message, fix)); };
  const SAFE_CI = 'npm ci --ignore-scripts && npm rebuild @ast-grep/cli';
  for (const r of jobs.flatMap((j) => j.runs)) {
    const body = uncommented(r.text);
    for (const m of body.matchAll(NPM_INSTALL)) {
      const args = (m[1] ?? '').trim().split(/\s+/).filter(Boolean);
      const global = args.some((a) => a === '-g' || a === '--global');
      const pkgs = args.filter((a) => !a.startsWith('-'));
      if (!global || pkgs.length === 0 || !pkgs.every((p) => /^(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+$/.test(p))) {
        add(
          'workflow/npm-install',
          r.line,
          `\`${m[0].trim()}\` installs past the lockfile: CI can resolve versions no one reviewed.`,
          `use \`${SAFE_CI}\` (a global CLI may use npm install -g <pkg>@<x.y.z>).`,
        );
      }
    }
    for (const m of body.matchAll(NPM_CI)) {
      if (!/--ignore-scripts\b/.test(m[0])) {
        add('workflow/npm-ci-scripts', r.line, `\`${m[0].trim()}\` runs every dependency's install script on the runner.`, `use \`${SAFE_CI}\`.`);
      }
    }
  }
  for (const job of jobs) {
    const bodies = job.runs.map((r) => ({ line: r.line, text: uncommented(r.text) }));
    const ci = bodies.findIndex((b) => /(?<![\w-])npm\s+ci\b[^\n;&|]*--ignore-scripts/.test(b.text));
    if (ci < 0) continue;
    const sg = bodies.findIndex((b, i) => i >= ci && RUNS_AST_GREP.test(b.text));
    if (sg < 0) continue;
    if (!bodies.slice(0, sg + 1).some((b) => /\bnpm\s+rebuild\s+(?:[^\n;&|]*\s)?@ast-grep\/cli\b/.test(b.text))) {
      add(
        'workflow/ast-grep-unlinked',
        bodies[ci]?.line ?? job.line,
        `job ${job.name} installs with --ignore-scripts and then runs ast-grep, but never runs \`npm rebuild @ast-grep/cli\`: `
          + '.bin/ast-grep is an unlinked placeholder and fails with ENOEXEC.',
        `use \`${SAFE_CI}\`.`,
      );
    }
  }
  return out;
}

/** The simple commands of one shell line: quoted text masked, `#` comments dropped, split at list and subshell starts. */
function shellCommands(line: string): string[] {
  const masked = line.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""').replace(/(^|\s)#.*$/, '$1');
  return masked.split(/&&|\|\||\$\(|[;|&()`]/);
}

/**
 * `workflow/missing-script`: a `run:` step calls `npm run <name>` (without --if-present) for a script package.json lacks.
 * npm exits 1 on a missing script, so CI goes red for a reason no local check saw; a step in a skipped job would hide it.
 * Steps that pick another package (-w, --workspace, --prefix) or a dynamic name (${{ }}, $VAR) are not judged here.
 * Only `npm` in command position counts: comments and quoted text (`echo "npm run x"`, `echo npm run x`) are not calls.
 */
export function checkWorkflowScripts(file: string, text: string, scripts: ReadonlySet<string>): Finding[] {
  const out: Finding[] = [];
  for (const run of workflowJobs(text).flatMap((j) => j.runs)) {
    for (const [k, line] of run.text.split('\n').entries()) {
      for (const segment of shellCommands(line)) {
        const words = segment.trim().split(/\s+/);
        let at = 0;
        while (/^[A-Za-z_]\w*=/.test(words[at] ?? '') || (words[at] === 'env' && at === 0)) at++;
        if (words[at] !== 'npm' || (words[at + 1] !== 'run' && words[at + 1] !== 'run-script')) continue;
        const rest = words.slice(at + 2);
        const stop = rest.indexOf('--');
        const own = stop < 0 ? rest : rest.slice(0, stop);
        if (own.some((w) => w === '--if-present' || w === '-w' || w.startsWith('--workspace') || w.startsWith('--prefix'))) continue;
        // `npm run -- x` still runs x: the name is the first word that is not an option, before or after `--`.
        const name = rest.find((w) => !w.startsWith('-'));
        if (name === undefined || /[$`{}()'"]/.test(name) || scripts.has(name)) continue;
        out.push(finding('workflow-lock', 'workflow/missing-script', file, run.line + (run.text.includes('\n') ? k + 1 : 0),
          `CI runs "npm run ${name}", but package.json has no "${name}" script: the step fails with "Missing script".`,
          `add "${name}" to package.json scripts, fix the step's script name, or pass --if-present if it is optional.`));
      }
    }
  }
  return out;
}

export interface LintLock {
  readonly plugins: readonly string[];
  readonly categories: Readonly<Record<string, string>>;
  readonly options: { readonly denyWarnings: boolean; readonly reportUnusedDisableDirectives: string };
  readonly rules: readonly string[];
  readonly overridesMayTurnOff: readonly string[];
  /** Numeric size rules (max-depth, max-lines-per-function, complexity): the config's `max` may never exceed these. */
  readonly ceilings: Readonly<Record<string, number>>;
}

export function readLintLock(path = join(dirname(fileURLToPath(import.meta.url)), 'lint-lock.json')): LintLock {
  const v = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(v) || !isRecord(v['categories']) || !isRecord(v['options'])) throw new TypeError(`${path}: not a lint lock`);
  const categories: Record<string, string> = {};
  for (const [k, x] of Object.entries(v['categories'])) if (typeof x === 'string') categories[k] = x;
  const o = v['options'];
  const ceilings: Record<string, number> = {};
  if (isRecord(v['ceilings'])) for (const [k, x] of Object.entries(v['ceilings'])) if (typeof x === 'number') ceilings[k] = x;
  return {
    ceilings,
    plugins: strings(v['plugins']), categories, rules: strings(v['rules']), overridesMayTurnOff: strings(v['overridesMayTurnOff']),
    options: { denyWarnings: o['denyWarnings'] === true, reportUnusedDisableDirectives: typeof o['reportUnusedDisableDirectives'] === 'string' ? o['reportUnusedDisableDirectives'] : 'error' },
  };
}

const severityOf = (v: unknown): unknown => (Array.isArray(v) ? v[0] : v);
const isError = (v: unknown): boolean => { const s = severityOf(v); return s === 'error' || s === 'deny' || s === 2; };
const maxOf = (v: unknown): number | null => { const o: unknown = Array.isArray(v) ? v[1] : undefined; return isRecord(o) && typeof o['max'] === 'number' ? o['max'] : null; };
const isOff = (v: unknown): boolean => { const s = severityOf(v); return s === 'off' || s === 'allow' || s === 0; };
const isOffOrWarn = (v: unknown): boolean => { const s = severityOf(v); return s === 'off' || s === 'allow' || s === 'warn' || s === 0 || s === 1; };

/** The lint lock: every locked rule, category, option and plugin still at error in the oxlint config. */
export function checkLint(file: string, text: string, lock: LintLock): Finding[] {
  const out: Finding[] = [];
  const lines = text.split('\n');
  const lineOf = (needle: string): number => { const i = lines.findIndex((l) => l.includes(`"${needle}"`)); return i < 0 ? 1 : i + 1; };
  const add = (rule: string, line: number, message: string, fix: string): void => { out.push(finding('lint-lock', rule, file, line, message, fix)); };
  let cfg: unknown;
  try {
    cfg = parseJson(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    add('lint/unreadable', 1, `the oxlint config is not JSON: ${error.message}`, 'restore valid JSON; an unreadable config lints nothing.');
    return out;
  }
  if (!isRecord(cfg)) { add('lint/unreadable', 1, 'the oxlint config is not an object.', 'restore it from the kit.'); return out; }
  const rules = isRecord(cfg['rules']) ? cfg['rules'] : {};
  const categories = isRecord(cfg['categories']) ? cfg['categories'] : {};
  const options = isRecord(cfg['options']) ? cfg['options'] : {};
  const plugins = strings(cfg['plugins']);
  for (const p of lock.plugins) if (!plugins.includes(p)) add('lint/plugin-removed', lineOf('plugins'), `plugin ${p} was removed: every rule it carries is off.`, `put "${p}" back in plugins.`);
  for (const [c, want] of Object.entries(lock.categories)) {
    if (!isError(categories[c])) add('lint/category-lowered', lineOf(c), `category ${c} is ${JSON.stringify(categories[c] ?? 'unset')}, locked at ${want}.`, `set "${c}": "error".`);
  }
  if (lock.options.denyWarnings && options['denyWarnings'] !== true) add('lint/option-lowered', lineOf('denyWarnings'), 'denyWarnings is off: warnings no longer fail the run.', 'set options.denyWarnings to true.');
  if (!isError(options['reportUnusedDisableDirectives'])) add('lint/option-lowered', lineOf('reportUnusedDisableDirectives'), 'unused disable directives are no longer errors.', 'set options.reportUnusedDisableDirectives to "error".');
  for (const r of lock.rules) {
    if (!(r in rules)) add('lint/rule-removed', lineOf('rules'), `locked rule ${r} was removed from the config.`, `restore "${r}": "error" (lint-lock.json lists the locked set).`);
    else if (!isError(rules[r])) add('lint/rule-lowered', lineOf(r), `locked rule ${r} is ${JSON.stringify(severityOf(rules[r]))}, locked at error.`, `set "${r}" back to "error".`);
  }
  for (const [r, ceiling] of Object.entries(lock.ceilings ?? {})) {
    // A ceiling rule may be advisory (warn) but never missing or off: removing it lifts the ceiling entirely.
    const restore = `set "${r}" to ["warn", { "max": ${ceiling} }] or stricter.`;
    if (!(r in rules)) {
      if (!lock.rules.includes(r)) add('lint/rule-removed', lineOf('rules'), `ceiling rule ${r} was removed from the config.`, restore);
      continue;
    }
    if (isOff(rules[r]) && !lock.rules.includes(r)) {
      add('lint/rule-lowered', lineOf(r), `ceiling rule ${r} is ${JSON.stringify(severityOf(rules[r]))}: no size limit applies.`, restore);
      continue;
    }
    const max = maxOf(rules[r]);
    if (max === null || max > ceiling) add('lint/ceiling-raised', lineOf(r), `${r} allows ${max ?? 'any size'}, above its shrink-only ceiling ${ceiling}.`, `set "${r}" back to ["error", { "max": ${ceiling} }] or lower; split the function rather than raise the ceiling.`);
  }
  const overrides = Array.isArray(cfg['overrides']) ? cfg['overrides'] : [];
  for (const o of overrides) {
    if (!isRecord(o) || !isRecord(o['rules'])) continue;
    for (const [r, v] of Object.entries(o['rules'])) {
      if (lock.rules.includes(r) && isOffOrWarn(v) && !lock.overridesMayTurnOff.includes(r)) {
        add('lint/override-disables', lineOf(r), `an override turns locked rule ${r} ${JSON.stringify(severityOf(v))} for ${strings(o['files']).join(', ')}.`, 'remove the override; only the rules in lint-lock.json overridesMayTurnOff may be relaxed per path.');
      }
      const ceiling = lock.ceilings[r];
      if (ceiling === undefined || lock.rules.includes(r)) continue;
      const files = strings(o['files']).join(', ');
      if (isOff(v)) {
        add('lint/override-disables', lineOf(r), `an override turns ceiling rule ${r} off for ${files}.`,
          'remove the override; a ceiling rule is never relaxed per path.');
      }
      else if ((maxOf(v) ?? 0) > ceiling) {
        add('lint/ceiling-raised', lineOf(r), `an override lets ${r} reach ${maxOf(v) ?? 0} for ${files}, above its shrink-only ceiling ${ceiling}.`,
          'remove the override; split the function rather than raise the ceiling.');
      }
    }
  }
  return out;
}

interface Field {
  readonly key: string;
  readonly line: number;
  readonly indent: number;
  readonly head: string;
  readonly body: string[];
}

const escapes: Readonly<Record<string, string>> = {
  '0': '\0', a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
  N: '\u0085', _: '\u00a0', L: '\u2028', P: '\u2029',
};

function unquote(value: string): string {
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (!value.startsWith('"')) return value;
  return value.slice(1, -1).replace(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)/g, (_, code: string) => {
    if (code.length === 1) return escapes[code] ?? code;
    const point = Number.parseInt(code.slice(1), 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : '\ufffd';
  });
}

/** One block mapping. Only the first key's column can introduce siblings. Deeper lines belong to its value. */
function mapping(lines: readonly string[], offset = 0): Field[] {
  const fields: Field[] = [];
  let current: Field | undefined;
  for (const [i, raw] of lines.entries()) {
    const key = /^( *)('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[\w-]+)[ \t]*:(?:[ \t]+(.*)|$)/.exec(raw);
    const indent = key?.[1]?.length;
    if (key?.[2] !== undefined && indent !== undefined && (!current || indent === current.indent)) {
      current = { key: unquote(key[2]), line: offset + i + 1, indent, head: (key[3] ?? '').trimEnd(), body: [] };
      fields.push(current);
    } else current?.body.push(raw);
  }
  return fields;
}

/** YAML folds a single break to a space, and N blank lines to N breaks. More-indented lines keep both breaks. */
function fold(value: string): string {
  return value.replace(/^(\S.*)(\n+)(?=\S)/gm, (_, line: string, breaks: string) =>
    line + (breaks.length === 1 ? ' ' : breaks.slice(1)));
}

function scalar(field: Field): string {
  const { head, indent, body } = field;
  const block = /^([|>])([+-]?[1-9]?|[1-9][+-])(?:[ \t]+#.*)?$/.exec(head);
  const lines: string[] = [];
  const indicators = block?.[2] ?? '';
  let column = indent + Number(indicators.match(/\d/)?.[0] ?? 0);
  for (const raw of body) {
    if (raw.trim() === '') { lines.push(''); continue; }
    const spaces = raw.length - raw.trimStart().length;
    if (spaces <= indent) break;
    if (column === indent) column = spaces;
    if (block && spaces < column) break;
    lines.push(block ? raw.slice(column) : raw.trim());
  }
  if (block) {
    const text = lines.join('\n') + '\n';
    const value = block[1] === '>' ? fold(text) : text;
    if (indicators.includes('+')) return value;
    return value.replace(/\n+$/, indicators.includes('-') ? '' : '\n');
  }
  // Quoted flow scalars keep embedded hashes. Plain scalars end at a separated YAML comment.
  const value = [head, ...lines].join('\n').trim();
  const quoted = /^('(?:[^']|'')*'|"(?:[^"\\]|\\[\s\S])*")/.exec(value)?.[1];
  if (quoted) return unquote(fold(quoted.startsWith('"') ? quoted.replace(/\\\n/g, '') : quoted));
  return fold(value.replace(/(?:^|[ \t]+)#.*$/gm, '').trim());
}

const fieldValue = (fields: readonly Field[], key: string): string | null => {
  const field = fields.find((f) => f.key === key);
  return field ? scalar(field) : null;
};

interface Step { readonly line: number; readonly fields: readonly Field[]; readonly runs: readonly RunCommand[] }

/** Preserve the column of the first key, including extra spacing after a dash and a dash on its own line. */
function workflowSteps(steps: Field): Step[] {
  const items: { line: number; lines: string[] }[] = [];
  let dash: number | undefined;
  for (const [i, raw] of steps.body.entries()) {
    const item = /^( *)-(?=[ \t]|$)/.exec(raw);
    if (item) dash ??= item[1]?.length;
    if (item && item[1]?.length === dash) {
      items.push({ line: steps.line + i + 1, lines: [raw.replace('-', ' ')] });
    } else items.at(-1)?.lines.push(raw);
  }
  return items.map(({ line, lines }) => {
    const fields = mapping(lines, line - 1);
    const runs = fields.filter((f) => f.key === 'run').map((f) => ({ line: f.line, text: scalar(f) }));
    return { line, fields, runs };
  });
}

/** Walk jobs -> steps -> keys once so command and disabling-condition checks see the same scalars. */
export function workflowJobs(text: string) {
  const jobs = mapping(text.split(/\r?\n/)).find((f) => f.key === 'jobs');
  if (!jobs) return [];
  return mapping(jobs.body, jobs.line).map((job) => {
    const fields = mapping(job.body, job.line);
    const steps = fields.filter((f) => f.key === 'steps').flatMap(workflowSteps);
    return { name: job.key, line: job.line, body: job.body.join('\n'), fields, steps, runs: steps.flatMap((s) => s.runs) };
  });
}

export interface PlaneWorkflowOptions {
  /** Host tools bin/siso-check.ts fails closed on when they are absent (its missing() calls). */
  readonly hostTools: readonly string[];
  /** The repo holds a Quint spec the heavy job model-checks. */
  readonly quint: boolean;
  /** The repo has its own witness receipts (proof.features.json). */
  readonly proof: boolean;
  /** Pinned Quint definitions (PROPERTY_PINS): every --invariant and --temporal name must be one of them. */
  readonly pinned?: readonly string[];
  /** The temporal property the heavy job must check, exactly (re-audit #3: `--temporal=alwaysTrue` was green). */
  readonly temporal?: string | null;
  /** The ledger spec, whose `inv` the heavy job must prove to LEDGER_MODEL_DEPTH, not only sample with `quint run`. */
  readonly ledger?: string | null;
  /** Per spec, the pinned `<indInv>,<indInit>` that proves its inv at every depth, in place of its model-check depth. */
  readonly inductions?: Readonly<Record<string, string>>;
  /** The repo has the deploy rehearsal: some job must run its test. */
  readonly rehearsal?: boolean;
  /** The repo has siso-oss-check: CI must run it with the private deny list from a secret (--require-deny). */
  readonly ossDeny?: boolean;
  /** The repo has siso-formal: every job that model-checks must run its self-test before the first proof. */
  readonly formalSelfTest?: boolean;
}
/** The formal checker's adversarial self-test, as the whole of its step: no echo, `false &&`, `|| true` or wrapper. */
const FORMAL_SELF_TEST = /^node packages\/formal\/bin\/siso-formal\.ts self-test(?: --json)?$/;
/** The diff-scoped mutant floor in CI: a lower --threshold lets an unpinned change merge. */
const MIN_MUTANT_THRESHOLD = 80;
/** Paths a pull_request/push filter must keep: narrowing them (to docs/** say) means no check runs on code. */
const REQUIRED_TRIGGER_PATHS = ['**/*.ts', '**/*.json', '**/*.yml', '**/*.sh', '**/*.qnt', '.agents/**', '.claude/**', '.github/**'];
/** A step the release depends on; a step-level `if:` in front of one switches it off. */
const REQUIRED_STEP = /\bnpm\s+run\s+(?:verify|test(?::cold)?|locks|check:fast|typecheck|prove:verify-live)\b|quint\s+verify|quint-verify-gate\.ts|prove-core\.sh\b|prove-anti-forge\.ts\s+check\b|siso-(?:prove|flywheel-fresh|pass-k|check|ach-mutate|gates|dst-explore|every-test-runs|next-work)\.ts\b|\bnpm\s+run\s+greens\b|siso-diff-mutants|rehearsal\.test|siso-oss-check|siso-formal\.ts\s+self-test\b|case "\$ROUTER_STATE" in/;
/** The one required step that may ask for an event: only a pull request and the merge queue have a base to plan against. */
const PLAN_STEP = /siso-flywheel-fresh\.ts\s+plan\b/;
/** A draft is not on its way to main: its mutants wait until it is ready, and ready_for_review must then start a run. */
const QUEUED = /^on:\n  merge_group:$/m;
const NOT_A_DRAFT = "github.event_name == 'pull_request' && !github.event.pull_request.draft";
const READY_RUNS = /^  pull_request:\n    types: \[opened, synchronize, reopened, ready_for_review\](?: #.*)?$/m;
/** Every share of the mutants scored as one change, by the job nothing merges without. */
const SCORES_ALL = /siso-diff-mutants\.ts --merge [^\n]* --threshold (\d+(?:\.\d+)?)$/m;
/** A run block without its comment lines and trailing comments: a tool named in a comment installs nothing. */
const uncommented = (text: string): string => text.split('\n').filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s+#.*$/, '')).join('\n');
const MIN_MODEL_DEPTH = 12;
/** A model-check step: bare `quint verify`, or the gate that wraps it and accepts only its "[ok]" verdict. */
const MODEL_CHECK = /\bquint\s+verify\b|quint-verify-gate\.ts\b/;
/** The ledger's evict-then-reapply path, the edge noDoubleApply guards, is 7 steps (MAX_KEYS 2); 12 outlasts a CI job. */
const LEDGER_MODEL_DEPTH = 8;
const INSTALL = /\b(?:apt-get|apt|brew|curl|wget|go\s+install|npm\s+install|pip\s+install)\b/;
const word = (w: string): RegExp => new RegExp(`(?<![\\w-])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);

/** Every downloaded release is a fixed version whose archive is checked against a written sha256/sha512 (V04). */
function pinnedDownloads(file: string, runs: readonly RunCommand[]): Finding[] {
  const out: Finding[] = [];
  for (const r of runs) {
    const lines = uncommented(r.text).split('\n');
    for (const [k, l] of lines.entries()) {
      const at = r.line + (r.text.includes('\n') ? k + 1 : 0);
      if (/\/releases\/latest\b|\/latest\/download\b|[@/]latest(?![\w.-])/.test(l)) {
        out.push(finding('workflow-lock', 'workflow/unpinned-download', file, at, `\`${l.trim().slice(0, 90)}\` fetches "latest": CI runs whatever was released last.`, 'pin an exact release (vX.Y.Z) and its checksum.'));
      }
      const go = /\bgo\s+install\s+\S+@(\S+)/.exec(l);
      if (go !== null && !/^v\d+\.\d+\.\d+$/.test(go[1] ?? '')) out.push(finding('workflow-lock', 'workflow/unpinned-download', file, at, `go install at @${go[1] ?? ''}: not an exact module version.`, 'pin @vX.Y.Z (the Go checksum database then pins the code).'));
      const continued = l.endsWith('\\');
      const command = continued ? l.slice(0, -1) + (lines[k + 1] ?? '') : l;
      const dl = /\b(?:curl|wget)\b[^\n]*?\s-[A-Za-z]*[oO]\s+(\S+)\s+(https?:\/\/\S+)/.exec(command);
      if (dl === null) continue;
      const [, out1 = '', url = ''] = dl;
      if (/\/releases\/download\//.test(url) && !/\/releases\/download\/(?:[\w-]+\/)?v?\d+\.\d+\.\d+\//.test(url)) {
        out.push(finding('workflow-lock', 'workflow/unpinned-download', file, at, `${url} is not an exact release.`, 'download a fixed vX.Y.Z release.'));
      }
      const sum = new RegExp(`['"]?[0-9a-f]{64}(?:[0-9a-f]{64})?\\s+${out1.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*\\|\\s*sha(?:256|512)sum\\s+-c`);
      // Both architecture branches can write the same filename. A later branch cannot attest this download.
      if (!sum.test(lines[k + (continued ? 2 : 1)] ?? '')) {
        out.push(finding('workflow-lock', 'workflow/unchecked-download', file, at, `${out1} is unpacked without a written checksum: a swapped release asset runs in CI.`, `add \`echo '<sha256>  ${out1}' | sha256sum -c -\` right after the download.`));
      }
    }
  }
  return out;
}

/** `--shard X`: X is `${{ matrix.<key> }}` (its key) or a literal (no key). */
const SHARD = /--shard[= ](?:"?\$\{\{\s*matrix\.([\w-]+)\s*\}\}"?|(\S+))/;
/** The mutants alone take as many shares as the plan counted, by siso-diff-mutants.ts and from the commit they are measured from. Every share
 *  says how many there are, so `--merge` refuses a list that lost one, whatever stands here. */
const SHARES_BY_COUNT = 'shard: ${{ fromJSON(needs.plan.outputs.shares) }}';
const COUNTS_SHARES: readonly string[] = ['shares: ${{ steps.shares.outputs.shares }}', '- id: shares',
  'run: node bin/siso-diff-mutants.ts --shares --base "$MEASURED_FROM" --merge-base >> "$GITHUB_OUTPUT"',
  "MEASURED_FROM: ${{ github.event_name == 'merge_group' && steps.decide.outputs.base || 'HEAD^1' }}"];
/** A sharded step proves its share only: whole only when its job's matrix lists every 1/n..n/n, none excluded. */
function shardedSteps(file: string, jobs: ReturnType<typeof workflowJobs>): Finding[] {
  const out: Finding[] = [], has = (body: string, line: string): boolean => body.split('\n').some((l) => l.trim() === line);
  const plan = jobs.find((j) => j.name === 'plan')?.body ?? '', counted = COUNTS_SHARES.every((l) => has(plan, l));
  // The queue's job runs the measuring step of `mutants` by its YAML name: its own list of shares is read all the same.
  const lent = jobs.filter((j) => j.name === 'mutants').flatMap((j) => j.runs).filter((r) => r.text.includes('siso-diff-mutants.ts --base'));
  for (const j of jobs) {
    for (const r of has(j.body, '- *measure-share') ? [...j.runs, ...lent.map((x) => ({ ...x, line: j.line }))] : j.runs) {
      const m = SHARD.exec(uncommented(r.text));
      if (m === null) continue;
      const key = m[1], none = !/^\s+(?:include|exclude):/m.test(j.body);
      const list = key === undefined ? undefined : new RegExp(`^\\s+${key}:\\s*\\[([^\\]]*)\\]\\s*$`, 'm').exec(j.body)?.[1];
      if (/^(?:queue-)?mutants$/.test(j.name) && key === 'shard' && none && counted && has(j.body, SHARES_BY_COUNT)) continue;
      const got = list?.split(',').map((x) => x.trim().replace(/^(['"])(.*)\1$/, '$2')) ?? [];
      const whole = got.length > 0 && got.every((x, i) => x === `${i + 1}/${got.length}`) && none;
      if (!whole) {
        out.push(finding('workflow-lock', 'workflow/proof-shard', file, r.line, `job ${j.name} runs --shard ${key === undefined ? m[2] ?? '' : `matrix.${key} = [${got.join(', ')}]`}: a shard no job runs leaves its features unproven while CI is green.`,
          'pass --shard ${{ matrix.shard }} and list every shard inline in the job\'s strategy.matrix (shard: [1/n, ..., n/n]), with no include or exclude.'));
      }
    }
  }
  return out;
}

/** verify's CI clock: `npm run verify:ci`, `npm run verify -- --ci` or siso-check.ts --ci. */
const CI_CLOCK = /\bnpm\s+run\s+verify(?::ci\b|\s+--\s+(?:[^\n]*\s)?--ci\b)|siso-check\.ts\s+(?:[^\n]*\s)?--ci\b/;
/** The CI clock leaves the gold suites to a job that runs test:cold and the live re-proofs to some job's steps. */
function ciClock(file: string, jobs: ReturnType<typeof workflowJobs>): Finding[] {
  const all = jobs.flatMap((j) => j.runs.map((r) => uncommented(r.text)));
  const live = all.some((t) => /\bprove:verify-live\b/.test(t) || /prove-anti-forge\.ts\s+check\b[^\n]*\s--verify-live\b/.test(t));
  const cold = all.some((t) => TEST_CMD.test(t));
  const out: Finding[] = [];
  for (const j of jobs) {
    for (const r of j.runs) {
      const text = uncommented(r.text);
      if (!CI_CLOCK.test(text)) continue;
      if (text.includes('--certifying')) {
        out.push(finding('workflow-lock', 'workflow/ci-clock', file, r.line, 'verify passes removed --certifying flag.',
          'run `npm run verify:ci` with no --certifying flag.'));
      }
      const lost = [
        cold ? '' : 'no job runs test:cold, so the gold suites never run',
        live ? '' : 'no step proves the features live',
      ];
      if (!cold || !live) {
        const why = `verify's CI clock skips gold-suites and the proofs, but ${lost.filter(Boolean).join(' and ')}.`;
        out.push(finding('workflow-lock', 'workflow/ci-clock', file, r.line, why,
          'keep a job that runs `npm run test:cold` and one that runs prove:verify-live, or run `npm run verify`.'));
      }
    }
  }
  return out;
}

/** What the merge queue runs on the commit main then gets, and no pull request ran before it. */
const QUEUE_JOBS = ['tests', 'proofs', 'heavy', 'formal', 'cores', 'queue-mutants'] as const;
/** What `certified` reads besides the certify jobs. */
const GATING_JOBS = ['fast', 'plan', ...QUEUE_JOBS, 'mutants', 'tree-tests'] as const;
const CERTIFY_JOBS = [
  'certify-pass-k', 'certify-verify', 'certify-mutants', 'certify-audit', 'certify-assemble',
] as const;

/** This job's share of a mutant on every changed line: no cap, no chosen base. */
const MEASURES_ALL = /^node bin\/siso-diff-mutants\.ts --base "\$DIFF_BASE" --merge-base --direct --json --shard \$\{\{ matrix\.shard \}\} "\$\{opts\[@\]\}" > /m;
/** The queue measures with the same step, from the commit the plan named for all its shares. */
const QUEUE_BASE = /^ +DIFF_BASE: \$\{\{ needs\.plan\.outputs\.base \}\}$/m, QUEUE_MEASURES = /^ +- \*measure-share$/m;
/** A green run lands what stands before it, so it asks for the answer of each release among that, and whether the rule still stands. */
const ASKS_RELEASES = /^node bin\/siso-flywheel-fresh\.ts releases-ahead --shas "\$RELEASES_AHEAD" --rule "\$PLANNED_RULE" --group-ref "\$GROUP_REF"$/m;
const RELEASES_READ = /^ +RELEASES_AHEAD: \$\{\{ needs\.plan\.outputs\.releases_ahead \}\}\n +PLANNED_RULE: \$\{\{ needs\.plan\.outputs\.rule \}\}$/m;
const PROVES_SHARE = /^npm run prove:verify-live -- --jobs \d+ --shard \$\{\{ matrix\.shard \}\} --greens (.*)$/m;
const PROVES_ALL = (run: string): boolean => PROVES_SHARE.exec(run)?.[1] === '".siso/greens/proofs-${{ strategy.job-index }}.json" "${opts[@]}"';
const TESTS_ALL = /^npm run test:cold -- --shard \$\{\{ matrix\.shard \}\} --greens \.siso\/greens\/tests-\$\{\{ strategy\.job-index \}\}\.json$/m;
/** `proofs` leaves a verifier's first green to `tests`, so somebody must count the two: `certified`, for every change in the queue. */
const JOINS_GREENS = /^npm run greens -- \.siso\/greens$/m, IN_QUEUE = "github.event_name == 'merge_group'";
const PROVE_CHECK = /^node packages\/truth\/bin\/siso-prove\.ts --repo \. --check$/m;
/** A tag comes only after the certify artifact, then every feature receipt in it, was checked against this tree. */
const CHECKED_TAG = /siso-flywheel-fresh\.ts\s+verify-artifact\b[\s\S]*\nnode packages\/truth\/bin\/siso-prove\.ts --repo \. --check\n[\s\S]*\/git\/refs"/;
/** What `certified` does not take from the jobs themselves or does not refuse: a result written into its env, or one it
 *  never compares, lets a red job merge. */
function unreadVerdicts(body: string, verdict: string): string[] {
  const variable = (ref: string): string | undefined =>
    new RegExp(`^ +(\\w+): \\$\\{\\{ needs\\.${ref.replaceAll('.', '\\.')} \\}\\}$`, 'm').exec(body)?.[1];
  const jobs = [...GATING_JOBS, ...CERTIFY_JOBS].filter((job) => {
    const name = variable(`${job}.result`);
    return name === undefined || !(verdict.includes(`"$${name}" != success`) || verdict.includes(`"${job}:$${name}"`));
  });
  const decisions = [['plan.outputs.blocked', '"$PLAN_BLOCKED:$'], ['plan.outputs.certify', ':$PLAN_CERTIFY" in'],
    ['certify-assemble.outputs.state', 'case "$ROUTER_STATE" in'], ['plan.outputs.cores', 'case "$CORES_TOUCHED" in']] as const;
  return [...jobs, ...decisions.filter(([ref, use]) => variable(ref) === undefined || !verdict.includes(use)).map(([ref]) => ref)];
}

/** A job switched off (`if: false`, any job-level condition other than the event gates) or a required step behind `if:`. */
function disabledJobs(file: string, text: string, jobs: ReturnType<typeof workflowJobs>, fastName: string | null): Finding[] {
  const out: Finding[] = [];
  const certifying = "((github.event_name == 'workflow_dispatch' && inputs.certify)"
    + " || (github.event_name == 'merge_group' && needs.plan.outputs.certify == 'true'))";
  /** What each job outside the two event gates may ask, by name; the plan itself asks nothing. */
  const own = (name: string): string | null => {
    if (name === 'certified') return "always() && (github.event_name == 'pull_request' || github.event_name == 'merge_group')";
    if (name === 'tests') return "${{ github.event_name != 'push' && (github.event_name != 'merge_group' || needs.plan.outputs.certify != 'true') }}";
    if (name === 'queue-mutants') return "github.event_name == 'merge_group'";
    if (name === 'judge-seeds' || name === 'tree-list') return "github.event_name == 'schedule'";
    if (name === 'weekly-red') return "always() && github.event_name == 'schedule'";
    if (name === 'certify-assemble') return `\${{ !cancelled() && needs.plan.result == 'success' && ${certifying} }}`;
    return name.startsWith('certify-') ? `\${{ ${certifying} }}` : null;
  };
  const queued = QUEUED.test(text);
  /** Only where setting a draft ready starts a run may a draft's run leave something out. */
  const drafts = queued && READY_RUNS.test(text);
  for (const j of jobs) {
    const cond = fieldValue(j.fields, 'if');
    if (cond === null) continue;
    if (j.name !== 'queue-mutants' && QUEUE_JOBS.some((n) => n === j.name)) {
      // The merge queue checks the commit that main then gets; without a queue the push is the only check of it.
      const allowed = `${j.name === 'cores' ? "needs.plan.outputs.cores != '[]' && " : ''}github.event_name != 'push' && github.event_name != 'pull_request'`;
      if (queued && cond === allowed) continue;
      out.push(finding('workflow-lock', 'workflow/job-disabled', file, j.line,
        `job ${j.name} runs only \`if: ${cond}\`: some change reaches main without it.`,
        `drop the condition, or with a merge queue use \`if: ${allowed}\`.`));
      continue;
    }
    const mine = own(j.name);
    if (mine !== null) {
      if (cond !== mine) {
        out.push(finding('workflow-lock', 'workflow/job-disabled', file, j.line,
          `job ${j.name} runs only \`if: ${cond}\`: a constant or narrowed condition switches it off.`, `use \`if: ${mine}\`.`));
      }
      continue;
    }
    const forReview = j.name === 'mutants' || j.name === 'tree-tests', gating = j.name === fastName || forReview;
    const pr = gating ? "github.event_name == 'pull_request'" : "github.event_name != 'pull_request'";
    const queue = gating ? " || github.event_name == 'merge_group'" : " && github.event_name != 'merge_group'";
    const want = queued ? pr + queue : pr;
    if (cond !== want && !(drafts && forReview && cond === NOT_A_DRAFT)) {
      out.push(finding('workflow-lock', 'workflow/job-disabled', file, j.line, `job ${j.name} runs only \`if: ${cond}\`: a constant or narrowed condition switches the job off.`, `use \`if: ${want}\` or drop the condition.`));
    }
  }
  for (const step of jobs.flatMap((j) => j.steps)) {
    if (!step.runs.some((r) => REQUIRED_STEP.test(uncommented(r.text)))) continue;
    const cond = fieldValue(step.fields, 'if'), coe = fieldValue(step.fields, 'continue-on-error'), shell = fieldValue(step.fields, 'shell');
    const off = (message: string, fix: string): void => { out.push(finding('workflow-lock', 'workflow/job-disabled', file, step.line, message, fix)); };
    const planning = cond === "github.event_name == 'pull_request' || github.event_name == 'merge_group'" && step.runs.some((r) => PLAN_STEP.test(r.text));
    const last = (run: string): boolean => SCORES_ALL.test(run) || ASKS_RELEASES.test(run);
    const scoring = drafts && cond === 'github.event.pull_request.draft != true' && step.runs.some((r) => last(uncommented(r.text)));
    const joining = queued && cond === IN_QUEUE && step.runs.some((r) => JOINS_GREENS.test(uncommented(r.text)));
    if (cond !== null && cond !== '${{ !cancelled() }}' && !planning && !scoring && !joining) {
      off(`a required step runs only \`if: ${cond}\`.`, 'drop the step condition; a required step always runs in its job.');
    }
    if (coe !== null && coe !== 'false') {
      off(`a required step sets \`continue-on-error: ${coe}\`: its failure can leave the job green.`, 'drop continue-on-error from the step.');
    }
    if (shell !== null) off(`a required step runs under \`shell: ${shell}\`: a custom shell can run nothing and exit 0.`, 'drop shell: from the step; the default is bash -e.');
  }
  return out;
}

/** The pull_request and push triggers keep every code path (no paths-ignore, no narrowed paths list). */
function triggerPaths(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const lines = text.split('\n');
  const on = lines.findIndex((l) => /^on:\s*$/.test(l));
  if (on < 0) return out;
  let event: string | null = null;
  for (let i = on + 1; i < lines.length && !/^\S/.test(lines[i] ?? ''); i++) {
    const l = (lines[i] ?? '').replace(/\s+#.*$/, '');
    const ev = /^ {2}([\w-]+):/.exec(l);
    if (ev !== null) { event = ev[1] ?? null; continue; }
    if (event !== 'pull_request' && event !== 'push') continue;
    if (/^\s+paths-ignore:/.test(l)) out.push(finding('workflow-lock', 'workflow/paths-narrowed', file, i + 1, `${event} has paths-ignore: a change to an ignored path runs no check.`, 'drop paths-ignore.'));
    const p = /^\s+paths:\s*(.*)$/.exec(l);
    if (p === null) continue;
    let items = [...(p[1] ?? '').matchAll(/['"]([^'"]+)['"]|([^\s,[\]'"]+)/g)].map((x) => x[1] ?? x[2] ?? '');
    if ((p[1] ?? '').trim() === '') {
      items = [];
      for (let k = i + 1; k < lines.length && /^\s+-\s/.test(lines[k] ?? ''); k++) items.push((lines[k] ?? '').replace(/^\s+-\s+/, '').replace(/^['"]|['"]\s*$/g, '').trim());
    }
    const missing = REQUIRED_TRIGGER_PATHS.filter((x) => !items.includes(x));
    if (missing.length > 0) out.push(finding('workflow-lock', 'workflow/paths-narrowed', file, i + 1, `${event} paths leave out ${missing.join(', ')}: a change there runs no check.`, `keep ${REQUIRED_TRIGGER_PATHS.join(', ')} in the paths list.`));
  }
  return out;
}

/** Enforce the host toolchain, PR checks and formal verification depth on the kernel workflow. */
export function checkPlaneWorkflow(file: string, text: string, o: PlaneWorkflowOptions): Finding[] {
  const out: Finding[] = [];
  const add = (rule: string, line: number, message: string, fix: string): void => { out.push(finding('workflow-lock', rule, file, line, message, fix)); };
  const jobs = workflowJobs(text);
  const verifyJob = jobs.find((j) => j.runs.some((r) => /\bnpm\s+run\s+verify\b/.test(r.text)));
  if (verifyJob) {
    const at = verifyJob.runs.findIndex((r) => /\bnpm\s+run\s+verify\b/.test(r.text));
    const before = verifyJob.runs.slice(0, at).map((r) => uncommented(r.text)).filter((s) => INSTALL.test(s));
    for (const t of o.hostTools) {
      if (!before.some((s) => s.split('\n').some((l) => word(t).test(l) && (INSTALL.test(l) || /\btar\s+-x|\bunzip\b|sha(?:256|512)sum\s+-c/.test(l))))) add('workflow/tool-not-installed', verifyJob.line, `job ${verifyJob.name} runs \`npm run verify\`, which fails closed without ${t}, but no step before it installs ${t}: the first CI run is red.`, `add an install step for a pinned ${t} release (download, sha256sum -c, onto $GITHUB_PATH) before npm run verify.`);
    }
  }
  const fast = jobs.find((j) => /github\.event_name\s*==\s*'pull_request'/.test(fieldValue(j.fields, 'if') ?? '')) ?? jobs.find((j) => j.name === 'fast');
  if (!fast) add('workflow/fast-job', 1, 'no job runs on pull requests: a change reaches main with no check.', 'add a `fast` job with `if: github.event_name == \'pull_request\'`.');
  else {
    const has = (re: RegExp): boolean => fast.runs.some((r) => re.test(r.text));
    if (!has(/\bnpm\s+run\s+locks\b|siso-locks\.ts\b/)) add('workflow/fast-job', fast.line, `job ${fast.name} does not run the locks: a pull request can weaken a gate.`, 'add `npm run locks` to the pull-request job.');
  }
  const ran = (name: string): string => jobs.filter((j) => j.name === name).flatMap((j) => j.runs.map((r) => uncommented(r.text))).join('\n');
  const bar = SCORES_ALL.exec(ran('certified'))?.[1];
  const scoring = jobs.find((j) => j.name === 'certified')?.line ?? fast?.line ?? 1;
  const inQueue = jobs.find((j) => j.name === 'queue-mutants')?.body ?? '';
  const queueMeasures = !QUEUED.test(text) || (QUEUE_BASE.test(inQueue) && QUEUE_MEASURES.test(inQueue));
  if (!MEASURES_ALL.test(ran('mutants')) || !queueMeasures || bar === undefined) {
    add('workflow/fast-job', scoring, 'a pull request measures no mutants of its change, or scores no share of them: a changed line no test pins merges.',
      'run `siso-diff-mutants.ts --base "$DIFF_BASE" --merge-base --direct --json --shard ${{ matrix.shard }}` in `mutants` and `--merge <shares> --threshold 80` in `certified`.');
  } else if (Number(bar) < MIN_MUTANT_THRESHOLD) {
    add('workflow/mutant-threshold', scoring, `the mutants are scored at --threshold ${bar}: below ${MIN_MUTANT_THRESHOLD} a change no test pins merges.`, `set --threshold ${MIN_MUTANT_THRESHOLD} (or higher).`);
  }
  const hasQueue = /^on:\n  merge_group:$/m.test(text);
  if (hasQueue) {
    const plan = jobs.find((j) => j.name === 'plan');
    if (!plan || !plan.runs.some((r) => PLAN_STEP.test(uncommented(r.text)))) {
      add('workflow/certify-gate', plan?.line ?? 1, 'merge_group has no plan job running siso-flywheel-fresh.ts plan.',
        'add a `plan` job running `node bin/siso-flywheel-fresh.ts plan --repo . --base "$DIFF_BASE"`.');
    }
    if (!jobs.some((j) => j.name === 'proofs' && j.runs.some((r) => PROVES_ALL(uncommented(r.text))))) {
      add('workflow/certify-gate', plan?.line ?? 1, 'a change can merge with a feature unproven.',
        'add a `proofs` job that runs `npm run prove:verify-live -- --jobs 4 --shard ${{ matrix.shard }} --greens <its file>`, nothing narrower.');
    }
    if (!TESTS_ALL.test(ran('tests'))) {
      add('workflow/certify-gate', plan?.line ?? 1, 'a change can merge with a test nobody ran.',
        'add a `tests` job whose matrix runs `npm run test:cold -- --shard ${{ matrix.shard }} --greens <its file>`, nothing narrower.');
    }
    const assemble = jobs.find((j) => j.name === 'certify-assemble');
    if (!assemble || !assemble.runs.some((r) => /siso-flywheel-fresh\.ts\s+record\b/.test(uncommented(r.text)))) {
      add('workflow/certify-gate', assemble?.line ?? 1, 'certify-assemble does not write the RUN record via siso-flywheel-fresh.ts record.',
        'run `node bin/siso-flywheel-fresh.ts record` in certify-assemble.');
    }
    if (!assemble || !assemble.runs.some((r) => PROVE_CHECK.test(uncommented(r.text)))) {
      add('workflow/certify-gate', assemble?.line ?? 1, 'certify-assemble does not check that every feature has a receipt for this tree.',
        'run `node packages/truth/bin/siso-prove.ts --repo . --check` in certify-assemble.');
    }
    const certified = jobs.find((j) => j.name === 'certified');
    const needs = certified ? fieldValue(certified.fields, 'needs') ?? '' : '';
    const waits = needs.split(/[[\],\s]+/); // whole names: `certify-mutants` is not `mutants`
    const missNeeds = [...GATING_JOBS, ...CERTIFY_JOBS].filter((n) => !waits.includes(n));
    const verdict = certified ? certified.runs.map((r) => uncommented(r.text)).join('\n') : '';
    const unread = certified ? unreadVerdicts(certified.body, verdict) : [];
    if (!ASKS_RELEASES.test(verdict) || !RELEASES_READ.test(certified?.body ?? '')) unread.push('plan.outputs.releases_ahead');
      if (!JOINS_GREENS.test(verdict)) unread.push('a feature that was green only once');
    if (!certified || missNeeds.length > 0 || unread.length > 0) {
      const why = !certified ? 'no `certified` job reports on pull_request and merge_group.'
        : missNeeds.length > 0 ? `job certified is missing needs: ${missNeeds.join(', ')}.`
        : `job certified never fails on ${unread.join(', ')}.`;
      add('workflow/certify-gate', certified?.line ?? 1, why,
        'add `certified` needing each of those jobs and every certify-* job, failing on any non-success result or blocked router state.');
    }
    const tag = jobs.find((j) => j.name === 'tag');
    if (!tag || !/actions:\s*read\b/.test(tag.body) || !tag.runs.some((r) => CHECKED_TAG.test(uncommented(r.text)))) {
      add('workflow/certify-gate', tag?.line ?? 1, 'tag job must hold actions: read and check the certify artifact and its feature receipts before it tags.',
        'grant `actions: read`; run `siso-flywheel-fresh.ts verify-artifact`, then `siso-prove.ts --repo . --check`, then create the tag.');
    }
  }
  const runs = jobs.flatMap((j) => j.runs);
  if (o.quint) {
    const verifies = runs.filter((r) => MODEL_CHECK.test(r.text));
    for (const r of verifies.filter((v) => !/quint-verify-gate\.ts\b[^\n]*--require-proof\b/.test(uncommented(v.text)))) {
      add('workflow/model-check-unchecked', r.line, 'a bare quint verify can exit 0 with no verdict (its temporal y/N prompt on a closed stdin did).',
        'run it as `node packages/formal/quint-verify-gate.ts <spec> --invariant=<name> --max-steps=<n> --require-proof`.');
    }
    if (!verifies.some((r) => /--invariant[= ]\S+/.test(r.text))) add('workflow/model-check', 1, 'no `quint verify --invariant` step: the spec\'s safety invariant is never model-checked.', 'add `npx quint verify --main=<module> --invariant=inv --max-steps=12 <spec>` to the heavy job.');
    for (const j of jobs) {
      const at = j.runs.findIndex((r) => MODEL_CHECK.test(r.text));
      if (at >= 0 && !j.runs.slice(0, at).some((r) => /JAVA_HOME_21_X64\}?\/bin"?\s*>>\s*"?\$\{?GITHUB_PATH/.test(uncommented(r.text)))) {
        add('workflow/model-check-jdk', j.runs[at]?.line ?? j.line, `job ${j.name} runs quint verify with the runner's default java (17) on PATH: Apalache needs 21.`,
          'add `- run: echo "$JAVA_HOME_21_X64/bin" >> "$GITHUB_PATH"` before the first quint verify step.');
      }
      if (o.formalSelfTest && at >= 0 && !j.runs.slice(0, at).some((r) => FORMAL_SELF_TEST.test(uncommented(r.text).trim()))) {
        add('workflow/formal-self-test', j.runs[at]?.line ?? j.line,
          `job ${j.name} model-checks before siso-formal's self-test: a checker whose skip or zero-target refusal stopped biting is still trusted.`,
          'add `- run: node packages/formal/bin/siso-formal.ts self-test --json` before the first quint verify step.');
      }
    }
    const pinned = o.pinned ?? [];
    for (const r of verifies) {
      for (const m of r.text.matchAll(/--(invariant|temporal)[= ](\S+)/g)) {
        const name = m[2] ?? '';
        if (pinned.length > 0 && !pinned.includes(name)) add('workflow/model-check-property', r.line, `quint verify checks --${m[1] ?? ''}=${name}, which is not a pinned property: any tautology can stand in.`, `check a property PROPERTY_PINS holds (${pinned.join(', ')}).`);
      }
      const depth = /--max-steps[= ](\d+)/.exec(r.text), ledger = o.ledger ? r.text.includes(o.ledger) : false;
      const ind = /--inductive[= ](\S+)/.exec(r.text)?.[1];
      const pinnedInd = Object.entries(o.inductions ?? {}).find(([spec]) => r.text.includes(spec))?.[1];
      if (ind !== undefined && ind !== pinnedInd) {
        add('workflow/model-check-property', r.line,
          `quint verify proves by induction from ${ind}, not its spec's pinned ${pinnedInd ?? 'induction (none)'}: an unpinned indInit can build no state.`,
          `prove it with --inductive=${pinnedInd ?? '<pinned>'}, or bound the check with --max-steps.`);
      }
      const [min, what] = ledger ? [LEDGER_MODEL_DEPTH, "ledger's evict-then-reapply"] : [MIN_MODEL_DEPTH, "release machine's rollback"];
      if (ind === undefined && (depth === null || Number(depth[1]) < min)) {
        add('workflow/model-check-depth', r.line, `quint verify runs at depth ${depth?.[1] ?? 'default'}: below ${min} the ${what} paths are never reached.`,
          `set --max-steps=${min} (or deeper).`);
      }
    }
    if (o.ledger && !verifies.some((r) => r.text.includes(o.ledger ?? '') && /--invariant[= ]inv(?!\S)/.test(r.text))) {
      add('workflow/model-check', 1, `no quint verify step proves ${o.ledger}'s inv: the ledger is only sampled by quint run.`,
        `add \`npx quint verify --main=idempotency_ledger --invariant=inv --max-steps=${LEDGER_MODEL_DEPTH} ${o.ledger}\` to a job.`);
    }
    if (o.temporal && !verifies.some((r) => new RegExp(`--temporal[= ]${o.temporal ?? ''}(?!\\S)`).test(r.text))) {
      add('workflow/model-check-property', 1, `no quint verify step checks --temporal=${o.temporal}: the liveness property is checked by nothing.`, `add \`npx quint verify --temporal=${o.temporal} --max-steps=${MIN_MODEL_DEPTH}\` to the heavy job.`);
    }
  }
  out.push(...pinnedDownloads(file, runs), ...disabledJobs(file, text, jobs, fast?.name ?? null), ...triggerPaths(file, text), ...shardedSteps(file, jobs));
  out.push(...ciClock(file, jobs));
  if (o.rehearsal && !runs.some((r) => /(?:strict-test-assert|siso-test)\.ts\b[^\n]*packages\/deploy\/rehearsal\.test\.ts/.test(uncommented(r.text)))) {
    add('workflow/rehearsal-step', 1, 'no step runs packages/deploy/rehearsal.test.ts: the real deploy rehearsal never runs in CI.', 'add `node packages/teeth/strict-test-assert.ts -- packages/deploy/rehearsal.test.ts` to the rehearsal job.');
  }
  if (o.ossDeny && !(runs.some((r) => /SISO_OSS_DENY_FILE=/.test(r.text) && /siso-oss-check\.ts\b[^\n]*--require-deny\b/.test(uncommented(r.text))) && /\$\{\{\s*secrets\.SISO_OSS_DENY\s*\}\}/.test(text))) {
    add('workflow/oss-deny', 1, 'no step runs siso-oss-check with the private deny list (SISO_OSS_DENY_FILE from secrets.SISO_OSS_DENY, --require-deny): a private name reaches the public repo.', 'add the oss-deny step: write secrets.SISO_OSS_DENY to a file, run SISO_OSS_DENY_FILE=<file> node bin/siso-oss-check.ts --require-deny .');
  }
  if (o.proof && !runs.some((r) => /prove-anti-forge\.ts\s+check\b/.test(r.text) && /--verify-live\b/.test(r.text) && /--require-signature\b/.test(r.text))) {
    add('workflow/proof-signature', 1, 'no step re-proves the witness receipts live under the CI-held key: a forged receipt is only caught locally.', 'add `node packages/teeth/prove-anti-forge.ts check --repo . --verify-live --require-signature` with SISO_PROOF_KEY from secrets.');
  }
  return out;
}
