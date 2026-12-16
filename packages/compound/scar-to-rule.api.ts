// siso-scar-to-rule (META-05): compile a structured bug scar into a tested ast-grep YAML rule and test suite.
// Strict siso.cast-abi/1 contract: exit 0 verified, 1 rule test failed, 2 invalid input/args, 75 deopt (ast-grep unavailable).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export const CAST_ABI_SCHEMA = 'siso.cast-abi/1';
export const SCAR_TOOL = 'siso-scar-to-rule';
export const SCAR_META_ID = 'META-05';
export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;
export const EXIT_DEOPT = 75;

export type ScarExitCode = 0 | 1 | 2 | 75;
export type ScarLanguageInput = 'ts' | 'js' | 'py' | 'typescript' | 'javascript' | 'python';
export type AstGrepLanguage = 'typescript' | 'javascript' | 'python';
export type ScarSeverity = 'error' | 'warning';

export interface ScarInput {
  readonly id: string;
  readonly language: string;
  readonly pattern: string;
  readonly message: string;
  readonly severity?: string;
  readonly badCode: string | readonly string[];
  readonly goodCode: string | readonly string[];
  readonly outDir: string;
  readonly allowUnverified?: boolean;
  readonly envPath?: string;
}

export interface ScarReport {
  readonly schema: typeof CAST_ABI_SCHEMA;
  readonly tool: typeof SCAR_TOOL;
  readonly metaId: typeof SCAR_META_ID;
  readonly ok: boolean;
  readonly exitCode: ScarExitCode;
  readonly deopt: boolean;
  readonly deoptReason: string | null;
  readonly id: string;
  readonly language: AstGrepLanguage;
  readonly rulePath: string;
  readonly testPath: string;
  readonly verified: boolean;
  readonly verifier: 'ast-grep' | 'unavailable';
  readonly detail: string | null;
  readonly wallMs: number;
  readonly tokens: 0;
  readonly costUsd: 0;
}

export interface ScarSelfTestCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface ScarSelfTestReport {
  readonly schema: typeof CAST_ABI_SCHEMA;
  readonly tool: typeof SCAR_TOOL;
  readonly metaId: typeof SCAR_META_ID;
  readonly selfTest: true;
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly checks: readonly ScarSelfTestCheck[];
  readonly wallMs: number;
  readonly tokens: 0;
  readonly costUsd: 0;
}

export class ScarUsageError extends Error {}

const RULE_ID_RE = /^[a-z][a-z0-9-]{1,63}$/;
const LANGUAGE_MAP: Readonly<Record<string, AstGrepLanguage>> = { ts: 'typescript', typescript: 'typescript', js: 'javascript',
  javascript: 'javascript', py: 'python', python: 'python' };
const elapsedMs = (start: number): number => Math.round((performance.now() - start) * 100) / 100;
const yamlStr = (s: string): string => JSON.stringify(s);

/** Returns the strict siso.cast-abi/1 schema descriptor for siso-scar-to-rule (META-05). */
export function getScarSchema(): Record<string, unknown> {
  return {
    schema: CAST_ABI_SCHEMA, tool: SCAR_TOOL, metaId: SCAR_META_ID,
    description: 'Compiles a structured bug scar into an ast-grep YAML rule and rule-test, verifying bad-code triggers and good-code passes.',
    flags: { id: 'string', language: ['ts', 'js', 'py'], pattern: 'string', message: 'string', severity: ['error', 'warning'],
      'bad-code': 'string[]', 'good-code': 'string[]', 'out-dir': 'string', stdin: 'boolean', 'allow-unverified': 'boolean', json: 'boolean',
      schema: 'boolean', 'self-test': 'boolean' },
    exitCodes: { 0: 'rule generated and verified', 1: 'rule verification failed', 2: 'invalid scar input or arguments',
      75: 'deopt: ast-grep binary unavailable' },
    outputFields: ['schema', 'tool', 'metaId', 'ok', 'exitCode', 'deopt', 'deoptReason', 'id', 'language', 'rulePath', 'testPath', 'verified',
      'verifier', 'detail', 'wallMs', 'tokens', 'costUsd'],
    tokens: 0, costUsd: 0,
  };
}

