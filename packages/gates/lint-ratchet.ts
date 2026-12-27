// lint-ratchet: whole-repo monotonic lint-debt ratchet (`siso.lint-ratchet/1`).
// Runs an external linter (`oxlint`, `knip`, `rewrite-gates`, or `custom` JSON gates) and holds its per-file,
// per-rule counts to a committed baseline. Any new violation, parser/total mismatch, tool crash, or unloaded
// tsconfig (`typescript(tsconfig-error)`) fails closed (exit 1). `--update` tightens ceilings shrink-only and
// refuses to raise any existing ceiling or admit a new violation; `--init` records a check's initial baseline once.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export type LintTool = 'oxlint' | 'knip' | 'rewrite-gates' | 'custom';
const TOOLS: readonly LintTool[] = ['oxlint', 'knip', 'rewrite-gates', 'custom'];

export const LINT_RATCHET_SCHEMA = 'siso.lint-ratchet/1';
export const LINT_RATCHET_BASELINE = 'lint-ratchet-baseline.json';
export const TSCONFIG_ERROR_RULE = 'typescript(tsconfig-error)';
const DEFAULT_TIMEOUT_MS = 300_000;

export interface LintFinding { readonly file: string; readonly line: number; readonly key: string; readonly message: string }
/** Per-file -> per-rule/symbol violation counts. */
export type LintCounts = Readonly<Record<string, Readonly<Record<string, number>>>>;
export interface ParsedFindings { readonly findings: readonly LintFinding[] }
export interface RatchetProblem { readonly problem: string }
export interface LintExcess { readonly file: string; readonly key: string; readonly now: number; readonly allowed: number }
export interface LintVerdict { readonly excess: readonly LintExcess[]; readonly paidDown: number; readonly now: number; readonly allowed: number }
export interface TightenResult {
  readonly ok: boolean; readonly refused: readonly LintExcess[]; readonly counts: LintCounts; readonly tightened: number;
}
export interface LintBaselineDoc { readonly schema: typeof LINT_RATCHET_SCHEMA; readonly checks: Readonly<Record<string, LintCounts>> }
export interface LintRatchetOpts {
  readonly tool: LintTool; readonly name: string; readonly baseline: string; readonly keep: RegExp | null;
  readonly mode: 'check' | 'update' | 'init'; readonly json: boolean; readonly cmd: readonly string[];
}
export interface CommandResult { readonly status: number | null; readonly stdout: string; readonly stderr: string; readonly error?: string }
export type CommandRunner = (cmd: readonly string[]) => CommandResult;

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function sortCounts(counts: LintCounts): LintCounts {
  const out: Record<string, Readonly<Record<string, number>>> = {};
  for (const file of Object.keys(counts).toSorted(cmpStr)) {
    const row = counts[file];
    if (row === undefined) continue;
    const sortedRow: Record<string, number> = {};
    for (const key of Object.keys(row).toSorted(cmpStr)) {
      const n = row[key];
      if (n !== undefined && n > 0) sortedRow[key] = n;
    }
    if (Object.keys(sortedRow).length > 0) out[file] = sortedRow;
  }
  return out;
}

function serializeBaseline(doc: LintBaselineDoc): string {
  const checks: Record<string, LintCounts> = {};
  for (const name of Object.keys(doc.checks).toSorted(cmpStr)) {
    const counts = doc.checks[name];
    if (counts !== undefined) checks[name] = sortCounts(counts);
  }
  return `${JSON.stringify({ schema: doc.schema, checks }, null, 2)}\n`;
}

const UNIX_START = /^\S[^\n]*?:\d+:\d+: /;
const UNIX_FINDING = /^(\S[^\n]*?):(\d+):\d+: ([\s\S]*) \[(?:Error|Warning)\/([^\]\n]+)\]$/;

