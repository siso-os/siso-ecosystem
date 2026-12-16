// Use installed ast-grep & oxlint rule engines for syntax findings under stable gate IDs.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { field, isRecord, parseJson } from '../../contract/contract.api.ts';
import type { Finding } from './types.ts';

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
/** The gate id that reports this ast-grep rule's matches (the kit's own run reports them again as ast-grep/<id>). */
export const astGrepOwner = (ruleId: string): string | undefined => (Object.hasOwn(ast, ruleId) ? ast[ruleId] : undefined);
const AST_FILTER = '^(' + Object.keys(ast).join('|') + ')$', SG_CFG = resolve(root, 'packages/gates/v2/sgconfig.yml');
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
    child.on('error', (e) => rej(new Error(bin + ' failed', { cause: e })));
    child.on('close', (code, sig) => {
      if (sig || (code !== 0 && code !== 1)) { rej(new Error(bin + ' failed', { cause: Buffer.concat(err).toString('utf8') || sig || code })); return; }
      try { res(parseJson(Buffer.concat(out).toString('utf8'))); } catch (e) { rej(e instanceof Error ? e : new Error(String(e))); }
    });
  });
}
export async function lintOwnersSplit(
  repo: string, files: readonly string[], includeKitRules = false, trackedIgnored: ReadonlySet<string> = new Set(),
): Promise<{ readonly v2: Finding[]; readonly kit: Finding[] }> {
  if (files.length === 0) return { v2: [], kit: [] };
  const v2: Finding[] = [], kit: Finding[] = [], kitIds = includeKitRules ? kitRuleIds() : null;
  const add = (rule: string | undefined, file: unknown, line: unknown, message: unknown, fix: unknown, see: string): void => {
    if (!rule || typeof file !== 'string' || typeof line !== 'number' || typeof message !== 'string') return;
    v2.push({ gate: 'v2/' + rule.split('/')[0], rule, file: normalize(file), line, message,
      fix: typeof fix === 'string' ? fix : message, see, severity: 'error', kind: 'safety' });
  };
  const chunks: (readonly string[])[] = [];
  for (let i = 0; i < files.length;) {
    const start = i; let bytes = 0;
    while (i < files.length && bytes < 256 * 1024) bytes += Buffer.byteLength(files[i++] ?? '') + 1;
    chunks.push(files.slice(start, i));
  }
  const sgBase = includeKitRules ? ['scan', '-c', SG_CFG, '--json=compact', '--']
    : ['scan', '-c', SG_CFG, '--filter', AST_FILTER, '--json=compact', '--'];
  let next = 0;
  const runChunk = async (): Promise<void> => {
    const paths = chunks[next++];
    if (!paths) return;
    const [matches, result] = await Promise.all([
      runAsync(repo, 'ast-grep', [...sgBase, ...paths]),
      runAsync(repo, 'oxlint', ['-c', OX_CFG, '-A', 'all', '--no-ignore', '-D', 'typescript/ban-ts-comment', '-D', 'default-case',
        '-D', 'typescript/no-explicit-any', '-D', 'typescript/no-non-null-assertion', '-D', 'no-promise-executor-return',
        '-D', 'promise/catch-or-return', '--format', 'json', '--', ...paths]),
    ]);
    if (!Array.isArray(matches)) throw new Error('ast-grep returned invalid diagnostics');
    for (const m of matches) {
      if (!isRecord(m) || typeof m['ruleId'] !== 'string') throw new Error('invalid ast-grep finding');
      const n = field(field(m['range'], 'start'), 'line'), line = typeof n === 'number' ? n + 1 : undefined;
      add(ast[m['ruleId']], m['file'], line, m['message'], m['note'], 'packages/gates/v2/sgconfig.yml');
      if (kitIds?.has(m['ruleId']) && typeof m['file'] === 'string' && line !== undefined) {
        const file = normalize(m['file']).replace(/^\.\//, '');
        if (!isHidden(file) && !trackedIgnored.has(file)) {
          const note = typeof m['note'] === 'string' ? m['note'] : '';
          kit.push({ gate: 'ast-grep', rule: `ast-grep/${m['ruleId']}`, file, line, message: String(m['message']),
            fix: note.replace(/^Fix:\s*/, '') || 'see the rule.', see: `packages/lint/ast-grep/rules/${m['ruleId']}.yml`,
            severity: m['severity'] === 'warning' || m['severity'] === 'hint' ? 'warn' : 'error', kind: 'safety' });
        }
      }
    }
    const diagnostics = field(result, 'diagnostics');
    if (!Array.isArray(diagnostics)) throw new Error('oxlint returned invalid diagnostics');
    for (const d of diagnostics) {
      if (!isRecord(d)) throw new Error('invalid oxlint finding');
      if (typeof d['code'] !== 'string') continue; // a suppression comment that suppresses nothing: oxlint gives it no rule code
      const labels: readonly unknown[] = Array.isArray(d['labels']) ? d['labels'] : []; const first: unknown = labels[0];
      add(ox[d['code']], d['filename'], field(field(first, 'span'), 'line'), d['message'], d['help'], 'packages/lint/oxlint.json');
    }
    return runChunk();
  };
  await Promise.all(Array.from({ length: Math.min(2, chunks.length) }, () => runChunk()));
  return { v2, kit };
}
