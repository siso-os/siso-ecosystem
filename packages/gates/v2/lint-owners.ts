// Use installed ast-grep & oxlint rule engines for syntax findings under stable gate IDs.
// Both rule engines are file-local, so the engine of gates v2 keeps each file's findings (cache.ts).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { field, isRecord, parseJson } from '../../contract/contract.api.ts';
import type { Hit } from '../../scan/scan.api.ts';
import { type Finding, type Severity } from './types.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const ast: Record<string, string> = {
  'ban-handrolled-retry-loop': 'async/retry-loop', 'ban-unbounded-fetch-no-timeout': 'async/fetch-no-timeout',
  'v2-fetch-no-signal': 'async/fetch-no-timeout', 'v2-fetch-init-unseen': 'async/fetch-no-timeout', 'v2-fetch-alias': 'async/fetch-alias',
  'v2-unbounded-promise-combinator': 'async/unbounded-promise', 'v2-swallowed-promise-catch': 'errors/swallowed-promise-catch',
  'v2-void-catch': 'errors/swallowed-catch', 'ban-empty-catch': 'errors/swallowed-catch',
  'v2-raw-use-effect-ts': 'react/raw-use-effect', 'v2-raw-use-effect-tsx': 'react/raw-use-effect',
  'v2-json-parse-cast': 'types/json-parse-cast', 'v2-double-cast': 'types/double-cast', 'gates-banned-type': 'types/banned-type',
  'ban-ambient-clock-in-core': 'determinism/ambient-clock', 'v2-ambient-clock-in-core': 'determinism/ambient-clock',
  'v2-test-skip-option': 'tests/conditional-skip', 'v2-tautology': 'tests/tautology',
  'v2-command-injection': 'security/command-injection', 'v2-sql-concat': 'security/sql-concat',
  'v2-insecure-random-token': 'security/insecure-random', 'v2-weak-hash': 'security/weak-hash',
  'v2-new-function': 'security/dynamic-code', 'v2-plain-http': 'security/plain-http',
  'v2-role-flag': 'roles/is-flag', 'v2-role-list': 'roles/list-includes',
};
const ox: Record<string, string> = {
  'typescript(no-explicit-any)': 'types/explicit-any', 'typescript(no-non-null-assertion)': 'types/non-null',
  'eslint(no-promise-executor-return)': 'async/executor-return', 'promise(catch-or-return)': 'async/then-without-catch',
  'typescript(ban-ts-comment)': 'types/ts-suppression', 'eslint(default-case)': 'types/switch-no-default',
};
/** The gate id that reports this oxlint code (`typescript(no-explicit-any)`); the kit's own lint reports it as lint/<code>. */
export const oxOwner = (code: string): string | undefined => (Object.hasOwn(ox, code) ? ox[code] : undefined);
/** The gate id that reports this ast-grep rule's matches (the kit's own run reports them again as ast-grep/<id>). */
export const astGrepOwner = (ruleId: string): string | undefined => (Object.hasOwn(ast, ruleId) ? ast[ruleId] : undefined);
const SG_CFG = resolve(root, 'packages/gates/v2/sgconfig.yml');
const OX_CFG = join(root, 'packages/lint/oxlint.json'), KIT_RULE_DIR = join(root, 'packages/lint/ast-grep/rules');
const kitRuleIds = (): Set<string> => new Set(
  existsSync(KIT_RULE_DIR) ? readdirSync(KIT_RULE_DIR).filter((f) => f.endsWith('.yml')).map((f) => f.slice(0, -4)) : [],
);
const isHidden = (p: string): boolean => p.split('/').some((seg) => seg.startsWith('.'));
export function resolveBin(repo: string, bin: string): string {
  for (const c of [join(root, 'node_modules/.bin', bin), join(repo, 'node_modules/.bin', bin)]) if (existsSync(c)) return c;
  return bin;
}
function runAsync(repo: string, bin: string, args: readonly string[]): Promise<unknown> {
  return new Promise((res, rej) => {
    const child = spawn(resolveBin(repo, bin), [...args], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e) => rej(new Error(`${bin} did not start (${e.message}). Run \`npm ci\` in the kit checkout, ${root}`, { cause: e })));
    child.on('close', (code, sig) => {
      if (sig || (code !== 0 && code !== 1)) {
        rej(new Error(`${bin} failed (${sig ?? `exit ${code}`}): ${Buffer.concat(err).toString('utf8').trim().slice(0, 300) || 'no output'}`));
        return;
      }
      try { res(parseJson(Buffer.concat(out).toString('utf8'))); } catch (e) { rej(e instanceof Error ? e : new Error(String(e))); }
    });
  });
}
// One oxlint config for `npm run lint` and this gate: the `ox` rules above run at the severity and with the options oxlint.json gives
// them (all error today; default-case is locked there in packages/teeth/lint-lock.json). Every other rule is the lint step's: running
// them here too, its import graph above all, cost ten times what these six do.
const PLAIN = new Set(['$schema', 'plugins', 'options', 'categories', 'rules', 'overrides']);
/** oxlint.json with only the gate's rules, or null when it says something about them that this cannot carry over. */
export function ownOxConfig(text: string): string | null {
  const all = parseJson(text), names = Object.keys(ox).map((c) => c.replace(/^eslint\((.+)\)$/, '$1').replace(/^(.+)\((.+)\)$/, '$1/$2'));
  if (!isRecord(all) || !isRecord(all['rules']) || Object.keys(all).some((k) => !PLAIN.has(k))) return null;
  const { rules, overrides = [] } = all, bare = new Set(names.map((n) => n.split('/').at(-1)));
  const named = (r: unknown): boolean => !isRecord(r) || Object.keys(r).some((k) => bare.has(k.split('/').at(-1)));
  if (names.some((n) => !Object.hasOwn(rules, n)) || !Array.isArray(overrides) || overrides.some((o) => !isRecord(o) || named(o['rules']))) return null;
  return JSON.stringify({ plugins: ['typescript', 'promise'], categories: { correctness: 'off' }, rules: Object.fromEntries(names.map((n) => [n, rules[n]])) });
}
/** oxlint's JSON severity: `warning` is a warn finding, anything else (error, or a future level) stays an error. */
export const oxSeverity = (s: unknown): Severity => (s === 'warning' ? 'warn' : 'error');
const STRUCT_DIR = join(root, 'packages/gates/v2/structural');
type Split = { readonly v2: Finding[]; readonly kit: Finding[] };
const LINE_ROOM = 256 * 1024;
/** Runs a tool over the files, as many at a time as a command line holds, two at once. */
export async function inChunks(files: readonly string[], run: (paths: readonly string[]) => Promise<void>, room = LINE_ROOM): Promise<void> {
  const chunks: string[][] = [];
  let bytes = room;
  for (const f of files) {
    if (bytes >= room) { chunks.push([]); bytes = 0; }
    chunks.at(-1)?.push(f);
    bytes += Buffer.byteLength(f) + 1;
  }
  const worker = async (): Promise<void> => {
    for (let paths = chunks.shift(); paths; paths = chunks.shift()) await run(paths);
  };
  await Promise.all([worker(), worker()]);
}
/** The ast-grep rules this gate runs: the config names these folders. */
export const astGrepRules = { config: SG_CFG, dirs: [KIT_RULE_DIR, STRUCT_DIR] } as const;
/** The files each tool has to read, and those of which the engine has said already what ast-grep would. */
interface ToLint {
  readonly astGrep: readonly string[]; readonly oxlint: readonly string[];
  readonly worded?: readonly { readonly path: string; readonly hits: readonly Hit[] }[];
}
/** One scan answers both askers, `siso-gates` (v2) and doctor (v2 and kit), so whichever runs second reads what the first one kept. */
export async function lintOwnersSplit(repo: string, files: ToLint,
  trackedIgnored: ReadonlySet<string> = new Set()): Promise<Split> {
  const v2: Finding[] = [], kit: Finding[] = [], kitIds = kitRuleIds();
  const add = (rule: string | undefined, file: unknown, line: unknown, message: unknown, fix: unknown, see: string, severity: Severity = 'error'): void => {
    if (!rule || typeof file !== 'string' || typeof line !== 'number' || typeof message !== 'string') return;
    v2.push({ gate: 'v2/' + rule.split('/')[0], rule, file: normalize(file), line, message,
      fix: typeof fix === 'string' ? fix : message, see, severity, kind: 'safety' });
  };
  /** One match, in the words of its rule: the gate's own, or one that only the kit's run reports. */
  const found = (m: { readonly ruleId: string; readonly line?: number | undefined; readonly [key: string]: unknown }): void => {
    const { ruleId, line } = m, note = typeof m['note'] === 'string' && m['note'] !== '' ? m['note'] : null;
    add(ast[ruleId], m['file'], line, m['message'], note, 'packages/gates/v2/sgconfig.yml');
    if (!kitIds.has(ruleId) || typeof m['file'] !== 'string' || line === undefined) return;
    const file = normalize(m['file']).replace(/^\.\//, '');
    if (isHidden(file) || trackedIgnored.has(file)) return;
    kit.push({ gate: 'ast-grep', rule: `ast-grep/${ruleId}`, file, line, message: String(m['message']),
      fix: (note ?? '').replace(/^Fix:\s*/, '') || 'see the rule.', see: `packages/lint/ast-grep/rules/${ruleId}.yml`,
      severity: m['severity'] === 'warning' || m['severity'] === 'hint' ? 'warn' : 'error', kind: 'safety' });
  };
  for (const { path, hits } of files.worded ?? []) for (const h of hits) found({ ...h, file: path });
  const astGrep = async (paths: readonly string[]): Promise<void> => {
    const matches = await runAsync(repo, 'ast-grep', ['scan', '-c', SG_CFG, '--json=compact', '--', ...paths]);
    if (!Array.isArray(matches)) throw new Error('ast-grep returned invalid diagnostics');
    for (const m of matches) {
      if (!isRecord(m) || typeof m['ruleId'] !== 'string') throw new Error('invalid ast-grep finding');
      const n = field(field(m['range'], 'start'), 'line'), line = typeof n === 'number' ? n + 1 : undefined;
      found({ ...m, ruleId: m['ruleId'], line });
    }
  };
  const oxlint = async (paths: readonly string[]): Promise<void> => {
    const result = await runAsync(repo, 'oxlint', ['-c', oxConfig, '--no-ignore', '--format', 'json', '--', ...paths]);
    const diagnostics = field(result, 'diagnostics');
    if (!Array.isArray(diagnostics)) throw new Error('oxlint returned invalid diagnostics');
    for (const d of diagnostics) {
      if (!isRecord(d)) throw new Error('invalid oxlint finding');
      if (typeof d['code'] !== 'string') continue; // a suppression comment that suppresses nothing: oxlint gives it no rule code
      const labels: readonly unknown[] = Array.isArray(d['labels']) ? d['labels'] : []; const first: unknown = labels[0];
      add(ox[d['code']], d['filename'], field(field(first, 'span'), 'line'), d['message'], d['help'], 'packages/lint/oxlint.json', oxSeverity(d['severity']));
    }
  };
  const dir = mkdtempSync(join(tmpdir(), 'gates-oxlint-')), own = ownOxConfig(readFileSync(OX_CFG, 'utf8'));
  const oxConfig = own === null ? OX_CFG : join(dir, 'oxlint.json');
  try {
    if (own !== null) writeFileSync(oxConfig, own);
    await Promise.all([inChunks(files.astGrep, astGrep), inChunks(files.oxlint, oxlint)]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // Two rules can report the same line under one id, and ast-grep prints them in another order each time: the first by its words stays.
  return { v2: v2.toSorted((a, b) => (a.message < b.message ? -1 : 1)), kit };
}