/** Parse `oxlint --format unix` (including multi-line messages); fails closed on truncation or total mismatch. */
export function parseOxlintUnix(text: string): ParsedFindings | RatchetProblem {
  const findings: LintFinding[] = [];
  let total: number | null = null;
  let open: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const sum = open === null ? /^(\d+) problems?$/.exec(line) : null;
    if (sum !== null) { total = Number(sum[1]); continue; }
    if (open === null && !UNIX_START.test(line)) continue;
    open = open === null ? line : `${open}\n${line}`;
    const m = UNIX_FINDING.exec(open);
    if (m === null) continue;
    findings.push({
      file: (m[1] ?? '').replaceAll('\\', '/'), line: Number(m[2]),
      key: m[4] ?? '', message: (m[3] ?? '').trim().split('\n')[0] ?? '',
    });
    open = null;
  }
  if (open !== null) return { problem: `oxlint output ends inside a finding: ${open.slice(0, 200)}` };
  if (total === null && findings.length > 0) return { problem: `oxlint printed ${String(findings.length)} finding(s) but no "N problems" total` };
  if (total !== null && total !== findings.length) {
    return { problem: `oxlint reported ${String(total)} problem(s) but ${String(findings.length)} parsed` };
  }
  return { findings };
}

/** Parse `knip --reporter json`: `{ issues: [{ file, <issueType>: [{ name, line? }] | [[{ name }...]] }] }`. */
export function parseKnipJson(text: string): ParsedFindings | RatchetProblem {
  let doc: unknown;
  try { doc = parseJson(text); } catch (e) { return { problem: `knip printed invalid JSON (${errMsg(e)}): ${text.slice(0, 200)}` }; }
  if (!isRecord(doc) || !Array.isArray(doc['issues'])) return { problem: 'knip JSON has no issues array' };
  const findings: LintFinding[] = [];
  for (const row of doc['issues']) {
    if (!isRecord(row) || typeof row['file'] !== 'string') return { problem: 'knip issue row names no file' };
    const file = row['file'].replaceAll('\\', '/');
    for (const [issueType, list] of Object.entries(row)) {
      if (issueType === 'file' || issueType === 'owners' || !Array.isArray(list)) continue;
      for (const item of list) {
        const parts = Array.isArray(item) ? item : [item];
        const names = parts.map((p) => (isRecord(p) && typeof p['name'] === 'string' ? p['name'] : '')).filter(Boolean);
        const first: unknown = parts[0];
        const line = isRecord(first) && typeof first['line'] === 'number' ? first['line'] : 1;
        if (names.length === 0) return { problem: `knip ${issueType} issue in ${file} has no name` };
        findings.push({ file, line, key: `${issueType}:${names.join('|')}`, message: '' });
      }
    }
  }
  return { findings };
}

/** Parse structural gate JSON: `[{ gate, findings: [{ code, severity, subject, message }] }]`. */
export function parseRewriteGatesJson(text: string): ParsedFindings | RatchetProblem {
  let doc: unknown;
  try { doc = parseJson(text); } catch (e) { return { problem: `rewrite-gates printed invalid JSON (${errMsg(e)}): ${text.slice(0, 200)}` }; }
  if (!Array.isArray(doc)) return { problem: 'rewrite-gates JSON is not an array of gate reports' };
  const findings: LintFinding[] = [];
  for (const report of doc) {
    if (!isRecord(report) || typeof report['gate'] !== 'string' || !Array.isArray(report['findings'])) {
      return { problem: 'a rewrite-gates report has no gate or findings array' };
    }
    const gate = report['gate'];
    for (const f of report['findings']) {
      if (!isRecord(f) || typeof f['code'] !== 'string' || typeof f['subject'] !== 'string' || typeof f['message'] !== 'string') {
        return { problem: `a ${gate} finding has no code, subject, or message` };
      }
      if (f['severity'] !== 'hard' && f['severity'] !== 'error') continue;
      const at = /^(.*?)(?::(\d+))?$/.exec(f['subject']);
      const head = f['message'].split(' but ')[0] ?? f['message'];
      findings.push({
        file: (at?.[1] ?? f['subject']).replaceAll('\\', '/'), line: Number(at?.[2] ?? 1),
        key: `${gate}/${f['code']}: ${head}`, message: f['message'],
      });
    }
  }
  return { findings };
}

