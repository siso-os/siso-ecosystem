// tla-runner: fail-closed tla-ts (TS/JS-to-TLA+) runner, pure-reducer scanner, license verifier and adversarial self-test.
// Zero runtime npm dependencies: resolves `tla` from --tla-path, $SISO_TLA_PATH, repo/local node_modules, or $XDG_DATA_HOME/siso/tla.
// Exit-code contract: 0 = PROVEN (or expected disproof), 1 = COUNTEREXAMPLE (or missed disproof), 2 = UNVERIFIED / SOUNDNESS / USAGE.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { isRecord, parseStrictJson, sha256 } from '../contract/contract.api.ts';

export type FormalExitCode = 0 | 1 | 2;
export type FormalPolarity = 'proof' | 'disproof';
export type TlaLicenseStatus = 'pure-mit' | 'modified-noai-nosaas' | 'missing' | 'unknown';
export type FormalFileStatus = 'proven' | 'disproven' | 'counterexample' | 'unexpected-pass' | 'unverified';

export const DEFAULT_MAX_STORED_VALUES = 2_500_000;
export const STEP_CAPPED_PRAGMA = '@siso-formal-step-capped';
const STEP_CAPPED_LINE_RX = /^\s*\/\/\s*@siso-formal-step-capped\b/m;
export const FORMAL_REPORT_SCHEMA = 'siso.formal-check/1';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.out', 'dist', 'build', 'coverage', 'scratch', 'fixtures', '.next', '.turbo', '.cache',
]);
const CANDIDATE_RX = /(?:^|\/)(?:plan\.ts|[^/]+\.core\.ts|[^/]*(?:lease|lock|outbox|fence|guard|relay|supervisor|state|machine|sync)[^/]*\.ts)$/;
const EXCLUDED_TS_RX = /\.(?:test|spec|tla|d)\.ts$/;
const NODE_IMPORT_RX = /\b(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]node:([^'"]+)['"]/g;
const ASYNC_RX = /\basync\s+(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>)/;
const SKIP_NOTE_RX = /tla-ts calls no |tla-ts can't check|checks \d+ of the \d+ functions|unsupported|skipped/i;
const MIT_HEADER_RX = /Permission is hereby granted, free of charge/i;
const RESTRICT_CLAUSES: readonly RegExp[] = [
  /require prior written\s+permission/i,
  /training,\s*fine-tuning,\s*or evaluation data/i,
  /paid,\s*hosted,\s*or\s+managed product or service/i,
];

export interface TlaLicenseInspection {
  readonly status: TlaLicenseStatus;
  readonly packageJsonLicense: string | null;
  readonly version: string | null;
  readonly licenseFile: string | null;
  readonly restrictions: readonly string[];
}

export interface ResolvedTlaPackage {
  readonly ok: true;
  readonly entryPath: string;
  readonly packageDir: string;
  readonly license: TlaLicenseInspection;
}

export interface UnresolvedTlaPackage {
  readonly ok: false;
  readonly error: string;
}

export type TlaResolution = ResolvedTlaPackage | UnresolvedTlaPackage;

export interface FormalCandidate {
  readonly path: string;
  readonly directImportReady: boolean;
  readonly nodeImports: readonly string[];
  readonly hasAsync: boolean;
}

export interface FormalScanReport {
  readonly repoDir: string;
  readonly tlaModels: readonly string[];
  readonly quintSpecs: readonly string[];
  readonly candidates: readonly FormalCandidate[];
}

export interface ExportCounts {
  readonly functions: number;
  readonly called: number;
}

export interface SoundnessCheck {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly exportCounts: ExportCounts | null;
  readonly notes: readonly string[];
}

export interface FormattedTraceStep {
  readonly step: number;
  readonly action: string;
  readonly label?: string;
  readonly state: Readonly<Record<string, string>>;
}

export interface FormalFileResult {
  readonly file: string;
  readonly sourceSha256: string;
  readonly polarity: FormalPolarity;
  readonly status: FormalFileStatus;
  readonly rawStatus: string;
  readonly originalCheckDeadlock: boolean | null;
  readonly checkDeadlock: boolean;
  readonly stepCappedPragma: boolean;
  readonly compileMs: number;
  readonly checkMs: number;
  readonly generatedStates: number;
  readonly distinctStates: number;
  readonly depth: number;
  readonly exportCounts: ExportCounts | null;
  readonly invariants: readonly string[];
  readonly properties: readonly string[];
  readonly soundnessReasons: readonly string[];
  readonly violationName?: string;
  readonly trace?: readonly FormattedTraceStep[];
  readonly error?: string;
}

export interface FormalCheckReport {
  readonly schema: typeof FORMAL_REPORT_SCHEMA;
  readonly ok: boolean;
  readonly exitCode: FormalExitCode;
  readonly polarity: FormalPolarity;
  readonly repoDir: string;
  readonly tlaVersion: string | null;
  readonly licenseStatus: TlaLicenseStatus | null;
  readonly files: readonly FormalFileResult[];
  readonly error?: string;
}

export interface SelfTestCheck {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface SelfTestReport {
  readonly ok: boolean;
  readonly checks: readonly SelfTestCheck[];
}

export interface FormalStatusReport {
  readonly repoDir: string;
  readonly tla: TlaResolution;
  readonly quint: {
    readonly binary: string | null;
    readonly veilReady: boolean;
    readonly veilDetail: string;
  };
  readonly inventory: FormalScanReport;
}

export interface TlaCompiledLike {
  readonly source: string;
  readonly config: string;
  readonly loadModule?: (name: string) => string | undefined;
  readonly preparedModules?: readonly unknown[];
  readonly learnKeys?: unknown;
  readonly answerHost?: unknown;
  readonly notes?: readonly unknown[];
  readonly exportCounts?: unknown;
}

export interface TlaModelConfigLike {
  checkDeadlock: boolean;
  readonly invariants?: readonly string[];
  readonly properties?: readonly string[];
}

export interface TlaTraceStepLike {
  readonly action?: string;
  readonly label?: string;
  readonly state?: Readonly<Record<string, unknown>>;
}

export interface TlaCheckResultLike {
  readonly status: string;
  readonly generatedStates?: number;
  readonly distinctStates?: number;
  readonly depth?: number;
  readonly violation?: {
    readonly name?: string;
    readonly trace?: readonly TlaTraceStepLike[];
  };
  readonly failure?: {
    readonly message?: string;
  };
}

export interface TlaEngine {
  readonly compile: (opts: { readonly source: string; readonly fileName: string }) => Promise<TlaCompiledLike>;
  readonly parseConfig: (source: string) => TlaModelConfigLike;
  readonly check: (opts: Readonly<Record<string, unknown>>) => Promise<TlaCheckResultLike>;
  readonly formatValue: (value: unknown) => string;
}

export interface CheckTlaOptions {
  readonly repoDir: string;
  readonly files?: readonly string[];
  readonly tlaPath?: string;
  readonly polarity?: FormalPolarity;
  readonly checkDeadlock?: boolean;
  readonly maxStoredValues?: number;
  readonly workers?: number;
  readonly allowModifiedLicense?: boolean;
  /** Test seam: inject a stubbed or pre-loaded tla engine instead of importing from disk. */
  readonly engine?: TlaEngine;
  readonly engineMeta?: { readonly version: string | null; readonly licenseStatus: TlaLicenseStatus };
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Inspects a resolved `tla` package directory's LICENSE text (not just package.json) to catch NoAI/NoSaaS modifications. */
export function inspectTlaLicenseText(
  licenseText: string | null,
  pkgLicense: string | null = null,
  version: string | null = null,
  licenseFile: string | null = null,
): TlaLicenseInspection {
  if (licenseText === null) {
    return { status: 'missing', packageJsonLicense: pkgLicense, version, licenseFile, restrictions: [] };
  }
  const restrictions: string[] = [];
  for (const rx of RESTRICT_CLAUSES) {
    const m = rx.exec(licenseText);
    if (m) restrictions.push(m[0]);
  }
  if (restrictions.length > 0) {
    return { status: 'modified-noai-nosaas', packageJsonLicense: pkgLicense, version, licenseFile, restrictions };
  }
  const status: TlaLicenseStatus = MIT_HEADER_RX.test(licenseText) ? 'pure-mit' : 'unknown';
  return { status, packageJsonLicense: pkgLicense, version, licenseFile, restrictions };
}

export function inspectTlaLicense(packageDir: string): TlaLicenseInspection {
  const pkgPath = join(packageDir, 'package.json');
  let pkgLicense: string | null = null;
  let version: string | null = null;
  if (existsSync(pkgPath)) {
    const parsed = parseStrictJson(readFileSync(pkgPath, 'utf8'));
    if (parsed.ok && isRecord(parsed.value)) {
      if (typeof parsed.value['license'] === 'string') pkgLicense = parsed.value['license'];
      if (typeof parsed.value['version'] === 'string') version = parsed.value['version'];
    }
  }
  const candidates = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'];
  for (const name of candidates) {
    const abs = join(packageDir, name);
    if (existsSync(abs) && lstatSync(abs).isFile()) {
      return inspectTlaLicenseText(readFileSync(abs, 'utf8'), pkgLicense, version, name);
    }
  }
  return inspectTlaLicenseText(null, pkgLicense, version, null);
}

function findPackageRoot(entryOrDir: string): string | null {
  let cur = lstatSync(entryOrDir).isDirectory() ? entryOrDir : dirname(entryOrDir);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(cur, 'package.json'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveEntryFromDir(pkgDir: string): string | null {
  const pkgPath = join(pkgDir, 'package.json');
  if (existsSync(pkgPath)) {
    const parsed = parseStrictJson(readFileSync(pkgPath, 'utf8'));
    if (parsed.ok && isRecord(parsed.value)) {
      const exp = parsed.value['exports'];
      const dot = isRecord(exp) ? exp['.'] : undefined;
      const imp = isRecord(dot) && typeof dot['import'] === 'string' ? dot['import']
        : typeof dot === 'string' ? dot
          : typeof parsed.value['main'] === 'string' ? parsed.value['main'] : undefined;
      if (imp !== undefined) {
        const candidate = resolve(pkgDir, imp);
        if (existsSync(candidate) && lstatSync(candidate).isFile()) return candidate;
      }
    }
  }
  for (const fallback of ['dist/index.js', 'index.js', 'index.mjs']) {
    const abs = join(pkgDir, fallback);
    if (existsSync(abs) && lstatSync(abs).isFile()) return abs;
  }
  return null;
}

function resolveExplicitTla(rawPath: string): TlaResolution {
  const abs = resolve(rawPath);
  if (!existsSync(abs)) return { ok: false, error: `tla path does not exist: ${abs}` };
  const real = realpathSync(abs);
  const pkgDir = findPackageRoot(real);
  const entry = lstatSync(real).isDirectory() ? resolveEntryFromDir(real) : real;
  if (entry === null) return { ok: false, error: `no JS entrypoint found under ${real}` };
  const dir = pkgDir ?? dirname(entry);
  return { ok: true, entryPath: entry, packageDir: dir, license: inspectTlaLicense(dir) };
}

function tryNodeResolve(fromFile: string): TlaResolution | null {
  try {
    const req = createRequire(fromFile);
    const entry = req.resolve('tla');
    const pkgDir = findPackageRoot(entry) ?? dirname(entry);
    return { ok: true, entryPath: entry, packageDir: pkgDir, license: inspectTlaLicense(pkgDir) };
  } catch {
    return null;
  }
}

export function resolveTlaPackage(opts: { readonly repoDir: string; readonly tlaPath?: string }): TlaResolution {
  const explicit = opts.tlaPath ?? process.env['SISO_TLA_PATH'];
  if (explicit !== undefined && explicit.trim() !== '') return resolveExplicitTla(explicit.trim());
  const fromRepo = tryNodeResolve(join(resolve(opts.repoDir), 'package.json'));
  if (fromRepo !== null) return fromRepo;
  const fromSelf = tryNodeResolve(import.meta.url);
  if (fromSelf !== null) return fromSelf;
  const xdgData = process.env['XDG_DATA_HOME']?.trim() || join(homedir(), '.local', 'share');
  const userCache = join(xdgData, 'siso', 'tla', 'node_modules', 'tla');
  if (existsSync(userCache)) return resolveExplicitTla(userCache);
  return {
    ok: false,
    error: 'tla package not found; install tla@0.0.22 (repo or $XDG_DATA_HOME/siso/tla) or pass --tla-path / SISO_TLA_PATH',
  };
}

function walkRepo(root: string, relDir: string, out: string[]): void {
  const absDir = relDir === '' ? root : join(root, relDir);
  type EntryLike = { readonly name: string; readonly isDirectory: () => boolean; readonly isFile: () => boolean; readonly isSymbolicLink: () => boolean };
  let entries: readonly EntryLike[];
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isSymbolicLink() || SKIP_DIRS.has(e.name)) continue;
    const rel = relDir === '' ? e.name : `${relDir}/${e.name}`;
    if (e.isDirectory()) walkRepo(root, rel, out);
    else if (e.isFile()) out.push(rel);
  }
}

export function scanFormalTargets(repoDir: string): FormalScanReport {
  const root = resolve(repoDir);
  const raw: string[] = [];
  walkRepo(root, '', raw);
  const all = raw.toSorted(byCodeUnit);
  const tlaModels: string[] = [];
  const quintSpecs: string[] = [];
  const candidates: FormalCandidate[] = [];
  for (const rel of all) {
    if (rel.endsWith('.tla.ts')) {
      tlaModels.push(rel);
    } else if (rel.endsWith('.qnt')) {
      quintSpecs.push(rel);
    } else if (rel.endsWith('.ts') && !EXCLUDED_TS_RX.test(rel) && CANDIDATE_RX.test(rel)) {
      const src = readFileSync(join(root, rel), 'utf8');
      const nodeImports = [...new Set([...src.matchAll(NODE_IMPORT_RX)].map((m) => `node:${m[1] ?? ''}`))].toSorted(byCodeUnit);
      const hasAsync = ASYNC_RX.test(src);
      candidates.push({ path: rel, directImportReady: nodeImports.length === 0 && !hasAsync, nodeImports, hasAsync });
    }
  }
  return { repoDir: root, tlaModels, quintSpecs, candidates };
}

function parseExportCounts(raw: unknown): ExportCounts | null {
  if (!isRecord(raw)) return null;
  const fns = raw['functions'];
  const called = raw['called'];
  if (typeof fns === 'number' && typeof called === 'number') return { functions: fns, called };
  return null;
}

/** Fail-closed soundness check on tla-ts compile output: catches silent async/any/oversized-param skips. */
export function inspectCompileSoundness(spec: TlaCompiledLike): SoundnessCheck {
  const reasons: string[] = [];
  const apiNotes = Array.isArray(spec.notes)
    ? spec.notes.map((n) => (typeof n === 'string' ? n : JSON.stringify(n))).filter((s) => s.trim() !== '')
    : [];
  const srcNotes = spec.source.split('\n').filter((line) => SKIP_NOTE_RX.test(line)).map((l) => l.trim());
  const notes = [...new Set([...apiNotes, ...srcNotes])];
  if (apiNotes.length > 0) reasons.push(`tla-ts reported ${apiNotes.length} compile note(s): ${apiNotes[0] ?? ''}`);
  for (const line of srcNotes) {
    if (!apiNotes.includes(line)) reasons.push(`generated TLA+ contains skip diagnostic: ${line}`);
  }
  const counts = parseExportCounts(spec.exportCounts);
  if (counts !== null) {
    if (counts.functions === 0) reasons.push('spec exported 0 checkable functions (vacuous model)');
    else if (counts.called < counts.functions) {
      reasons.push(`tla-ts skipped exports: called ${counts.called} of ${counts.functions} functions`);
    }
  }
  return { ok: reasons.length === 0, reasons, exportCounts: counts, notes };
}

async function loadTlaEngine(entryPath: string): Promise<TlaEngine> {
  const mod: unknown = await import(pathToFileURL(entryPath).href);
  if (!isRecord(mod)) throw new TypeError(`tla module at ${entryPath} did not export an object`);
  const { compile, parseConfig, check, formatValue } = mod;
  if (typeof compile !== 'function' || typeof parseConfig !== 'function'
    || typeof check !== 'function' || typeof formatValue !== 'function') {
    throw new TypeError(`tla module at ${entryPath} missing compile/parseConfig/check/formatValue`);
  }
  return {
    compile: compile as TlaEngine['compile'],
    parseConfig: parseConfig as TlaEngine['parseConfig'],
    check: check as TlaEngine['check'],
    formatValue: formatValue as TlaEngine['formatValue'],
  };
}

function formatTrace(trace: readonly TlaTraceStepLike[] | undefined, formatValue: (v: unknown) => string): FormattedTraceStep[] | undefined {
  if (!trace || trace.length === 0) return undefined;
  return trace.map((step, idx) => {
    const state: Record<string, string> = {};
    for (const [k, v] of Object.entries(step.state ?? {})) {
      try { state[k] = formatValue(v); } catch { state[k] = String(v); }
    }
    return {
      step: idx + 1,
      action: step.action ?? '<Init>',
      ...(step.label === undefined ? {} : { label: String(step.label) }),
      state,
    };
  });
}

export function classifyOutcome(rawStatus: string, polarity: FormalPolarity): FormalFileStatus {
  if (rawStatus === 'error') return 'unverified';
  if (polarity === 'proof') return rawStatus === 'success' ? 'proven' : 'counterexample';
  return rawStatus === 'success' ? 'unexpected-pass' : 'disproven';
}

async function checkSingleFile(
  engine: TlaEngine,
  repoRoot: string,
  absFile: string,
  opts: {
    readonly polarity: FormalPolarity;
    readonly explicitCheckDeadlock: boolean | undefined;
    readonly maxStoredValues: number;
    readonly workers: number;
  },
): Promise<FormalFileResult> {
  const relFile = relative(repoRoot, absFile) || absFile;
  if (!existsSync(absFile) || !lstatSync(absFile).isFile()) {
    return {
      file: relFile, sourceSha256: '', polarity: opts.polarity, status: 'unverified', rawStatus: 'missing',
      originalCheckDeadlock: null, checkDeadlock: opts.explicitCheckDeadlock ?? true, stepCappedPragma: false,
      compileMs: 0, checkMs: 0, generatedStates: 0, distinctStates: 0, depth: 0, exportCounts: null,
      invariants: [], properties: [], soundnessReasons: [`file not found: ${absFile}`], error: `file not found: ${absFile}`,
    };
  }
  const bytes = readFileSync(absFile);
  const source = bytes.toString('utf8');
  const sourceSha256 = sha256(bytes);
  const stepCappedPragma = STEP_CAPPED_LINE_RX.test(source);
  const effectiveDeadlock = opts.explicitCheckDeadlock ?? !stepCappedPragma;

  const t0 = performance.now();
  let spec: TlaCompiledLike;
  try {
    spec = await engine.compile({ source, fileName: absFile });
  } catch (e) {
    return {
      file: relFile, sourceSha256, polarity: opts.polarity, status: 'unverified', rawStatus: 'compile-error',
      originalCheckDeadlock: null, checkDeadlock: effectiveDeadlock, stepCappedPragma,
      compileMs: Number((performance.now() - t0).toFixed(1)), checkMs: 0, generatedStates: 0, distinctStates: 0,
      depth: 0, exportCounts: null, invariants: [], properties: [],
      soundnessReasons: [`compile failed: ${errMsg(e)}`], error: errMsg(e),
    };
  }
  const compileMs = Number((performance.now() - t0).toFixed(1));
  const soundness = inspectCompileSoundness(spec);
  if (!soundness.ok) {
    return {
      file: relFile, sourceSha256, polarity: opts.polarity, status: 'unverified', rawStatus: 'soundness-rejected',
      originalCheckDeadlock: null, checkDeadlock: effectiveDeadlock, stepCappedPragma,
      compileMs, checkMs: 0, generatedStates: 0, distinctStates: 0, depth: 0, exportCounts: soundness.exportCounts,
      invariants: [], properties: [], soundnessReasons: soundness.reasons,
    };
  }
  const config = engine.parseConfig(spec.config);
  const originalCheckDeadlock = config.checkDeadlock;
  config.checkDeadlock = effectiveDeadlock;
  const invariants = [...(config.invariants ?? [])];
  const properties = [...(config.properties ?? [])];
  if (invariants.length === 0 && properties.length === 0 && !effectiveDeadlock) {
    return {
      file: relFile, sourceSha256, polarity: opts.polarity, status: 'unverified', rawStatus: 'vacuous-spec',
      originalCheckDeadlock, checkDeadlock: effectiveDeadlock, stepCappedPragma,
      compileMs, checkMs: 0, generatedStates: 0, distinctStates: 0, depth: 0, exportCounts: soundness.exportCounts,
      invariants, properties, soundnessReasons: ['spec defines 0 invariants, 0 properties and deadlock checking is off'],
    };
  }

  const t1 = performance.now();
  let result: TlaCheckResultLike;
  try {
    result = await engine.check({
      source: spec.source,
      config,
      ...(spec.loadModule === undefined ? {} : { loadModule: spec.loadModule }),
      ...(spec.preparedModules === undefined ? {} : { preparedModules: spec.preparedModules }),
      ...(spec.learnKeys === undefined ? {} : { learnKeys: spec.learnKeys }),
      ...(spec.answerHost === undefined ? {} : { answerHost: spec.answerHost }),
      workers: opts.workers,
      maxStoredValues: opts.maxStoredValues,
    });
  } catch (e) {
    return {
      file: relFile, sourceSha256, polarity: opts.polarity, status: 'unverified', rawStatus: 'check-error',
      originalCheckDeadlock, checkDeadlock: effectiveDeadlock, stepCappedPragma,
      compileMs, checkMs: Number((performance.now() - t1).toFixed(1)), generatedStates: 0, distinctStates: 0,
      depth: 0, exportCounts: soundness.exportCounts, invariants, properties,
      soundnessReasons: [`model check threw: ${errMsg(e)}`], error: errMsg(e),
    };
  }
  const checkMs = Number((performance.now() - t1).toFixed(1));
  const status = classifyOutcome(result.status, opts.polarity);
  const trace = formatTrace(result.violation?.trace, engine.formatValue);
  const violationName = result.violation?.name;
  const failureMsg = result.failure?.message;
  return {
    file: relFile,
    sourceSha256,
    polarity: opts.polarity,
    status,
    rawStatus: result.status,
    originalCheckDeadlock,
    checkDeadlock: effectiveDeadlock,
    stepCappedPragma,
    compileMs,
    checkMs,
    generatedStates: result.generatedStates ?? 0,
    distinctStates: result.distinctStates ?? 0,
    depth: result.depth ?? 0,
    exportCounts: soundness.exportCounts,
    invariants,
    properties,
    soundnessReasons: [],
    ...(violationName === undefined ? {} : { violationName }),
    ...(trace === undefined ? {} : { trace }),
    ...(failureMsg === undefined ? {} : { error: failureMsg }),
  };
}

/** Runs async tasks strictly one at a time (tla-ts forbids concurrent check() calls) without await-in-loop. */
async function runSequential<T, R>(items: readonly T[], fn: (item: T) => Promise<R>, idx = 0, acc: R[] = []): Promise<R[]> {
  if (idx >= items.length) return acc;
  const item = items[idx];
  if (item === undefined) return acc;
  acc.push(await fn(item));
  return runSequential(items, fn, idx + 1, acc);
}

export async function checkTlaFiles(opts: CheckTlaOptions): Promise<FormalCheckReport> {
  const repoRoot = resolve(opts.repoDir);
  const polarity: FormalPolarity = opts.polarity ?? 'proof';
  const maxStoredValues = opts.maxStoredValues ?? DEFAULT_MAX_STORED_VALUES;
  const workers = opts.workers ?? 1;
  const rawTargets = opts.files !== undefined && opts.files.length > 0
    ? opts.files.map((f) => resolve(repoRoot, f))
    : scanFormalTargets(repoRoot).tlaModels.map((rel) => join(repoRoot, rel));

  // open-ontologies #456 anti-vacuity gate: zero targets MUST exit 2, never silent 0.
  if (rawTargets.length === 0) {
    return {
      schema: FORMAL_REPORT_SCHEMA, ok: false, exitCode: 2, polarity, repoDir: repoRoot,
      tlaVersion: null, licenseStatus: null, files: [],
      error: 'NO_TARGETS: found 0 *.tla.ts files to check (refusing vacuous pass)',
    };
  }

  let engine: TlaEngine;
  let tlaVersion: string | null;
  let licenseStatus: TlaLicenseStatus;
  if (opts.engine !== undefined) {
    engine = opts.engine;
    tlaVersion = opts.engineMeta?.version ?? 'injected';
    licenseStatus = opts.engineMeta?.licenseStatus ?? 'pure-mit';
  } else {
    const resolved = resolveTlaPackage(opts.tlaPath === undefined ? { repoDir: repoRoot } : { repoDir: repoRoot, tlaPath: opts.tlaPath });
    if (!resolved.ok) {
      return {
        schema: FORMAL_REPORT_SCHEMA, ok: false, exitCode: 2, polarity, repoDir: repoRoot,
        tlaVersion: null, licenseStatus: null, files: [], error: resolved.error,
      };
    }
    tlaVersion = resolved.license.version;
    licenseStatus = resolved.license.status;
    if (licenseStatus !== 'pure-mit' && opts.allowModifiedLicense !== true) {
      return {
        schema: FORMAL_REPORT_SCHEMA, ok: false, exitCode: 2, polarity, repoDir: repoRoot,
        tlaVersion, licenseStatus, files: [],
        error: `LICENSE_BLOCKED: tla@${tlaVersion ?? '?'} LICENSE is "${licenseStatus}"`
          + ' (pin pure-MIT tla@0.0.22 or pass --allow-modified-license after written permission)',
      };
    }
    try {
      engine = await loadTlaEngine(resolved.entryPath);
    } catch (e) {
      return {
        schema: FORMAL_REPORT_SCHEMA, ok: false, exitCode: 2, polarity, repoDir: repoRoot,
        tlaVersion, licenseStatus, files: [], error: `failed to load tla: ${errMsg(e)}`,
      };
    }
  }

  const results = await runSequential(rawTargets, (abs) => checkSingleFile(engine, repoRoot, abs, {
    polarity,
    explicitCheckDeadlock: opts.checkDeadlock,
    maxStoredValues,
    workers,
  }));

  const hasUnverified = results.some((r) => r.status === 'unverified');
  const hasViolation = results.some((r) => r.status === 'counterexample' || r.status === 'unexpected-pass');
  const exitCode: FormalExitCode = hasUnverified ? 2 : hasViolation ? 1 : 0;
  return {
    schema: FORMAL_REPORT_SCHEMA,
    ok: exitCode === 0,
    exitCode,
    polarity,
    repoDir: repoRoot,
    tlaVersion,
    licenseStatus,
    files: results,
  };
}

/** Clean-room adversarial self-test proving every fail-closed gate bites before trusting any check run. */
export async function runFormalSelfTest(): Promise<SelfTestReport> {
  const checks: SelfTestCheck[] = [];

  const zero = await checkTlaFiles({ repoDir: '/nonexistent-formal-self-test-dir', files: [] });
  checks.push({
    id: 'zero-target-refusal',
    ok: zero.exitCode === 2 && (zero.error ?? '').includes('NO_TARGETS'),
    detail: `exit=${zero.exitCode} error=${zero.error ?? 'none'}`,
  });

  const skipSoundness = inspectCompileSoundness({
    source: '---- MODULE M ----\n\\* tla-ts calls no async function\n====',
    config: 'INIT Init\nNEXT Next\nINVARIANT Inv',
    notes: ['tla-ts calls no async function asyncOp'],
    exportCounts: { functions: 3, called: 2 },
  });
  checks.push({
    id: 'silent-skip-rejection',
    ok: !skipSoundness.ok && skipSoundness.reasons.length >= 2,
    detail: `ok=${String(skipSoundness.ok)} reasons=${skipSoundness.reasons.length}`,
  });

  const modLic = inspectTlaLicenseText(
    'Permission is hereby granted, free of charge.\nThe following uses require prior written permission:\n'
    + '1. training, fine-tuning, or evaluation data.',
    'MIT', '0.0.22-dev', 'LICENSE',
  );
  const cleanLic = inspectTlaLicenseText('MIT License\nPermission is hereby granted, free of charge, to any person.', 'MIT', '0.0.22', 'LICENSE');
  checks.push({
    id: 'license-trap-detection',
    ok: modLic.status === 'modified-noai-nosaas' && cleanLic.status === 'pure-mit',
    detail: `modified=${modLic.status} clean=${cleanLic.status}`,
  });

  const disproofHit = classifyOutcome('invariant-violation', 'disproof');
  const disproofMiss = classifyOutcome('success', 'disproof');
  const proofMiss = classifyOutcome('invariant-violation', 'proof');
  checks.push({
    id: 'polarity-semantics',
    ok: disproofHit === 'disproven' && disproofMiss === 'unexpected-pass' && proofMiss === 'counterexample',
    detail: `disproofHit=${disproofHit} disproofMiss=${disproofMiss} proofMiss=${proofMiss}`,
  });

  let observedDeadlockFlag = false;
  const stubEngine: TlaEngine = {
    compile: async () => ({ source: 'MODULE M', config: 'CHECK_DEADLOCK FALSE', notes: [], exportCounts: { functions: 1, called: 1 } }),
    parseConfig: () => ({ checkDeadlock: false, invariants: ['Inv'], properties: [] }),
    check: async (o) => {
      const cfg = o['config'];
      observedDeadlockFlag = isRecord(cfg) && cfg['checkDeadlock'] === true;
      return { status: 'success', generatedStates: 2, distinctStates: 2, depth: 1 };
    },
    formatValue: (v) => String(v),
  };
  const selfFile = realpathSync(new URL(import.meta.url));
  const dlRun = await checkTlaFiles({ repoDir: dirname(selfFile), files: [selfFile], engine: stubEngine });
  checks.push({
    id: 'deadlock-default-enforced',
    ok: dlRun.exitCode === 0 && observedDeadlockFlag && dlRun.files[0]?.originalCheckDeadlock === false
      && dlRun.files[0]?.checkDeadlock === true,
    detail: `exit=${dlRun.exitCode} flipped=${String(observedDeadlockFlag)}`,
  });

  return { ok: checks.every((c) => c.ok), checks };
}

export function checkFormalStatus(repoDir: string, opts: { readonly tlaPath?: string } = {}): FormalStatusReport {
  const root = resolve(repoDir);
  const tla = resolveTlaPackage(opts.tlaPath === undefined ? { repoDir: root } : { repoDir: root, tlaPath: opts.tlaPath });
  const localQuint = join(root, 'node_modules', '.bin', 'quint');
  const quintBin = existsSync(localQuint) ? localQuint : 'quint';
  const probe = spawnSync(quintBin, ['veil', 'status'], { cwd: root, encoding: 'utf8', timeout: 15_000 });
  const hasQuint = probe.error === undefined;
  const veilDetail = hasQuint ? `${probe.stdout}${probe.stderr}`.trim() : (probe.error?.message ?? 'quint not found');
  return {
    repoDir: root,
    tla,
    quint: {
      binary: hasQuint ? quintBin : null,
      veilReady: hasQuint && probe.status === 0,
      veilDetail,
    },
    inventory: scanFormalTargets(root),
  };
}
