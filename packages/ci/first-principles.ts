// `siso ci reason`: 24 questions about why a repository's CI is slow, each with what was found, the fix and what keeps the fix honest.
// It only reads text: it runs no test, starts no process and calls no network. `ci-bench` and `--scan-suite` measure and count; this one
// asks first whether the work has to exist at all. A static reading cannot prove a cost, so a finding is a question with a place in a file,
// and `multiplier` is a rough size of the change such a fix can make to that one step, not a measurement of this repository.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { blank, lexJs, walk } from '../scan/scan.api.ts';

export const CI_REASON_SCHEMA = 'siso.ci-reason/1';
export type Lens = 'delete' | 'skip' | 'parallelize' | 'native';
const LENSES: Readonly<Record<Lens, string>> = {
  delete: 'Delete and question the requirement',
  skip: 'Skip work before speeding it up',
  parallelize: 'Parallelize and reuse warm processes',
  native: 'Native hot paths and the agent loop',
};
export interface Evidence {
  readonly file: string;
  readonly line: number;
  readonly what: string;
}
export interface Reason {
  readonly id: string;
  readonly key: string;
  readonly lens: Lens;
  readonly question: string;
  /** Rough size of the change to that step. Never measured here. */ readonly multiplier: number;
  /** What to reach for. `external` marks what this kit does not ship. */ readonly primitive: string;
  readonly fix: string;
  readonly command: string;
  readonly guard: string;
}
export interface ReasonFinding extends Reason {
  readonly evidence: readonly Evidence[];
  readonly evidenceCount: number;
}
export interface ReasonReport {
  readonly schema: typeof CI_REASON_SCHEMA;
  readonly repo: string;
  readonly files: number;
  readonly ms: number;
  readonly basis: 'static-estimate';
  /** Text files too large to read. They were not judged. */ readonly unread: readonly string[];
  readonly checks: number;
  readonly findings: readonly ReasonFinding[];
  /** Nothing found: either in order, or the repository has no such part. */ readonly clear: readonly string[];
}

interface Command {
  readonly line: number;
  readonly text: string;
}
interface Job {
  readonly name: string;
  readonly line: number;
  readonly text: string;
  readonly gate: string;
  readonly runs: readonly Command[];
}
interface Workflow {
  readonly path: string;
  readonly text: string;
  readonly events: ReadonlyMap<string, string>;
  readonly jobs: readonly Job[];
}
interface Source {
  readonly path: string;
  readonly raw: string;
  /** Without comments. */ readonly bare: string;
  /** Without literals too. */ readonly code: string;
}

const MAX_BYTES = 2 << 20,
  SAMPLES = 5;
const SKIP = /(?:^|\/)(?:node_modules|dist|vendor|third[_-]party|fixtures?|\.out|target)\//;
const TEST = /(?:[._](?:test|spec|e2e|cy)\.[cm]?[jt]sx?|(?:^|\/)test_[^/]+\.py|_test\.(?:py|go))$/;
const JS = /\.[cm]?[jt]sx?$/;
/** Any of these patterns. */
const oneOf = (...patterns: readonly RegExp[]): RegExp => new RegExp(patterns.map(pattern => pattern.source).join('|'));
const RUNS_TESTS = oneOf(
  /\b(?:vitest|jest|mocha|playwright test|cypress run|pytest|unittest|siso-test|cargo (?:nextest|test)|go test)\b/,
  /\bnode\b[^\n;&|]*\s--test\b/,
);
/** A run of the whole suite of an interpreted language: it names no single test file, and Rust and Go spread their tests themselves. */
const WHOLE_SUITE = /\b(?:vitest|jest|mocha|pytest|unittest)\b|\bnode\b[^\n;&|]*\s--test\b/;
const NAMES_A_FILE = /(?:[\w)}]\.(?:test|spec)\.[cm]?[jt]sx?|\btest_\w+\.py)\b/;
const lineOf = (text: string, at: number): number => {
  let line = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) line += 1;
  return line;
};
const indentOf = (line: string): number => line.length - line.trimStart().length;
/** Lines that are only a comment become empty, so line numbers stay. */
const noHashLines = (text: string): string => text.replace(/^[ \t]*#(?!!).*$/gm, '');

/** The lines below `lines[at]` that are indented deeper than `indent`. */
function blockEnd(lines: readonly string[], at: number, indent: number): number {
  let end = at + 1;
  while (end < lines.length && ((lines[end] ?? '').trim() === '' || indentOf(lines[end] ?? '') > indent)) end += 1;
  return end;
}

function runsIn(lines: readonly string[], from: number): Command[] {
  const runs: Command[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*(?:-\s+)?)run:\s*(.*)$/.exec(lines[i] ?? '');
    if (!m) continue;
    const first = m[2] ?? '';
    if (!/^[|>]/.test(first)) {
      runs.push({ line: from + i, text: first });
      continue;
    }
    const end = blockEnd(lines, i, (m[1] ?? '').length);
    for (let j = i + 1; j < end; j++) if ((lines[j] ?? '').trim() !== '') runs.push({ line: from + j, text: (lines[j] ?? '').trim() });
    i = end - 1;
  }
  return runs;
}