/** Parse custom gate JSON (`{ findings, total? }` or array); fails closed if `total` disagrees with parsed count. */
export function parseCustomGatesJson(text: string): ParsedFindings | RatchetProblem {
  let doc: unknown;
  try { doc = parseJson(text); } catch (e) { return { problem: `custom gate printed invalid JSON (${errMsg(e)}): ${text.slice(0, 200)}` }; }
  let rawList: unknown;
  let declaredTotal: number | null = null;
  if (Array.isArray(doc)) {
    rawList = doc;
  } else if (isRecord(doc) && Array.isArray(doc['findings'])) {
    rawList = doc['findings'];
    if (doc['total'] !== undefined) {
      if (typeof doc['total'] !== 'number' || !Number.isInteger(doc['total']) || doc['total'] < 0) {
        return { problem: 'custom gate JSON total must be a non-negative integer' };
      }
      declaredTotal = doc['total'];
    }
  } else {
    return { problem: 'custom gate JSON must be an array or { findings: [...] }' };
  }
  if (!Array.isArray(rawList)) return { problem: 'custom gate findings must be an array' };
  const findings: LintFinding[] = [];
  for (const item of rawList) {
    if (!isRecord(item) || typeof item['file'] !== 'string' || item['file'].trim() === '') {
      return { problem: 'custom gate finding missing non-empty file' };
    }
    const rawKey = typeof item['key'] === 'string' ? item['key'] : typeof item['rule'] === 'string' ? item['rule'] : '';
    if (rawKey.trim() === '') return { problem: `custom gate finding in ${item['file']} missing rule/key` };
    const sev = item['severity'];
    if (sev !== undefined && sev !== 'error' && sev !== 'hard') continue;
    const line = typeof item['line'] === 'number' && Number.isInteger(item['line']) && item['line'] > 0 ? item['line'] : 1;
    findings.push({ file: item['file'].replaceAll('\\', '/'), line, key: rawKey, message: typeof item['message'] === 'string' ? item['message'] : '' });
  }
  if (declaredTotal !== null && declaredTotal !== rawList.length) {
    return { problem: `custom gate reported ${String(declaredTotal)} problem(s) but ${String(rawList.length)} parsed` };
  }
  return { findings };
}

/** Tally findings into sorted `file -> key -> count` map. */
export function tallyFindings(findings: readonly LintFinding[]): LintCounts {
  const raw: Record<string, Record<string, number>> = {};
  for (const f of findings) {
    const row = (raw[f.file] ??= {});
    row[f.key] = (row[f.key] ?? 0) + 1;
  }
  return sortCounts(raw);
}

const sumCounts = (c: LintCounts): number =>
  Object.values(c).reduce((total, row) => total + Object.values(row).reduce((a, b) => a + b, 0), 0);

/** Compare current counts against baseline counts; report every excess and total debt paid down. */
export function compareLintCounts(now: LintCounts, baseline: LintCounts): LintVerdict {
  const excess: LintExcess[] = [];
  let over = 0;
  for (const file of Object.keys(now).toSorted(cmpStr)) {
    const row = now[file];
    if (row === undefined) continue;
    for (const key of Object.keys(row).toSorted(cmpStr)) {
      const n = row[key] ?? 0;
      const allowed = baseline[file]?.[key] ?? 0;
      if (n > allowed) { excess.push({ file, key, now: n, allowed }); over += n - allowed; }
    }
  }
  const nowTotal = sumCounts(now);
  const allowedTotal = sumCounts(baseline);
  return { excess, paidDown: allowedTotal - (nowTotal - over), now: nowTotal, allowed: allowedTotal };
}

/** Shrink-only tightening: refuses if any `(file, key)` rose; lowers improved counts, drops zeros, locks untouched. */
export function tightenLintCounts(prev: LintCounts, now: LintCounts): TightenResult {
  const verdict = compareLintCounts(now, prev);
  if (verdict.excess.length > 0) return { ok: false, refused: verdict.excess, counts: sortCounts(prev), tightened: 0 };
  const next: Record<string, Record<string, number>> = {};
  let tightened = 0;
  for (const file of Object.keys(prev).toSorted(cmpStr)) {
    const prevRow = prev[file];
    if (prevRow === undefined) continue;
    for (const key of Object.keys(prevRow).toSorted(cmpStr)) {
      const before = prevRow[key] ?? 0;
      const after = now[file]?.[key] ?? 0;
      if (after < before) tightened += before - after;
      if (after > 0) (next[file] ??= {})[key] = after;
    }
  }
  return { ok: true, refused: [], counts: sortCounts(next), tightened };
}