/** Normalizes a language alias (ts|js|py|typescript|javascript|python) to an ast-grep language id. */
export function normalizeLanguage(lang: string): AstGrepLanguage {
  const mapped = LANGUAGE_MAP[lang.trim().toLowerCase()];
  if (mapped === undefined) throw new ScarUsageError(`Unsupported --language "${lang}" (expected ts, js, or py)`);
  return mapped;
}

function normalizeSnippets(raw: string | readonly string[], label: string): readonly string[] {
  const cleaned = (typeof raw === 'string' ? [raw] : [...raw]).map((s) => s.trim()).filter((s) => s.length > 0);
  if (cleaned.length === 0) throw new ScarUsageError(`Missing non-empty ${label} snippet`);
  return cleaned;
}

/** Renders a valid ast-grep rule YAML document from a validated scar definition. */
export function renderRuleYaml(id: string, language: AstGrepLanguage, severity: ScarSeverity, message: string, pattern: string): string {
  return [`id: ${id}`, `language: ${language}`, `severity: ${severity}`, `message: ${yamlStr(message)}`, 'rule:',
    `  pattern: ${yamlStr(pattern)}`, ''].join('\n');
}

/** Renders a valid ast-grep rule-test YAML document asserting valid (good-code) and invalid (bad-code) cases. */
export function renderRuleTestYaml(id: string, goodCases: readonly string[], badCases: readonly string[]): string {
  return [`id: ${id}`, 'valid:', ...goodCases.map((g) => `  - ${yamlStr(g)}`), 'invalid:', ...badCases.map((b) => `  - ${yamlStr(b)}`), ''].join('\n');
}

/** Finds an ast-grep executable on the supplied PATH string, or returns null. */
export function findAstGrepBinary(envPath: string): string | null {
  return envPath.split(delimiter).filter(Boolean).map((dir) => join(dir, 'ast-grep')).find((p) => existsSync(p)) ?? null;
}

