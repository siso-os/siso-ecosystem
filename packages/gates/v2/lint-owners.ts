// Use installed ast-grep & oxlint rule engines for syntax findings under stable gate IDs.
// Both rule engines are file-local, so each file's findings are cached under a content address (tool install stamps, the
// oxlint config, sgconfig + every rule file, this module, the file's path and bytes). Any 1-byte change is a miss.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { field, isRecord, parseJson, sha256 } from '../../contract/contract.api.ts';
import { asFinding, type Finding, type Severity } from './types.ts';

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
// One oxlint config for `npm run lint` and this gate: the `ox` rules above run at the severity oxlint.json gives them (all
// error today; default-case is locked there in packages/teeth/lint-lock.json). Every other diagnostic is the lint step's.
const OX_ARGS = ['-c', OX_CFG, '--no-ignore', '--format', 'json', '--'];
/** oxlint's JSON severity: `warning` is a warn finding, anything else (error, or a future level) stays an error. */
export const oxSeverity = (s: unknown): Severity => (s === 'warning' ? 'warn' : 'error');
const SCHEMA = 'siso.lint-owners/1', SELF = fileURLToPath(import.meta.url), STRUCT_DIR = join(root, 'packages/gates/v2/structural');
type Split = { readonly v2: Finding[]; readonly kit: Finding[] };
export interface LintCacheOptions {
  /** Skip the cache (default: SISO_GATES_NO_CACHE=1 or SISO_DOCTOR_NO_CACHE=1). */ readonly noCache?: boolean;
  /** Entry directory (default: SISO_LINT_OWNERS_CACHE_DIR, else <kit>/.out/siso-v2-cache); a shared dir lets CI reuse a scan. */
  readonly dir?: string;
}
// Installed tools are identified by every file's stat stamp (a reinstall or patch changes inode, size or ctime).
function stampTree(p: string, out: string[]): void {
  const st = statSync(p);
  if (st.isDirectory()) { for (const name of readdirSync(p).toSorted()) stampTree(join(p, name), out); return; }
  const { dev, ino, size, mtimeMs, ctimeMs } = st;
  out.push(`${p}:${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`);
}
function hashTree(p: string, out: string[]): void {
  if (!existsSync(p)) { out.push(`${p}:absent`); return; }
  if (statSync(p).isDirectory()) { for (const name of readdirSync(p).toSorted()) hashTree(join(p, name), out); return; }
  out.push(`${p}:${sha256(readFileSync(p))}`);
}
function tryNull<T>(fn: () => T): T | null { try { return fn(); } catch { return null; } }
/** The key every entry shares, or null when the native tools cannot be identified (then nothing is cached). */
export function lintOwnersToolKey(repo: string, includeKitRules: boolean): string | null {
  if (process.env['NAPI_RS_NATIVE_LIBRARY_PATH']) return null;
  return tryNull(() => {
    const sgScope = dirname(dirname(realpathSync(resolveBin(repo, 'ast-grep')))), oxPkg = dirname(dirname(realpathSync(resolveBin(repo, 'oxlint'))));
    if (basename(sgScope) !== '@ast-grep' || basename(oxPkg) !== 'oxlint') return null;
    const tools: string[] = [], rules: string[] = [];
    for (const p of [sgScope, oxPkg, join(dirname(oxPkg), '@oxlint')]) stampTree(p, tools);
    for (const p of [SG_CFG, OX_CFG, KIT_RULE_DIR, STRUCT_DIR, SELF]) hashTree(p, rules);
    const parts = [SCHEMA, process.version, process.platform, process.arch, realpathSync(repo), includeKitRules, AST_FILTER, OX_ARGS, tools, rules];
    return sha256(JSON.stringify(parts));
  });
}
const strip = (file: string): string => normalize(file).replace(/^\.\//, '');
function entryOf(dir: string, key: string, repo: string, file: string, ignored: boolean): { path: string; id: string } | null {
  return tryNull(() => {
    const id = sha256(JSON.stringify([key, strip(file), ignored, sha256(readFileSync(join(repo, file)))]));
    return { path: join(dir, `lint-owners-${id}.json`), id };
  });
}
function exact(list: unknown): Finding[] | null {
  if (!Array.isArray(list)) return null;
  const out: Finding[] = [];
  for (const item of list) {
    const f = asFinding(item);
    if (!f || JSON.stringify(f) !== JSON.stringify(item)) return null;
    out.push(f);
  }
  return out;
}
/** A cached entry, or null on any absence, parse error, schema or id mismatch, or malformed finding (a miss rescans). */
export function readLintEntry(path: string, id: string): Split | null {
  return tryNull(() => {
    const raw = parseJson(readFileSync(path, 'utf8'));
    if (!isRecord(raw) || raw['schema'] !== SCHEMA || raw['id'] !== id) return null;
    const v2 = exact(raw['v2']), kit = exact(raw['kit']);
    return v2 && kit ? { v2, kit } : null;
  });
}
function writeLintEntry(path: string, id: string, split: Split): void {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const ok = tryNull(() => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ schema: SCHEMA, id, v2: split.v2, kit: split.kit }), { flag: 'wx' });
    renameSync(tmp, path);
    return true;
  });
  if (!ok) rmSync(tmp, { force: true });
}
// Attribute each finding to the scanned file it names; a finding naming no scanned file means nothing is stored.
function perFile(files: readonly string[], split: Split): Map<string, { v2: Finding[]; kit: Finding[] }> | null {
  const out = new Map<string, { v2: Finding[]; kit: Finding[] }>(files.map((f) => [strip(f), { v2: [], kit: [] }]));
  for (const [kind, list] of [['v2', split.v2], ['kit', split.kit]] as const) {
    for (const f of list) {
      const bucket = out.get(strip(f.file));
      if (!bucket) return null;
      bucket[kind].push(f);
    }
  }
  return out;
}
export async function lintOwnersSplit(repo: string, files: readonly string[], includeKitRules = false,
  trackedIgnored: ReadonlySet<string> = new Set(), cache: LintCacheOptions = {}): Promise<Split> {
  if (files.length === 0) return { v2: [], kit: [] };
  const env = process.env, off = cache.noCache ?? (env['SISO_GATES_NO_CACHE'] === '1' || env['SISO_DOCTOR_NO_CACHE'] === '1');
  const key = off ? null : lintOwnersToolKey(repo, includeKitRules);
  if (key === null) return scanOwners(repo, files, includeKitRules, trackedIgnored);
  const dir = cache.dir ?? (env['SISO_LINT_OWNERS_CACHE_DIR'] || join(root, '.out/siso-v2-cache'));
  const hits: Split[] = [], miss: string[] = [], entries = new Map<string, { path: string; id: string }>();
  for (const f of files) {
    const entry = entryOf(dir, key, repo, f, trackedIgnored.has(strip(f))), hit = entry ? readLintEntry(entry.path, entry.id) : null;
    if (hit) { hits.push(hit); continue; }
    miss.push(f);
    if (entry) entries.set(f, entry);
  }
  const fresh = miss.length ? await scanOwners(repo, miss, includeKitRules, trackedIgnored) : { v2: [], kit: [] };
  const split = miss.length ? perFile(miss, fresh) : null;
  for (const f of split ? miss : []) {
    const before = entries.get(f), found = split?.get(strip(f));
    // Re-address after the scan: a file edited mid-scan must not store its new findings under its old bytes.
    const after = before ? entryOf(dir, key, repo, f, trackedIgnored.has(strip(f))) : null;
    if (before && found && after?.id === before.id) writeLintEntry(before.path, before.id, found);
  }
  return { v2: [...hits.flatMap((h) => h.v2), ...fresh.v2], kit: [...hits.flatMap((h) => h.kit), ...fresh.kit] };
}
async function scanOwners(repo: string, files: readonly string[], includeKitRules: boolean, trackedIgnored: ReadonlySet<string>): Promise<Split> {
  const v2: Finding[] = [], kit: Finding[] = [], kitIds = includeKitRules ? kitRuleIds() : null;
  const add = (rule: string | undefined, file: unknown, line: unknown, message: unknown, fix: unknown, see: string, severity: Severity = 'error'): void => {
    if (!rule || typeof file !== 'string' || typeof line !== 'number' || typeof message !== 'string') return;
    v2.push({ gate: 'v2/' + rule.split('/')[0], rule, file: normalize(file), line, message,
      fix: typeof fix === 'string' ? fix : message, see, severity, kind: 'safety' });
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
      runAsync(repo, 'oxlint', [...OX_ARGS, ...paths]),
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
      add(ox[d['code']], d['filename'], field(field(first, 'span'), 'line'), d['message'], d['help'], 'packages/lint/oxlint.json', oxSeverity(d['severity']));
    }
    return runChunk();
  };
  await Promise.all(Array.from({ length: Math.min(2, chunks.length) }, () => runChunk()));
  return { v2, kit };
}