/** Parse and validate a `siso.lint-ratchet/1` baseline document. */
export function parseLintBaseline(raw: unknown, label = LINT_RATCHET_BASELINE): LintBaselineDoc | RatchetProblem {
  if (!isRecord(raw) || raw['schema'] !== LINT_RATCHET_SCHEMA || !isRecord(raw['checks'])) {
    return { problem: `${label} is not a ${LINT_RATCHET_SCHEMA} file with a checks object` };
  }
  const checks: Record<string, LintCounts> = {};
  for (const [name, counts] of Object.entries(raw['checks'])) {
    if (!isRecord(counts)) return { problem: `${label}: checks.${name} is not an object` };
    const perFile: Record<string, Record<string, number>> = {};
    for (const [file, row] of Object.entries(counts)) {
      if (!isRecord(row)) return { problem: `${label}: checks.${name}.${file} is not an object` };
      const parsedRow: Record<string, number> = {};
      for (const [key, val] of Object.entries(row)) {
        if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
          return { problem: `${label}: checks.${name}.${file}.${key} must be a positive integer` };
        }
        parsedRow[key] = val;
      }
      perFile[file] = parsedRow;
    }
    checks[name] = sortCounts(perFile);
  }
  return { schema: LINT_RATCHET_SCHEMA, checks };
}

/** Read a baseline file from disk; returns an empty document when absent, or a Problem if malformed. */
export function readLintBaseline(filePath: string): LintBaselineDoc | RatchetProblem {
  if (!existsSync(filePath)) return { schema: LINT_RATCHET_SCHEMA, checks: {} };
  try { return parseLintBaseline(parseJson(readFileSync(filePath, 'utf8')), filePath); } catch (e) {
    return { problem: `${filePath} is not valid JSON (${errMsg(e)})` };
  }
}

/** Extract diff-scoped file list emitted as `lint-scope-files: [...]` on stderr, or null for whole-repo runs. */
export function scopedLintFiles(stderr: string): readonly string[] | null {
  const m = /^lint-scope-files: (\[.*\])$/m.exec(stderr);
  if (m === null) return null;
  try {
    const parsed = parseJson(m[1] ?? '');
    if (!Array.isArray(parsed) || !parsed.every((f): f is string => typeof f === 'string')) return null;
    return parsed.map((f) => f.replaceAll('\\', '/'));
  } catch { return null; }
}

/** Parse CLI arguments for the lint ratchet. */
export function parseLintRatchetArgs(argv: readonly string[]): LintRatchetOpts | RatchetProblem {
  const dd = argv.indexOf('--');
  const own = dd < 0 ? argv : argv.slice(0, dd);
  const cmd = dd < 0 ? [] : argv.slice(dd + 1);
  const got = new Map<string, string>();
  let mode: LintRatchetOpts['mode'] = 'check';
  let json = false;
  for (let i = 0; i < own.length; i += 1) {
    const a = own[i] ?? '';
    if (a === '--update' || a === '--init') {
      const nextMode = a === '--update' ? 'update' : 'init';
      if (mode !== 'check' && mode !== nextMode) return { problem: 'cannot combine --update and --init' };
      mode = nextMode;
      continue;
    }
    if (a === '--json') { json = true; continue; }
    const v = own[i + 1];
    if (!['--tool', '--baseline', '--name', '--keep'].includes(a) || v === undefined) {
      return { problem: `unknown or valueless argument ${a}` };
    }
    got.set(a, v);
    i += 1;
  }
  const tool = TOOLS.find((t) => t === got.get('--tool'));
  if (tool === undefined) return { problem: `--tool must be one of ${TOOLS.join(', ')}` };
  if (cmd.length === 0) return { problem: 'name the linter command after --' };
  const keepRaw = got.get('--keep');
  let keep: RegExp | null = null;
  if (keepRaw !== undefined) {
    try { keep = new RegExp(keepRaw); } catch (e) { return { problem: `invalid --keep regex (${errMsg(e)})` }; }
  }
  return {
    tool, name: got.get('--name') ?? tool, baseline: got.get('--baseline') ?? LINT_RATCHET_BASELINE,
    keep, mode, json, cmd,
  };
}