/** Parses and validates a JSON scar payload (e.g. from stdin). */
export function parseScarJson(rawJson: string): ScarInput {
  let parsed: unknown;
  try { parsed = parseJson(rawJson); } catch (e: unknown) {
    throw new ScarUsageError(`Invalid JSON scar input: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!isRecord(parsed)) throw new ScarUsageError('JSON scar input must be a JSON object');
  const str = (k: string): string => (typeof parsed[k] === 'string' ? parsed[k] : '');
  const code = (camel: string, kebab: string): string | readonly string[] => {
    const val = parsed[camel] ?? parsed[kebab];
    if (typeof val === 'string') return val;
    return Array.isArray(val) && val.every((x): x is string => typeof x === 'string') ? val : '';
  };
  return {
    id: str('id'), language: str('language'), pattern: str('pattern'), message: str('message'), severity: str('severity') || 'error',
    badCode: code('badCode', 'bad-code'), goodCode: code('goodCode', 'good-code'), outDir: str('outDir') || str('out-dir'),
      allowUnverified: parsed['allowUnverified'] === true,
  };
}

/** Generates an ast-grep rule and test file from a structured scar and verifies it with ast-grep test. */
export function generateScarRule(input: ScarInput): ScarReport {
  const started = performance.now();
  const id = input.id.trim();
  if (!RULE_ID_RE.test(id)) throw new ScarUsageError(`Invalid --id "${id}" (expected kebab-case matching ${RULE_ID_RE.source})`);
  const language = normalizeLanguage(input.language);
  const pattern = input.pattern.trim();
  if (pattern.length === 0) throw new ScarUsageError('Missing non-empty --pattern');
  const message = input.message.trim();
  if (message.length === 0) throw new ScarUsageError('Missing non-empty --message');
  const severityRaw = (input.severity ?? 'error').trim().toLowerCase();
  if (severityRaw !== 'error' && severityRaw !== 'warning') throw new ScarUsageError(`Invalid --severity "${severityRaw}" (expected "error" or "warning")`);
  const badCases = normalizeSnippets(input.badCode, '--bad-code');
  const goodCases = normalizeSnippets(input.goodCode, '--good-code');
  const outDirRaw = input.outDir.trim();
  if (outDirRaw.length === 0) throw new ScarUsageError('Missing non-empty --out-dir');

  const absOutDir = resolve(outDirRaw), rulesDir = join(absOutDir, 'rules'), testsDir = join(absOutDir, 'rule-tests');
  mkdirSync(rulesDir, { recursive: true });
  mkdirSync(testsDir, { recursive: true });
  const sgConfigPath = join(absOutDir, 'sgconfig.yml');
  if (!existsSync(sgConfigPath)) writeFileSync(sgConfigPath, 'ruleDirs:\n  - rules\ntestConfigs:\n  - testDir: rule-tests\n', 'utf8');
  const rulePath = join(rulesDir, `${id}.yml`), testPath = join(testsDir, `${id}-test.yml`);
  writeFileSync(rulePath, renderRuleYaml(id, language, severityRaw, message, pattern), 'utf8');
  writeFileSync(testPath, renderRuleTestYaml(id, goodCases, badCases), 'utf8');

  const astGrepBin = findAstGrepBinary(input.envPath ?? process.env['PATH'] ?? '');
  if (astGrepBin === null) {
    const allow = input.allowUnverified === true;
    return {
      schema: CAST_ABI_SCHEMA, tool: SCAR_TOOL, metaId: SCAR_META_ID, ok: allow, exitCode: allow ? EXIT_OK : EXIT_DEOPT,
      deopt: !allow, deoptReason: allow ? null : 'ast-grep binary not found on PATH', id, language, rulePath, testPath,
      verified: false, verifier: 'unavailable', detail: 'ast-grep binary not found on PATH', wallMs: elapsedMs(started), tokens: 0, costUsd: 0,
    };
  }
  const res = spawnSync(astGrepBin, ['test', '-c', sgConfigPath, '--skip-snapshot-tests', '--color', 'never', '-f', `^${id}$`],
    { cwd: absOutDir, encoding: 'utf8', timeout: 30_000 });
  const verified = res.status === 0 && res.error === undefined;
  const combined = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim().slice(-500);
  return {
    schema: CAST_ABI_SCHEMA, tool: SCAR_TOOL, metaId: SCAR_META_ID, ok: verified, exitCode: verified ? EXIT_OK : EXIT_FAIL,
    deopt: false, deoptReason: null, id, language, rulePath, testPath, verified, verifier: 'ast-grep',
    detail: verified ? null : (combined || 'ast-grep test failed'), wallMs: elapsedMs(started), tokens: 0, costUsd: 0,
  };
}

/** Runs built-in planted-defect negative controls for siso-scar-to-rule. */
export function runScarSelfTest(envPath = process.env['PATH'] ?? ''): ScarSelfTestReport {
  const started = performance.now(), root = mkdtempSync(join(tmpdir(), 'siso-scar-selftest-')), checks: ScarSelfTestCheck[] = [];
  const add = (name: string, ok: boolean, detail: string): void => { checks.push({ name, ok, detail }); };
  const run = (id: string, sub: string, extra: Partial<ScarInput> = {}): ScarReport => generateScarRule({
    id, language: 'ts', pattern: 'eval($X)', message: 'Do not call eval()', badCode: 'eval(userInput)',
    goodCode: 'JSON.parse(userInput)', outDir: join(root, sub), envPath, ...extra,
  });
  try {
    const deoptRes = run('ban-eval-deopt', 'deopt', { badCode: 'eval(input)', goodCode: 'JSON.parse(input)', envPath: '' });
    add('missing-ast-grep-deopt-75', !deoptRes.ok && deoptRes.exitCode === EXIT_DEOPT && deoptRes.deopt && !deoptRes.verified, `exit=${deoptRes.exitCode}`);
    if (findAstGrepBinary(envPath) !== null) {
      const okTs = run('ban-eval-scar', 'valid-ts', { severity: 'error' });
      add('valid-ts-rule-verified', okTs.ok && okTs.exitCode === 0 && okTs.verified, `verified=${String(okTs.verified)}`);
      const badMiss = run('planted-bad-miss', 'bad-miss', { badCode: 'Math.max(1, 2)' });
      add('planted-bad-code-no-trigger-rejected', !badMiss.ok && badMiss.exitCode === EXIT_FAIL && !badMiss.verified, `exit=${badMiss.exitCode}`);
      const goodFp = run('planted-good-false-pos', 'good-fp', { goodCode: 'eval("1+1")' });
      add('planted-good-code-trigger-rejected', !goodFp.ok && goodFp.exitCode === EXIT_FAIL && !goodFp.verified, `exit=${goodFp.exitCode}`);
      const pyIn = { language: 'py', message: 'Avoid eval in Python', severity: 'warning', badCode: 'eval(expr)', goodCode: 'ast.literal_eval(expr)' };
      const okPy = run('ban-py-eval', 'valid-py', pyIn);
      add('valid-py-rule-verified', okPy.ok && okPy.exitCode === 0 && okPy.verified && okPy.language === 'python', `verified=${String(okPy.verified)}`);
    } else {
      const allowIn = { language: 'js', badCode: 'eval(x)', goodCode: 'JSON.parse(x)', allowUnverified: true, envPath: '' };
      const allowRes = run('ban-eval-unverified', 'allow', allowIn);
      add('allow-unverified-emits-files', allowRes.ok && existsSync(allowRes.rulePath) && existsSync(allowRes.testPath), `exit=${allowRes.exitCode}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
  const ok = checks.every((c) => c.ok), wallMs = elapsedMs(started), exitCode = ok ? EXIT_OK : EXIT_FAIL;
  return { schema: CAST_ABI_SCHEMA, tool: SCAR_TOOL, metaId: SCAR_META_ID, selfTest: true, ok, exitCode, checks, wallMs, tokens: 0, costUsd: 0 };
}

/** CLI entry point for bin/siso-scar-to-rule.ts. */
export function main(argv: readonly string[], stdinText?: string): ScarExitCode {
  try {
    const parsed = parseArgs({
      args: [...argv], strict: true, allowPositionals: false,
      options: { id: { type: 'string' }, language: { type: 'string' }, pattern: { type: 'string' }, message: { type: 'string' },
        severity: { type: 'string', default: 'error' }, 'bad-code': { type: 'string', multiple: true }, 'good-code': { type: 'string', multiple: true },
        'out-dir': { type: 'string' }, stdin: { type: 'boolean', default: false }, 'allow-unverified': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false }, schema: { type: 'boolean', default: false },
        'self-test': { type: 'boolean', default: false } },
    });
    if (parsed.values.schema) { process.stdout.write(`${JSON.stringify(getScarSchema(), null, 2)}\n`); return EXIT_OK; }
    if (parsed.values['self-test']) { const r = runScarSelfTest(); process.stdout.write(`${JSON.stringify(r, null, 2)}\n`); return r.exitCode; }
    const useStdin = parsed.values.stdin || (parsed.values.id === undefined && (stdinText !== undefined || !process.stdin.isTTY));
    const input: ScarInput = useStdin
      ? parseScarJson(stdinText ?? readFileSync(0, 'utf8'))
      : { id: parsed.values.id ?? '', language: parsed.values.language ?? '', pattern: parsed.values.pattern ?? '',
        message: parsed.values.message ?? '', severity: parsed.values.severity, badCode: parsed.values['bad-code'] ?? [],
        goodCode: parsed.values['good-code'] ?? [], outDir: parsed.values['out-dir'] ?? '', allowUnverified: parsed.values['allow-unverified'] };
    const report = generateScarRule({ ...input, allowUnverified: input.allowUnverified || parsed.values['allow-unverified'] });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.exitCode;
  } catch (e: unknown) {
    const error = e instanceof Error ? e.message : String(e);
    const errPayload = { schema: CAST_ABI_SCHEMA, tool: SCAR_TOOL, metaId: SCAR_META_ID, ok: false, exitCode: EXIT_USAGE, error, tokens: 0, costUsd: 0 };
    process.stderr.write(`${JSON.stringify(errPayload)}\n`);
    return EXIT_USAGE;
  }
}