export function readWorkflow(path: string, raw: string): Workflow {
  const text = noHashLines(raw),
    lines = text.split(/\r?\n/),
    events = new Map<string, string>(),
    jobs: Job[] = [];
  const top = (key: RegExp): number => lines.findIndex(line => key.test(line));
  const on = top(/^(?:on|"on"|'on'):/);
  if (on >= 0) {
    const inline = (lines[on] ?? '').replace(/^[^:]+:/, '').replace(/#.*$/, '');
    for (const name of inline.match(/[a-z_]+/g) ?? []) events.set(name, '');
    const end = blockEnd(lines, on, 0),
      indent = indentOf(lines.slice(on + 1, end).find(line => line.trim() !== '') ?? '');
    for (let i = on + 1; i < end; i++) {
      const name = /^\s*(?:-\s*)?([a-z_]+)\s*(?::|$)/.exec((lines[i] ?? '').replace(/#.*$/, ''))?.[1];
      if (name !== undefined && indentOf(lines[i] ?? '') === indent) events.set(name, lines.slice(i, blockEnd(lines, i, indent)).join('\n'));
    }
  }
  const at = top(/^jobs:/);
  if (at < 0) return { path, text, events, jobs };
  const end = blockEnd(lines, at, 0),
    indent = indentOf(lines.slice(at + 1, end).find(line => line.trim() !== '') ?? '');
  for (let i = at + 1; i < end; i++) {
    const name = /^\s*["']?([\w-]+)["']?:/.exec(lines[i] ?? '')?.[1];
    if (name === undefined || indentOf(lines[i] ?? '') !== indent) continue;
    const stop = blockEnd(lines, i, indent),
      body = lines.slice(i, stop);
    const own = Math.min(
      ...body
        .slice(1)
        .filter(line => line.trim() !== '')
        .map(indentOf),
    );
    const ifAt = body.findIndex(line => indentOf(line) === own && /^\s*if:/.test(line));
    const gate = ifAt < 0 ? '' : body.slice(ifAt, blockEnd(body, ifAt, own)).join(' ');
    jobs.push({ name, line: i + 1, text: body.join('\n'), gate, runs: runsIn(body, i + 1) });
    i = stop - 1;
  }
  return { path, text, events, jobs };
}

/** What the questions look at. Each file is read once, and lexed only when a question needs code and not text. */
class Repo {
  readonly files: readonly string[];
  readonly unread: string[] = [];
  readonly workflows: readonly Workflow[];
  readonly scripts: Readonly<Record<string, string>>;
  readonly scriptsText: string;
  readonly tests: readonly string[];
  readonly contract: Readonly<Record<string, unknown>> | null;
  /** Native tools that are on this machine already, by name. */ readonly hydrated: readonly string[];
  #browser: readonly string[] | undefined;
  readonly #root: string;
  readonly #texts = new Map<string, string>();
  readonly #sources = new Map<string, Source>();

  constructor(root: string, hydrated: readonly string[]) {
    this.#root = root;
    this.hydrated = hydrated;
    this.files = walk(root).filter(path => !SKIP.test(path));
    this.workflows = this.files.filter(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)).map(path => readWorkflow(path, this.text(path)));
    const scripts = this.json('package.json')?.['scripts'];
    this.scripts = Object.fromEntries(Object.entries(isRecord(scripts) ? scripts : {}).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v]] : [])));
    this.scriptsText = Object.values(this.scripts).join('\n');
    this.tests = this.files.filter(path => TEST.test(path));
    this.contract = this.json('bedrock-ci.json');
  }
  text(path: string): string {
    const known = this.#texts.get(path);
    if (known !== undefined) return known;
    const file = join(this.#root, path),
      size = statSync(file, { throwIfNoEntry: false })?.size;
    if (size !== undefined && size > MAX_BYTES) this.unread.push(path);
    const text = size === undefined || size > MAX_BYTES ? '' : readFileSync(file, 'utf8');
    this.#texts.set(path, text);
    return text;
  }
  json(path: string): Record<string, unknown> | null {
    try {
      const value = parseJson(this.text(path));
      return isRecord(value) ? value : null;
    } catch {
      return null;
    }
  }
  source(path: string): Source {
    const known = this.#sources.get(path);
    if (known) return known;
    const raw = this.text(path);
    let bare: string, code: string;
    if (!JS.test(path)) bare = code = noHashLines(raw);
    else {
      const lexed = lexJs(raw, path.endsWith('x'));
      const parts: string[] = [];
      let from = 0;
      for (let i = 0; i < lexed.comments.length; i += 2) {
        const [start = 0, end = 0] = lexed.comments.slice(i, i + 2);
        parts.push(raw.slice(from, start), blank(raw.slice(start, end)));
        from = end;
      }
      bare = parts.join('') + raw.slice(from);
      code = lexed.code;
    }
    const source = { path, raw, bare, code };
    this.#sources.set(path, source);
    return source;
  }
  /** Where `rx` matches in code: not in a comment, and not started inside a string. The pattern itself may read a string's text. */
  hits(path: string, rx: RegExp): number[] {
    if (!rx.test(this.text(path))) return [];
    const { bare, code } = this.source(path);
    return [...bare.matchAll(new RegExp(rx.source, `${rx.flags.replace('g', '')}g`))].flatMap(m =>
      code[m.index] === bare[m.index] ? [lineOf(bare, m.index)] : [],
    );
  }
  /** One place for each file that matches. */
  firstIn(paths: readonly string[], rx: RegExp, what: string): Evidence[] {
    return paths.flatMap(file => {
      const [line] = this.hits(file, rx);
      return line === undefined ? [] : [{ file, line, what }];
    });
  }
  get browserTests(): readonly string[] {
    return (this.#browser ??= browserTests(this));
  }
  /** A command with the package scripts it calls written out. */
  expand(command: string, seen: ReadonlySet<string> = new Set()): string {
    const called = [...command.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:--?[\w-]+\s+)*([\w:.-]+)/g)].map(m => m[1] ?? '');
    return [
      command,
      ...called.flatMap(name => {
        const script = Object.hasOwn(this.scripts, name) && !seen.has(name) ? this.scripts[name] : undefined;
        return script === undefined ? [] : [this.expand(script, new Set([...seen, name]))];
      }),
    ].join('\n');
  }
  scriptLine(name: string): number {
    const at = this.text('package.json').indexOf(`${JSON.stringify(name)}:`);
    return at < 0 ? 1 : lineOf(this.text('package.json'), at);
  }
  /** The first command of a job that matches, scripts written out. */
  command(flow: Workflow, job: Job, rx: RegExp, what: string): Evidence[] {
    const run = job.runs.find(({ text }) => rx.test(this.expand(text)));
    return run ? [{ file: flow.path, line: run.line, what: `job ${job.name}: ${what}` }] : [];
  }
  /** The first command of a job that runs the whole suite. */
  suite(flow: Workflow, job: Job, what: string): Evidence[] {
    const run = job.runs.find(({ text }) => {
      const full = this.expand(text);
      return WHOLE_SUITE.test(full) && !NAMES_A_FILE.test(full);
    });
    return run ? [{ file: flow.path, line: run.line, what: `job ${job.name}: ${what}` }] : [];
  }
  /** Workflows, package scripts and shell scripts: where a repository says which tool it runs. */
  uses(rx: RegExp): boolean {
    return rx.test(this.scriptsText) || rx.test(this.text('bedrock-ci.json')) || this.workflows.some(({ text }) => rx.test(text));
  }
}