const realRun: CommandRunner = (cmd) => {
  const [bin = '', ...args] = cmd;
  const PATH = [dirname(bin), process.env['PATH'] ?? ''].filter((p) => p !== '' && p !== '.').join(delimiter);
  const r = spawnSync(bin, args, {
    encoding: 'utf8', maxBuffer: 1 << 28, timeout: DEFAULT_TIMEOUT_MS, env: { ...process.env, PATH, TZ: 'UTC' },
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ...(r.error ? { error: r.error.message } : {}) };
};

function parseByTool(tool: LintTool, stdout: string): ParsedFindings | RatchetProblem {
  switch (tool) {
    case 'oxlint': return parseOxlintUnix(stdout);
    case 'knip': return parseKnipJson(stdout);
    case 'rewrite-gates': return parseRewriteGatesJson(stdout);
    case 'custom': return parseCustomGatesJson(stdout);
    default: return { problem: `unsupported tool ${String(tool)}` };
  }
}

/** Execute one ratcheted lint run; returns exit code (0 green, 1 red). */
export function runLintRatchet(opts: LintRatchetOpts, run: CommandRunner, out: (s: string) => void): number {
  const emit = (payload: Readonly<Record<string, unknown>>, line: string): void => {
    out(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : line);
  };
  const fail = (why: string, detail = '', extra: Readonly<Record<string, unknown>> = {}): number => {
    emit({ schema: LINT_RATCHET_SCHEMA, check: opts.name, ok: false, error: why, ...extra },
      `lint-ratchet ${opts.name}: RED, ${why}${detail}\n`);
    return 1;
  };
  const r = run(opts.cmd);
  if (r.error !== undefined || r.status === null || r.status > 1) {
    const why = `linter did not run cleanly (exit ${String(r.status)}${r.error === undefined ? '' : `, ${r.error}`})`;
    return fail(why, `: ${`${r.stderr}${r.stdout}`.slice(0, 1500)}`);
  }
  const parsed = parseByTool(opts.tool, r.stdout);
  if ('problem' in parsed) return fail(parsed.problem, r.stderr ? `\n${r.stderr.slice(0, 1500)}` : '');
  if (r.status === 1 && parsed.findings.length === 0) return fail('linter exited 1 with 0 parsed findings', `: ${r.stderr.slice(0, 1500)}`);
  const findings = opts.keep === null ? parsed.findings : parsed.findings.filter((f) => opts.keep?.test(f.key) === true);
  const unloaded = findings.filter((f) => f.key === TSCONFIG_ERROR_RULE).map((f) => f.file);
  if (unloaded.length > 0) {
    const sample = unloaded.slice(0, 5).join(', ') + (unloaded.length > 5 ? ', ...' : '');
    return fail(`${String(unloaded.length)} tsconfig(s) failed to load (${TSCONFIG_ERROR_RULE}): ${sample}`, '', { unloaded });
  }
  const now = tallyFindings(findings);
  const base = readLintBaseline(opts.baseline);
  if ('problem' in base) return fail(base.problem);
  const scope = scopedLintFiles(r.stderr);
  if (scope !== null && opts.mode !== 'check') return fail('a diff-scoped run cannot write or tighten a baseline');
  const existingCheck = base.checks[opts.name];
  if (opts.mode === 'init') {
    if (existingCheck !== undefined) return fail(`check "${opts.name}" already has a baseline; use --update to tighten shrink-only`);
    const nextDoc: LintBaselineDoc = { schema: LINT_RATCHET_SCHEMA, checks: { ...base.checks, [opts.name]: now } };
    mkdirSync(dirname(resolve(opts.baseline)), { recursive: true });
    writeFileSync(opts.baseline, serializeBaseline(nextDoc));
    emit({ schema: LINT_RATCHET_SCHEMA, check: opts.name, ok: true, mode: 'init', findings: findings.length, files: Object.keys(now).length },
      `lint-ratchet ${opts.name}: initialized baseline with ${String(findings.length)} finding(s) in ${String(Object.keys(now).length)} file(s)\n`);
    return 0;
  }
  if (opts.mode === 'update') {
    if (existingCheck === undefined && findings.length > 0) return fail(`no baseline for "${opts.name}" to tighten; run --init once for initial adoption`);
    const tightened = tightenLintCounts(existingCheck ?? {}, now);
    if (!tightened.ok) {
      const lines = tightened.refused.map((e) => `  REFUSED ${e.file}: ${e.key} would rise ${String(e.allowed)} -> ${String(e.now)}`);
      emit({ schema: LINT_RATCHET_SCHEMA, check: opts.name, ok: false, mode: 'update', refused: tightened.refused },
        `${lines.join('\n')}\nlint-ratchet ${opts.name}: RED, refused --update (${String(tightened.refused.length)} ceiling(s) would rise)\n`);
      return 1;
    }
    const nextDoc: LintBaselineDoc = { schema: LINT_RATCHET_SCHEMA, checks: { ...base.checks, [opts.name]: tightened.counts } };
    mkdirSync(dirname(resolve(opts.baseline)), { recursive: true });
    writeFileSync(opts.baseline, serializeBaseline(nextDoc));
    emit({ schema: LINT_RATCHET_SCHEMA, check: opts.name, ok: true, mode: 'update', tightened: tightened.tightened, now: findings.length },
      `lint-ratchet ${opts.name}: tightened baseline (${String(tightened.tightened)} paid down, ${String(findings.length)} remaining)\n`);
    return 0;
  }
  const held: LintCounts = scope === null ? (existingCheck ?? {}) : Object.fromEntries(scope.flatMap((f) => {
    const row = existingCheck?.[f];
    return row === undefined ? [] : [[f, row]];
  }));
  const verdict = compareLintCounts(now, held);
  if (opts.json) {
    out(`${JSON.stringify({ schema: LINT_RATCHET_SCHEMA, check: opts.name, ok: verdict.excess.length === 0, ...verdict }, null, 2)}\n`);
    return verdict.excess.length === 0 ? 0 : 1;
  }
  for (const e of verdict.excess) {
    for (const f of findings.filter((x) => x.file === e.file && x.key === e.key)) {
      const msg = f.message === '' || f.key.endsWith(f.message) ? '' : ` (${f.message})`;
      out(`${f.file}:${String(f.line)}: NEW ${f.key}${msg}\n`);
    }
    out(`  ${e.file}: ${e.key} now ${String(e.now)}, baseline ${String(e.allowed)}: fix the new violation(s)\n`);
  }
  const paid = verdict.paidDown > 0 ? `; ${String(verdict.paidDown)} paid down (run --update to tighten)` : '';
  const status = verdict.excess.length === 0 ? 'GREEN' : `RED, ${String(verdict.excess.length)} file/rule count(s) over baseline`;
  out(`lint-ratchet ${opts.name}: ${status} (${String(verdict.now)} finding(s) now, ${String(verdict.allowed)} baselined${paid})\n`);
  return verdict.excess.length === 0 ? 0 : 1;
}

const USAGE = 'usage: lint-ratchet --tool oxlint|knip|rewrite-gates|custom [--baseline FILE] '
  + '[--name NAME] [--keep REGEX] [--update|--init] [--json] -- CMD ARGS...\n';

export function lintRatchetMain(
  argv: readonly string[],
  out: (s: string) => void = (s) => { process.stdout.write(s); },
  run: CommandRunner = realRun,
): number {
  if (argv.includes('--help') || argv.includes('-h')) { out(USAGE); return 0; }
  const opts = parseLintRatchetArgs(argv);
  if ('problem' in opts) { out(`lint-ratchet: ${opts.problem}\n${USAGE}`); return 2; }
  return runLintRatchet(opts, run, out);
}

if (process.argv[1] !== undefined && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = lintRatchetMain(process.argv.slice(2));
}