const onPr = (flow: Workflow): boolean => flow.events.has('pull_request') || flow.events.has('merge_group');
const pathFiltered = (flow: Workflow): boolean => /^\s+paths(?:-ignore)?:/m.test(flow.events.get('pull_request') ?? '');
const CACHED = /actions\/cache|cache-hit|\bcache:\s*['"]?(?!false)\w|rust-cache|sccache|cache-from|enable-cache|restore-cache/;
const REUSED = /\b(?:siso-test|siso-ci|siso-check|turbo|bazel|passport|proof|verdict)\b|\bnx (?:affected|run-many)|--changed|--only-changed|--last-failed/;
const BROWSER = /playwright|puppeteer|chromium|webdriver|cypress/i;
const BROWSER_IMPORT = /\b(?:from|require\(|import)\s*\(?['"][^'"\n]*(?:playwright|puppeteer|webdriver|cypress)/;
const browserTests = (repo: Repo): string[] =>
  repo.files.filter(
    path =>
      (TEST.test(path) || /(?:^|\/)e2e\/.*\.[cm]?[jt]sx?$/.test(path)) &&
      BROWSER.test(repo.text(path)) &&
      (repo.hits(path, BROWSER).length > 0 || repo.hits(path, BROWSER_IMPORT).length > 0),
  );
const jsTests = (repo: Repo): string[] => repo.tests.filter(path => JS.test(path));
const DB_BOOT = new RegExp(
  'new PGlite\\(\\s*\\)|\\bnew (?:PostgreSqlContainer|GenericContainer|EmbeddedPostgres)\\(|' +
    '\\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\\(\\s*[\'"`][^\'"`\\n]*(?:\\binitdb\\b|\\bdocker(?:-compose)? (?:run|up)\\b)',
);
const LAUNCH = /\b(?:chromium|firefox|webkit|puppeteer|playwright\.\w+)\.launch(?:PersistentContext)?\(/;
const MIGRATIONS = /^(.*?(?:^|\/)(?:migrations?|migrate))\/[^/]+\.sql$/;
/** The folders that hold numbered SQL files, most files first. */
export function migrationDirs(files: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const dir = SKIP.test(file) ? undefined : MIGRATIONS.exec(file)?.[1];
    if (dir !== undefined) counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return [...counts].toSorted((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([dir]) => dir);
}

/** Commands that an agent hook runs on every tool call, out of the settings files of the common agents. */
function toolHooks(repo: Repo): { file: string; line: number; command: string }[] {
  const found: { file: string; line: number; command: string }[] = [];
  for (const file of repo.files.filter(path => /^(?:\.claude|\.codex|\.gemini|\.cursor|\.agents)\/(?:settings|hooks|hooks\/hooks)\.json$/.test(path))) {
    const hooks = repo.json(file)?.['hooks'];
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (!isRecord(value)) return;
      const command = value['command'];
      if (typeof command === 'string') found.push({ file, line: lineOf(repo.text(file), repo.text(file).indexOf(JSON.stringify(command))), command });
      for (const item of Object.values(value)) visit(item);
    };
    if (isRecord(hooks)) for (const [event, value] of Object.entries(hooks)) if (/^(?:pre|post|before|after)_?(?:tool|shell|mcp)/i.test(event)) visit(value);
  }
  return found;
}
const BOOTS = /(?:^|[\s;&|("'`/])(?:node|npx|tsx|ts-node|bun|deno|python3?)(?=\s)/m;

type Finder = (repo: Repo) => readonly Evidence[];
interface Rule extends Omit<Reason, 'command'> {
  /** The command, with the first place it was found at. */ readonly command: string | ((at: Evidence) => string);
  readonly find: Finder;
}
const jobsOf = (repo: Repo, keep: (flow: Workflow, job: Job) => readonly Evidence[], flows: (flow: Workflow) => boolean = onPr): Evidence[] =>
  repo.workflows.filter(flows).flatMap(flow => flow.jobs.flatMap(job => keep(flow, job)));

const RULES: readonly Rule[] = [
  {
    id: 'FP-01',
    key: 'HEAVY_IN_FAST_CLOCK',
    lens: 'delete',
    multiplier: 10,
    question: 'Must every pull request wait for this heavy check, or only the merge or the nightly run?',
    primitive: 'three clocks: `edit`, `pr`, `trunk` in bedrock-ci.json',
    fix: 'Move the job to merge_group, trunk or a schedule and keep a smoke case on the pull request.',
    command: at => `add \`if: github.event_name != 'pull_request'\` to the job in ${at.file}`,
    guard: 'The moved check still blocks the merge or opens an issue when it is red. A check nobody waits for or reads is deleted, not moved.',
    find: repo => {
      const heavy =
        /\b(?:playwright test|cypress run|stryker run|mutmut run|cargo (?:mutants|fuzz)|lighthouse|k6 run|npm run (?:nightly|soak|fuzz|e2e:full|release)\b)/;
      return repo.workflows
        .filter(flow => flow.events.has('pull_request') && !pathFiltered(flow))
        .flatMap(flow =>
          flow.jobs
            .filter(
              job =>
                job.gate === '' && !/smoke|shard|--changed|--only-changed|--since/i.test(job.text + job.runs.map(run => repo.expand(run.text)).join('\n')),
            )
            .flatMap(job => repo.command(flow, job, heavy, 'heavy check on every pull request')),
        );
    },
  },
  {
    id: 'FP-02',
    key: 'REDUNDANT_CLOCK_DUPLICATION',
    lens: 'delete',
    multiplier: 3,
    question: 'Why test the same tree again on the queue, the push and the release when it was already green?',
    primitive: '`passport` of the reusable ci-fast workflow; siso-proof-passport',
    fix: 'Sign the green tree once and let later clocks check the signature.',
    command: 'npx siso-ci init --profile node --passport --dry-run',
    guard: 'Reuse only for the same tree, lockfile, toolchain and test command. Anything else runs in full.',
    find: repo =>
      jobsOf(repo, (flow, job) => {
        const clocks = ['pull_request', 'merge_group', 'push', 'release'].filter(event => flow.events.has(event));
        if (clocks.length < 2 || job.gate !== '' || REUSED.test(flow.text) || job.runs.some(run => REUSED.test(repo.expand(run.text)))) return [];
        return repo.command(flow, job, RUNS_TESTS, `the same tests on ${clocks.join(', ')} with no reuse`);
      }),
  },
  {
    id: 'FP-03',
    key: 'CHECKS_IN_DEPLOY',
    lens: 'delete',
    multiplier: 2,
    question: 'Why does a deploy repeat checks that the merge already passed? It also makes a rollback slow.',
    primitive: 'the `pr` clock as the only gate',
    fix: 'Build and ship in the deploy. Run types, lint and tests once, before the merge.',
    command: at => `remove the check from the build in ${at.file} and name it in \`clocks.pr\` of bedrock-ci.json`,
    guard: 'First make the merge gate required, and deploy only commits that passed it.',
    find: repo => {
      const check = oneOf(
        /\btsc\b[^&|;]*--noEmit/,
        /\btsc\b(?=[^&|;]*&&\s*(?:vite|next|webpack|rollup|esbuild|astro))/,
        /\b(?:eslint|oxlint|vitest|jest|pytest)\b/,
        /\bnpm (?:run )?(?:test|lint|typecheck)\b/,
      );
      const found: Evidence[] = [];
      for (const name of ['build', 'vercel-build', 'deploy']) {
        if (check.test(repo.scripts[name] ?? '')) found.push({ file: 'package.json', line: repo.scriptLine(name), what: `script ${name} runs a check` });
      }
      for (const file of ['vercel.json', 'netlify.toml']) {
        const at = /(?:buildCommand"\s*:|command\s*=)\s*"([^"\n]*)"/.exec(repo.text(file));
        if (at && check.test(at[1] ?? '')) found.push({ file, line: lineOf(repo.text(file), at.index), what: 'the build command runs a check' });
      }
      return [
        ...found,
        ...jobsOf(
          repo,
          (flow, job) => (/deploy|preview/i.test(job.name) ? repo.command(flow, job, check, 'a check inside the deploy') : []),
          () => true,
        ),
      ];
    },
  },
  {
    id: 'FP-04',
    key: 'COLD_CLONE_OR_INSTALL',
    lens: 'delete',
    multiplier: 3,
    question: 'Why fetch the whole history, or install everything again, in every job?',
    primitive: 'actions/checkout `fetch-depth: 1` or `filter: blob:none`; a cache keyed on the lockfile',
    fix: 'Clone what the job reads. Restore installs by lockfile hash.',
    command: at => `set \`fetch-depth: 1\` or \`filter: blob:none\`, and \`cache: npm\` on setup-node, in ${at.file}`,
    guard: 'A job that compares with a base commit needs that commit: fetch it by name. Say why on the line when the history is really needed.',
    find: repo =>
      jobsOf(repo, (flow, job) => {
        const lines = job.text.split('\n'),
          deep = lines.findIndex(line => /^\s*fetch-depth:\s*['"]?0['"]?\s*$/.test(line));
        const found: Evidence[] =
          deep >= 0 && !/filter:\s*['"]?(?:blob:none|tree:0)/.test(job.text)
            ? [{ file: flow.path, line: job.line + deep, what: `job ${job.name}: whole history, no reason given` }]
            : [];
        const install = /\b(?:npm ci|npm install|pnpm (?:i|install)|yarn install|pip3? install -r|cargo (?:build|test)|lake build)\b/;
        return [...found, ...(CACHED.test(job.text) ? [] : repo.command(flow, job, install, 'installs or builds from nothing'))];
      }),
  },
  {
    id: 'FP-05',
    key: 'GENERATED_MERGE_MAGNET',
    lens: 'delete',
    multiplier: 2,
    question: 'Why is a file in git that a command can write, when every branch changes it?',
    primitive: 'generate at build time, or a merge driver in .gitattributes',
    fix: 'Take the file out of git and generate it, or let a merge driver write it again.',
    command: at => `git rm --cached ${at.file} && echo '/${at.file}' >> .gitignore`,
    guard: 'Keep it in git when people review it or a clone needs it before a build. Then add a merge driver and a freshness check.',
    find: repo => {
      const attributes = repo.text('.gitattributes');
      return repo.files
        .filter(
          path =>
            !TEST.test(path) &&
            /(?:manifest|registry|catalog|inventory|checksums|hashes|repo-map|generated|routes?\.gen)[^/]*\.(?:json|md|ts|js|ya?ml)$/i.test(path),
        )
        .filter(path => !attributes.split('\n').some(line => /\bmerge=/.test(line) && (line.includes(basename(path)) || line.startsWith('*.'))))
        .flatMap(file => {
          const head = repo.text(file).slice(0, 800),
            at = /@generated|\bauto-?generated\b|\bgenerated (?:by|from)\b|"generated(?:At|By)?"\s*:|do not edit/i.exec(head);
          return at ? [{ file, line: lineOf(head, at.index), what: 'says it is generated, and is in git without a merge driver' }] : [];
        });
    },
  },
  {
    id: 'FP-06',
    key: 'ZERO_SIGNAL_TESTS',
    lens: 'delete',
    multiplier: 2,
    question: 'What change to the product would turn this test red? If none would, why run it?',
    primitive: 'siso-diff-mutants',
    fix: 'Replace it with one focused test that fails without the fix, or delete it.',
    command: 'node_modules/.bin/siso-diff-mutants --repo . --base HEAD --direct',
    guard: 'Break the code by hand once and see the test go red before you keep or replace it.',
    find: repo => {
      const js = oneOf(
        /\bexpect\(true\)\.(?:toBe\(true\)|toEqual\(true\)|toBeTruthy\(\))/,
        /\bexpect\(1\)\.(?:toBe|toEqual)\(1\)/,
        /\bassert(?:\.ok)?\(true\)/,
        /\b(?:it|test)\((?:'[^'\n]*'|"[^"\n]*"|`[^`\n]*`),\s*(?:async\s*)?\(\)\s*=>\s*\{\s*\}\)/,
      );
      const mocks = /\b(?:jest|vi)\.mock\(/;
      return [
        ...repo.firstIn(jsTests(repo), js, 'cannot fail'),
        ...repo.tests.filter(path => path.endsWith('.py')).flatMap(file => repo.firstIn([file], /^\s+assert True\s*$/m, 'cannot fail')),
        ...jsTests(repo).flatMap(file => {
          const mocked = repo.hits(file, mocks),
            asserts = mocked.length < 5 ? 0 : repo.hits(file, /\b(?:expect|assert(?:\.\w+)?)\(/).length;
          return mocked.length >= 5 && asserts < mocked.length
            ? [{ file, line: mocked[0] ?? 1, what: `${String(mocked.length)} modules mocked, ${String(asserts)} assertions` }]
            : [];
        }),
      ];
    },
  },
  {
    id: 'FP-07',
    key: 'COLD_TYPECHECK',
    lens: 'skip',
    multiplier: 8,
    question: 'Why check the types of files that did not change?',
    primitive: 'TypeScript 7 with `--incremental` and a kept `.tsbuildinfo`',
    fix: 'Move to TypeScript 7 and keep the build info between runs.',
    command: 'tsc --noEmit --incremental --tsBuildInfoFile .out/tsc.tsbuildinfo',
    guard: 'Key the kept build info on the lockfile and tsconfig. Run one cold check a night and compare.',
    find: repo => {
      const manifest = repo.json('package.json'),
        version = ['dependencies', 'devDependencies']
          .map(key => manifest?.[key])
          .map(deps => (isRecord(deps) ? deps['typescript'] : undefined))
          .find(value => typeof value === 'string');
      if (/^\D*(?:[7-9]|\d\d)\b/.test(typeof version === 'string' ? version : '') || repo.uses(/\btsgo\b/)) return [];
      if (repo.files.some(path => /^tsconfig[^/]*\.json$/.test(path) && /"(?:incremental|composite)"\s*:\s*true/.test(repo.text(path)))) return [];
      const cold = /\btsc\b(?![^&|;\n]*(?:--incremental|--build|\s-b\b|--watch|\s-w\b|--version|--init))/;
      return [
        ...Object.entries(repo.scripts)
          .filter(([, script]) => cold.test(script))
          .map(([name]) => ({ file: 'package.json', line: repo.scriptLine(name), what: `script ${name}: cold tsc` })),
        ...repo.workflows.flatMap(flow =>
          flow.jobs.flatMap(job =>
            job.runs.filter(run => cold.test(run.text)).map(run => ({ file: flow.path, line: run.line, what: `job ${job.name}: cold tsc` })),
          ),
        ),
      ];
    },
  },
  {
    id: 'FP-08',
    key: 'NO_VERDICT_CACHE',
    lens: 'skip',
    multiplier: 10,
    question: 'Why run a test again when nothing it reads has changed?',
    primitive: 'siso-test verdict cache; siso-fast-cas; siso-proof-passport',
    fix: 'Key each verdict on the content the test reaches, and run only the rest.',
    command: 'node_modules/.bin/siso-test --repo . --changed --base HEAD --json',
    guard: 'Cache only a pass. Run everything on trunk, and run a sample of the skipped tests to show the key misses nothing.',
    find: repo => {
      if (repo.tests.length < 20 || repo.uses(REUSED)) return [];
      return jobsOf(repo, (flow, job) => repo.suite(flow, job, `runs all ${String(repo.tests.length)} test files each time`));
    },
  },
  {
    id: 'FP-09',
    key: 'NO_LANE_GATE',
    lens: 'skip',
    multiplier: 3,
    question: 'Which of these jobs can this change break? Why start the others?',
    primitive: '`siso-ci lane-gate`',
    fix: 'Give each job its paths and skip it when none of them changed.',
    command: at => `npx siso-ci lane-gate --base "$BASE_SHA" --workflow ${at.file} --job <job> --paths "<paths of the job>" --github-output`,
    guard: 'Shared files, the lockfile and the workflow itself open every lane. An unknown base runs everything.',
    find: repo =>
      repo.workflows
        .filter(
          flow =>
            flow.events.has('pull_request') &&
            !pathFiltered(flow) &&
            !/lane-gate|paths-filter|changed-files|\bnx affected|git diff --name-only/.test(flow.text),
        )
        .flatMap(flow => {
          const open = flow.jobs.filter(job => job.gate === '' && job.runs.length > 0),
            first = open[0];
          return first && open.length >= 3 ? [{ file: flow.path, line: first.line, what: `${String(open.length)} jobs start on every pull request` }] : [];
        }),
  },
  {
    id: 'FP-10',
    key: 'MEGA_BARREL',
    lens: 'skip',
    multiplier: 5,
    question: 'Why does a pure unit test load the database and the browser through one index file?',
    primitive: '`siso ci barrels`; siso-test follows a barrel by name',
    fix: 'Import from the module itself, or split the pure exports from those that start processes.',
    command: 'node_modules/.bin/siso-ci barrels --repo . --full',
    guard: 'Keep the public names. Let the count of wildcard edges only fall.',
    find: repo =>
      repo.files
        .filter(path => /(?:^|\/)index\.[cm]?[jt]sx?$/.test(path))
        .flatMap(file => {
          if (!repo.text(file).includes('export *')) return [];
          const edges = [...repo.source(file).bare.matchAll(/^\s*export \* from\s*['"](\.[^'"]+)['"]/gm)];
          if (edges.length < 4) return [];
          const impure = /['"](?:node:)?child_process['"]|['"](?:playwright|puppeteer|pg|@electric-sql\/pglite)[^'"]*['"]/;
          const target = (spec: string): string | undefined => {
            const base = join(dirname(file), spec).replace(/\.[cm]?js$/, '');
            return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`].find(path => JS.test(path) && repo.files.includes(path));
          };
          const tainted = edges.filter(edge => {
            const path = target(edge[1] ?? '');
            return path !== undefined && impure.test(repo.source(path).bare);
          });
          return tainted.length && tainted.length < edges.length
            ? [
                {
                  file,
                  line: lineOf(repo.source(file).bare, tainted[0]?.index ?? 0),
                  what: `${String(edges.length)} wildcard exports, ${String(tainted.length)} of them start processes or a database`,
                },
              ]
            : [];
        }),
  },
  {
    id: 'FP-11',
    key: 'NO_ROUTE_CLOSURE_CACHE',
    lens: 'skip',
    multiplier: 50,
    question: 'Which pages did this change touch? Why open the others in a browser?',
    primitive: 'Tier 0 of the browser pyramid: a receipt for each page, keyed on its bundle closure',
    fix: 'Hash the JavaScript, CSS and data that each page loads and open only pages whose hash is new.',
    command: 'write the hash from the module graph of the bundler; key: closure + harness + browser version + seed data',
    guard: 'A skipped page points to a signed receipt with the same four hashes. A blank page or a console error is never cached as a pass.',
    find: repo => {
      const paths = repo.browserTests,
        known = /closure[-_ ]?hash|bundle[-_ ]?hash|route[-_ ]?hash|page[-_ ]?receipt|chunk[-_ ]?graph/i;
      if (repo.uses(known) || paths.some(path => repo.hits(path, known).length > 0)) return [];
      const gotos = paths.flatMap(file => repo.hits(file, /\.goto\(/).map(line => ({ file, line, what: 'opens a page each run' })));
      return gotos.length >= 5 ? gotos : [];
    },
  },
  {
    id: 'FP-12',
    key: 'UNCACHED_RUST_OR_PROVER',
    lens: 'skip',
    multiplier: 10,
    question: 'Why compile dependencies that did not change, or check a proof that already holds?',
    primitive: 'sccache, lld and one Cargo workspace; the `.olean` cache for Lean',
    fix: 'One workspace and one target folder, a compiler cache, a fast linker, and kept proof objects.',
    command: 'RUSTC_WRAPPER=sccache RUSTFLAGS="-C link-arg=-fuse-ld=lld" cargo test --locked',
    guard: 'Release binaries come from a clean, pinned build. The cache serves checks.',
    find: repo => {
      const crates = repo.files.filter(path => /(?:^|\/)Cargo\.toml$/.test(path)),
        found: Evidence[] = [];
      if (crates.length >= 3 && !crates.some(path => /^\[workspace\]/m.test(repo.text(path))))
        found.push({ file: crates[0] ?? '', line: 1, what: `${String(crates.length)} crates and no workspace` });
      return [
        ...found,
        ...jobsOf(
          repo,
          (flow, job) =>
            CACHED.test(job.text) || /lean-action|lake exe cache get/.test(job.text)
              ? []
              : repo.command(flow, job, /\bcargo (?:build|test|nextest|clippy)\b|\blake build\b/, 'compiles from nothing'),
          () => true,
        ),
      ];
    },
  },
  {
    id: 'FP-13',
    key: 'SLEEP_OR_SERIAL_BROWSER',
    lens: 'parallelize',
    multiplier: 30,
    question: 'What is the test waiting for? Why wait for a clock, or for one page after another?',
    primitive: 'browser pyramid: Tier 0 closure hash; Tier 1 happy-dom or linkedom (external); Tier 2 ChromePoolDaemon with virtual time and FREEZE_CSS',
    fix: 'Wait for the state itself. Give pages to parallel contexts, and freeze animation and time.',
    command: "import { ChromePoolDaemon } from '@siso/ecosystem/testloop'",
    guard: 'Tier 1 never signs off layout, overlap, contrast or tap size: the real browser does.',
    find: repo =>
      repo.browserTests.flatMap(file => [
        ...repo
          .hits(file, /\bwaitForTimeout\(\s*\d|\btime\.sleep\(\s*\d|\bsetTimeout\(\s*\w+\s*,\s*\d{2,}/)
          .slice(0, 1)
          .map(line => ({ file, line, what: 'waits for a fixed time' })),
        ...repo
          .hits(file, /\bfor\s*\((?:const|let)\s[^)]*\)\s*\{[^}]{0,400}?await\s+\w+\.goto\(/)
          .slice(0, 1)
          .map(line => ({ file, line, what: 'opens pages one after another' })),
      ]),
  },
  {
    id: 'FP-14',
    key: 'BROWSER_PER_TEST_FILE',
    lens: 'parallelize',
    multiplier: 20,
    question: 'Why start a whole browser for each test file, when a fresh context gives the same isolation?',
    primitive: 'ChromePoolDaemon; chrome-headless-shell',
    fix: 'Start one headless shell and lease a browser context to each test.',
    command: "import { ChromePoolDaemon } from '@siso/ecosystem/testloop'",
    guard: 'A new context for each test. Start the browser again after a crash, and keep a full browser for the release check.',
    find: repo => {
      const found = repo.firstIn(repo.tests, LAUNCH, 'starts its own browser');
      return found.length >= 2 ? found : [];
    },
  },
  {
    id: 'FP-15',
    key: 'COLD_DATABASE_PER_FILE',
    lens: 'parallelize',
    multiplier: 40,
    question: 'Why build the same empty database again for each test file?',
    primitive: 'pg-pool-daemon with a schema-keyed template; `SISO_PG_TMP=/dev/shm`; `pgPoolMode: "recycle"`',
    fix: 'Build one template for each schema hash and give every test a clone.',
    command: 'SISO_PG_TMP=/dev/shm node_modules/.bin/siso-test --repo . --service-daemon',
    guard: 'The key covers every migration, role and setting. Drop a clone that changed the schema.',
    find: repo => {
      const found = repo.firstIn(
        repo.tests.filter(path => !/\bloadDataDir\b|PgPoolClient/.test(repo.text(path))),
        DB_BOOT,
        'starts its own database',
      );
      return found.length >= 2 ? found : [];
    },
  },
  {
    id: 'FP-16',
    key: 'COLD_PYTHON_PER_FILE',
    lens: 'parallelize',
    multiplier: 10,
    question: 'Why import the same Python modules again for each test file?',
    primitive: 'a runner that imports once and calls `os.fork()` for each file (external: this kit has none)',
    fix: 'Load the common imports once, then fork a clean child for each file.',
    command: 'python3 -m pytest -q',
    guard: 'Fork before any thread or connection starts. Compare results with one process per file.',
    find: repo => {
      const loop = /\bfor\s+\w+\s+in\b[^\n]*(?:\n[^\n]*){0,3}?\bpython3?\s+(?:-m\s+(?:pytest|unittest)\s+)?["']?\$/;
      const shells = repo.files
        .filter(path => path.endsWith('.sh'))
        .flatMap(file => {
          const at = loop.exec(noHashLines(repo.text(file)));
          return at ? [{ file, line: lineOf(repo.text(file), at.index), what: 'a new interpreter for each file' }] : [];
        });
      const flows = repo.workflows.flatMap(flow => {
        const at = loop.exec(flow.text);
        return at ? [{ file: flow.path, line: lineOf(flow.text, at.index), what: 'a new interpreter for each file' }] : [];
      });
      const spawned = repo.firstIn(
        repo.tests,
        /\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*['"`]python3?['"`]|\bsubprocess\.\w+\(\s*\[\s*sys\.executable/,
        'starts its own interpreter',
      );
      return [...shells, ...flows, ...(spawned.length >= 3 ? spawned : [])];
    },
  },
  {
    id: 'FP-17',
    key: 'COLD_NODE_PER_FILE',
    lens: 'parallelize',
    multiplier: 8,
    question: 'Why start Node for each test file, when most of them share nothing?',
    primitive: 'siso-test: pure-batch, warmPool and module-isolator',
    fix: 'Run pure files together, and give the others a process that is already warm.',
    command: 'node_modules/.bin/siso-test --repo .',
    guard: 'A file that changes globals, the folder or the environment keeps its own process. Keep one real CLI test for each command.',
    find: repo => {
      if (repo.uses(/\bsiso-test\b/)) return [];
      const plain = /\bnode\b(?![^&|;\n]*(?:isolation=none))[^&|;\n]*\s--test\b/,
        files = jsTests(repo);
      const scripts =
        files.length < 20
          ? []
          : Object.entries(repo.scripts)
              .filter(([, text]) => plain.test(text))
              .map(([name]) => ({
                file: 'package.json',
                line: repo.scriptLine(name),
                what: `script ${name}: a process for each of ${String(files.length)} files`,
              }));
      const spawned = repo.firstIn(
        files,
        /\b(?:spawn|spawnSync|execFile|execFileSync)\(\s*(?:process\.execPath|['"`]node['"`])/,
        'starts Node inside a test',
      );
      return [...scripts, ...(spawned.length >= 5 ? spawned : [])];
    },
  },
  {
    id: 'FP-18',
    key: 'STARVED_SHARDS',
    lens: 'parallelize',
    multiplier: 4,
    question: 'Why do free runners wait while one machine works through every test?',
    primitive: '`siso-ci shard`',
    fix: 'Share the test files over more machines, and drop a low `max-parallel`.',
    command: 'npx siso-ci shard --shard "$SHARD" --files -',
    guard: 'Each file lands on exactly one machine, and the sum of the shards equals the full list. Stop when set-up costs more than the tests.',
    find: repo =>
      jobsOf(repo, (flow, job) => {
        const lines = job.text.split('\n'),
          low = lines.findIndex(line => /^\s*max-parallel:\s*[12]\s*$/.test(line)),
          found: Evidence[] = [];
        if (low >= 0) found.push({ file: flow.path, line: job.line + low, what: `job ${job.name}: two machines at most, no reason given` });
        const tests = repo.tests.length,
          sizes = /^\s*shard:\s*\[([^\]]*)\]/m.exec(job.text)?.[1]?.split(',').length;
        if (tests < 150 || (sizes ?? (/\bmatrix:|--shard/.test(job.text) ? 9 : 1)) > 2 || job.runs.some(run => REUSED.test(repo.expand(run.text))))
          return found;
        return [...found, ...repo.suite(flow, job, `${String(tests)} test files on ${String(sizes ?? 1)} machine(s)`)];
      }),
  },
  {
    id: 'FP-19',
    key: 'NATIVE_BYPASSED',
    lens: 'native',
    multiplier: 10,
    question: 'The compiled tool is already here. Why does the contract not use it?',
    primitive: '`gates["fast-gates"]`, `gates["sql-safety"]`, `gates.sandbox` and `runner.pgPoolMode` in bedrock-ci.json',
    fix: 'Turn on the gate whose binary and input are both present.',
    command: 'node_modules/.bin/siso-ci init --dry-run',
    guard: 'Verify the binary by SHA-256. A gate that must not fall back says `"required": true`.',
    find: repo => {
      const { contract } = repo;
      if (!contract || contract['schema'] !== 'siso.bedrock-ci/1') return [];
      const has = (tool: string): boolean => repo.hydrated.includes(tool) || repo.files.includes(`crates/${tool}/Cargo.toml`);
      const gates = isRecord(contract['gates']) ? contract['gates'] : {},
        runner = isRecord(contract['runner']) ? contract['runner'] : {};
      const sql = gates['sql-safety'],
        sandbox = gates['sandbox'],
        text = repo.text('bedrock-ci.json');
      const at = (key: string, what: string): Evidence => ({ file: 'bedrock-ci.json', line: lineOf(text, Math.max(0, text.indexOf(`"${key}"`))), what });
      return [
        ...(has('siso-fast-gates') && gates['fast-gates'] === undefined ? [at('gates', 'siso-fast-gates is here, fast-gates is off')] : []),
        ...(has('siso-sqlcheck') && migrationDirs(repo.files).length > 0 && sql === undefined
          ? [at('gates', 'siso-sqlcheck and migrations are here, sql-safety is off')]
          : []),
        ...(has('siso-sandbox') && isRecord(sandbox) && sandbox['required'] !== true
          ? [at('sandbox', 'siso-sandbox is here, but the gate may pass without it')]
          : []),
        ...(has('siso-pg-proxy') && runner['pgPoolMode'] === 'off' && repo.firstIn(repo.tests, DB_BOOT, '').length > 0
          ? [at('pgPoolMode', 'siso-pg-proxy and database tests are here, the pool is off')]
          : []),
      ];
    },
  },
  {
    id: 'FP-20',
    key: 'COLD_AGENT_HOOK',
    lens: 'native',
    multiplier: 50,
    question: 'Why start an interpreter before and after every tool call of an agent?',
    primitive: 'a compiled hook such as siso-git-guard, or a resident process behind a Unix socket',
    fix: 'Answer the common case in a compiled program and start the interpreter only for the rest.',
    command: 'cargo build --release --locked --manifest-path crates/siso-git-guard/Cargo.toml',
    guard: 'Same answers as the old hook on a recorded set of calls. When the fast path is missing the hook still guards.',
    find: repo =>
      toolHooks(repo).flatMap(({ file, line, command }) => {
        const fast = /siso-git-guard|\.sock\b|\bnc -U\b/;
        if (fast.test(command)) return [];
        if (BOOTS.test(command)) return [{ file, line, what: 'the hook starts an interpreter on each call' }];
        const script = repo.files.find(path => /\.(?:sh|bash)$/.test(path) && command.includes(path)),
          text = script === undefined ? '' : noHashLines(repo.text(script));
        const boot = fast.test(text) ? null : BOOTS.exec(text);
        return script !== undefined && boot ? [{ file: script, line: lineOf(text, boot.index + 1), what: 'the hook script starts an interpreter' }] : [];
      }),
  },
  {
    id: 'FP-21',
    key: 'POLLING_SCHEDULER',
    lens: 'native',
    multiplier: 5,
    question: 'Why ask the API again and again for something it can tell you once?',
    primitive: 'workflow_run or merge_group events; ETag requests or one GraphQL query (external)',
    fix: 'React to an event. If you must ask, send If-None-Match and ask for all pull requests in one query.',
    command: at => `replace the loop in ${at.file} with \`on: workflow_run\` or \`gh pr merge --auto\``,
    guard: 'Keep one slow sweep for events that were lost.',
    find: repo => {
      const rx = /\b(?:while|until)\b(?=(?:[^\n]*\n){0,15}?[^\n]*\bsleep\b)(?:[^\n]*\n){0,15}?[^\n]*(?:\bgh (?:api|run|pr)\b|api\.github\.com)/;
      const texts = [
        ...repo.files.filter(path => /\.(?:sh|bash)$/.test(path)).map(path => ({ path, text: noHashLines(repo.text(path)) })),
        ...repo.workflows,
      ];
      return texts.flatMap(({ path, text }) => {
        const at = /if-none-match|etag|graphql/i.test(text) || !text.includes('sleep') ? null : rx.exec(text);
        return at ? [{ file: path, line: lineOf(text, at.index), what: 'asks the API in a loop with sleep' }] : [];
      });
    },
  },
  {
    id: 'FP-22',
    key: 'MUTANTS_BY_TREE_COPY',
    lens: 'native',
    multiplier: 20,
    question: 'Why copy the whole repository to change one line?',
    primitive: 'siso-diff-mutants `--direct` with worker schemata',
    fix: 'Put every mutant into one build behind a switch and run them in worker threads, changed lines only.',
    command: 'node_modules/.bin/siso-diff-mutants --repo . --base HEAD --direct',
    guard: 'Run a survivor and a timeout again in their own process. The run without a mutant is green first.',
    find: repo => {
      const copies = oneOf(
        /\b(?:cpSync|cp)\(\s*(?:['"]\.['"]|(?:\w+\.)?(?:repo|root|cwd|source|src|tree|project|workspace)\w*\s*,)[^;]*recursive:\s*true/,
        /\bshutil\.copytree\(/,
        /\bgit (?:clone|worktree add)\b/,
        /\bcp -[a-zA-Z]*[rR]/,
      );
      const named = repo.files.filter(
        path =>
          /mutat|mutant/i.test(basename(path)) &&
          !TEST.test(path) &&
          /\.(?:[cm]?[jt]s|py|sh)$/.test(path) &&
          !/worker_threads|schemata/.test(repo.text(path)),
      );
      const stryker = repo.files.filter(
        path =>
          /(?:^|\/)stryker\.conf(?:ig)?\.[a-z]+$/.test(path) &&
          !/incremental/.test(repo.text(path)) &&
          !repo.uses(/stryker run[^\n]*--(?:incremental|mutate)/),
      );
      return [
        ...repo.firstIn(named, copies, 'copies a tree for each mutant'),
        ...stryker.map(file => ({ file, line: 1, what: 'every mutant on every run' })),
      ];
    },
  },
  {
    id: 'FP-23',
    key: 'NO_DIFFERENTIAL_ORACLE',
    lens: 'native',
    multiplier: 2,
    question: 'How do you know that the fast rewrite gives the same answers as the slow tool?',
    primitive: 'the slow tool as the oracle',
    fix: 'Run both on the same inputs and compare output, errors and exit code.',
    command: 'write a parity test: spawn both programs on each fixture and assert equal stdout, stderr and exit code',
    guard: 'Keep the slow tool in the test after the switch, and add planted inputs where the answers must differ from an empty one.',
    find: repo => {
      if (!repo.files.includes('package.json') && !repo.files.includes('pyproject.toml')) return [];
      const oracle = /parity|differential|oracle|same answers?|byte[- ]identical|agree|fallback|reference/i;
      return repo.files
        .filter(path => /(?:^|\/)Cargo\.toml$/.test(path) && repo.files.includes(join(dirname(path), 'src/main.rs')))
        .flatMap(file => {
          const name = /^name\s*=\s*"([^"]+)"/m.exec(repo.text(file))?.[1] ?? '';
          const called = (path: string): boolean => name !== '' && repo.text(path).includes(name),
            own = `${dirname(file)}/`;
          const compared = repo.files.some(
            path => (TEST.test(path) ? called(path) : path.startsWith(`${own}tests/`)) && (oracle.test(path) || oracle.test(repo.text(path))),
          );
          return !compared && repo.files.some(path => /\.(?:[cm]?[jt]s|py|sh)$/.test(path) && !TEST.test(path) && called(path))
            ? [{ file, line: 1, what: `no test compares ${name} with a slower reference` }]
            : [];
        });
    },
  },
  {
    id: 'FP-24',
    key: 'NO_SPEED_RATCHET',
    lens: 'native',
    multiplier: 1,
    question: 'What stops this from getting slow again next month?',
    primitive: 'siso-ci audit `--compare --fail-on-regression`; .github/ci-bench.baseline.json',
    fix: 'Save a baseline from a reviewed run and fail when a later run is slower.',
    command: 'node_modules/.bin/siso-ci audit --repo . --compare baseline.json --fail-on-regression',
    guard: 'Compare on the same kind of machine, with more than one run. Only a reviewed change raises the baseline.',
    find: repo => {
      if (
        repo.files.some(path =>
          /(?:^|[/.-])(?:ci-bench|speed|bench|perf)[^/]*baseline[^/]*\.json$|(?:^|\/)ci-budget\.json$|^ci\/baseline\.json$/.test(path),
        ) ||
        repo.uses(/--fail-on-regression|benchmark-action|codspeed|bencher run|"speed-audit"/)
      )
        return [];
      return repo.workflows.flatMap(flow => flow.jobs.flatMap(job => repo.command(flow, job, RUNS_TESTS, 'tests with no speed baseline'))).slice(0, 1);
    },
  },
];
export const REASON_RULES: readonly Omit<Reason, 'command'>[] = RULES;
export const REASON_IDS: readonly string[] = RULES.map(rule => rule.id);

export interface ReasonOptions {
  /** Native tools that are on this machine already. */ readonly hydrated?: readonly string[];
}
export function reason(root: string, options: ReasonOptions = {}): ReasonReport {
  const began = performance.now(),
    repo = new Repo(root, options.hydrated ?? []),
    findings: ReasonFinding[] = [],
    clear: string[] = [];
  for (const { find, command, ...rule } of RULES) {
    const evidence = find(repo),
      first = evidence[0];
    if (!first) {
      clear.push(rule.id);
      continue;
    }
    findings.push({
      ...rule,
      command: typeof command === 'string' ? command : command(first),
      evidence: evidence.slice(0, SAMPLES),
      evidenceCount: evidence.length,
    });
  }
  return {
    schema: CI_REASON_SCHEMA,
    repo: basename(resolve(root)),
    files: repo.files.length,
    ms: Math.round(performance.now() - began),
    basis: 'static-estimate',
    unread: repo.unread,
    checks: RULES.length,
    findings: findings.toSorted((a, b) => b.multiplier - a.multiplier || (a.id < b.id ? -1 : 1)),
    clear,
  };
}

/** Names of the native tools in the hydrated cache of this machine. */
export function hydratedTools(env: NodeJS.ProcessEnv): string[] {
  const xdg = env['XDG_CACHE_HOME'],
    caches = [xdg ? join(xdg, 'siso-ecosystem/bin') : undefined, join(env['HOME'] ?? homedir(), '.cache/siso-ecosystem/bin')],
    dirs = [env['SISO_ECOSYSTEM_NATIVE_DIR'], env['SISO_NATIVE_BIN_DIR'], ...caches];
  const suffix = `-${process.platform}-${process.arch}`;
  return [
    ...new Set(
      dirs
        .flatMap(dir => (dir && existsSync(dir) ? readdirSync(dir) : []))
        .filter(name => name.endsWith(suffix))
        .map(name => name.slice(0, -suffix.length)),
    ),
  ].toSorted();
}

const cell = (text: string): string => text.replaceAll('|', '\\|');
const place = (at: Evidence): string => `${at.file}:${String(at.line)}`;
export function formatReason(report: ReasonReport): string {
  const { findings } = report,
    lines = [
      `# CI from first principles: ${report.repo}`,
      '',
      `${String(findings.length)} of ${String(report.checks)} questions need an answer. ` +
        `Read ${String(report.files)} file names in ${String(report.ms)} ms; nothing was run.`,
      'The size of each win is a rough estimate for that step, not a measurement of this repository. Measure before and after.',
      '',
    ];
  if (report.unread.length) lines.push(`Not judged, too large to read: ${report.unread.join(', ')}`, '');
  if (findings.length) {
    lines.push('| Check | Found | Places | Estimate | Reach for |', '| --- | --- | --- | --- | --- |');
    for (const f of findings)
      lines.push(
        `| ${f.id} ${f.key} | ${cell(f.evidence[0] ? place(f.evidence[0]) : '')} | ${String(f.evidenceCount)} ` +
          `| ~${String(f.multiplier)}x | ${cell(f.primitive)} |`,
      );
    lines.push('', '## Interrogation checklist', '');
  }
  for (const f of findings) {
    lines.push(
      `### [ ] ${f.id} ${f.question}`,
      '',
      `- Lens: ${LENSES[f.lens]}`,
      '- Evidence:',
      ...f.evidence.map(at => `  - ${place(at)} ${at.what}`),
      ...(f.evidenceCount > f.evidence.length ? [`  - and ${String(f.evidenceCount - f.evidence.length)} more`] : []),
      `- Multiplier: ~${String(f.multiplier)}x (estimate)`,
      `- Primitive: ${f.primitive}`,
      `- Fix: ${f.fix}`,
      `- Command: ${f.command}`,
      `- Soundness guard: ${f.guard}`,
      '',
    );
  }
  lines.push(`Nothing found for: ${report.clear.join(', ') || 'none'}`);
  return `${lines.join('\n')}\n`;
}

export function reasonMain(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, out: (s: string) => void): number {
  const { values } = parseArgs({
    args: [...args],
    options: {
      repo: { type: 'string', default: cwd },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    out('usage: siso ci reason [--repo DIR] [--json]\n');
    return 0;
  }
  const root = resolve(cwd, values.repo);
  if (statSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) throw new Error('--repo needs a folder');
  const report = reason(root, { hydrated: hydratedTools(env) });
  out(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatReason(report));
  return 0;
}
