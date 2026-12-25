// upstream trace-lock (upstream.trace-lock/1): locks a repeated green agent tool-call trace into a
// deterministic, 0-LLM-token executable Spell manifest with fail-closed secret scanning,
// path-glob containment, SHA-256 spell + input-tree digests, and deterministic replay.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { findSecrets, isRecord, parseJson, redact, sha256 } from './contract-shim.ts';
import { compileTrace, type BranchCoverage } from './compiler.ts';
import { type Args, type Argument, type Binding, type Effect, type TraceStep, type Value } from './def-use.ts';

export const TRACE_LOCK_SCHEMA = 'upstream.trace-lock/1';
const SHA256_HEX = /^[0-9a-f]{64}$/;
const BEARER_RE = /\bBearer\s+([A-Za-z0-9._~+/-]{20,})/g;
const ENV_SECRET_RE = /\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)=([^\s'"`]{12,})/g;
const WRITE_KEYS = new Set(['writePath', 'out', 'output', 'dest', 'target']);
const READ_KEYS = new Set(['readPath', 'src', 'input']);
const NEUTRAL_PATH_KEYS = new Set(['path', 'file']);

export type ParamType = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object';

export interface ParamSchemaEntry {
  readonly name: string;
  readonly type: ParamType;
  readonly required: boolean;
}

export interface AllowedPaths {
  readonly read: readonly string[];
  readonly write: readonly string[];
}

export interface LockedStep {
  readonly step: number;
  readonly tool: string;
  readonly sideEffect: Effect;
  readonly args: readonly Argument[];
  readonly commandTemplate: string;
  readonly expectedExitCode: number;
}

export interface SpellManifest {
  readonly schema: typeof TRACE_LOCK_SCHEMA;
  readonly name: string;
  readonly llmTokens: 0;
  readonly inputSchema: readonly ParamSchemaEntry[];
  readonly allowedPaths: AllowedPaths;
  readonly steps: readonly LockedStep[];
  readonly source: string;
  readonly sourceSeal: string;
  readonly inputTreeDigest: string;
  readonly spellDigest: string;
}

export interface TraceLockOptions {
  readonly name: string;
  readonly inputs?: Args;
  readonly coverage?: Readonly<Record<number, BranchCoverage>>;
  readonly allowedPaths?: Partial<AllowedPaths>;
  readonly inputTreeDigest: string;
  readonly expectedExitCodes?: Readonly<Record<number, number>>;
}

export type LockResult =
  | { readonly ok: true; readonly spell: SpellManifest }
  | {
    readonly ok: false;
    readonly reason: 'SECRET_DETECTED' | 'INVALID_INPUT' | 'COMPILE_FAILED' | 'PATH_VIOLATION';
    readonly detail: string;
    readonly findings?: readonly string[];
  };

export interface VerifySpellOptions {
  readonly expectedInputTreeDigest?: string;
}

export type VerifySpellResult =
  | { readonly ok: true; readonly spellDigest: string }
  | {
    readonly ok: false;
    readonly reason: 'INVALID_SCHEMA' | 'DIGEST_MISMATCH' | 'SEAL_MISMATCH' | 'TREE_DRIFT' | 'SECRET_DETECTED' | 'INVALID_PATH_GLOB';
    readonly detail: string;
  };

export interface StepRunRequest {
  readonly step: number;
  readonly tool: string;
  readonly sideEffect: Effect;
  readonly args: Args;
  readonly command: string;
  readonly expectedExitCode: number;
}

export interface StepRunOutcome {
  readonly exitCode: number;
  readonly output: Value;
}

export type StepRunner = (req: StepRunRequest) => StepRunOutcome | Promise<StepRunOutcome>;

export interface ReplayOptions {
  readonly inputs?: Args;
  readonly currentTreeDigest?: string;
  readonly runner: StepRunner;
}

export type ReplayResult =
  | { readonly ok: true; readonly outputs: Readonly<Record<number, Value>>; readonly result: Value; readonly stepsRun: number }
  | {
    readonly ok: false;
    readonly reason: 'VERIFY_FAILED' | 'INPUT_INVALID' | 'PATH_ESCAPE' | 'SECRET_DETECTED' | 'NON_ZERO_EXIT' | 'RUNNER_ERROR';
    readonly step?: number;
    readonly exitCode?: number;
    readonly detail: string;
  };

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).toSorted();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`).join(',')}}`;
}

function scanTextForSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const h of findSecrets(text)) hits.push(`${h.id}:${redact(h.match)}`);
  for (const m of text.matchAll(BEARER_RE)) hits.push(`bearer-token:${redact(m[1] ?? '')}`);
  for (const m of text.matchAll(ENV_SECRET_RE)) hits.push(`env-secret:${redact(m[1] ?? '')}`);
  return hits;
}

function scanValueForSecrets(value: unknown, where: string, out: string[]): void {
  if (typeof value === 'string') {
    for (const hit of scanTextForSecrets(value)) out.push(`${where}:${hit}`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) scanValueForSecrets(value[i], `${where}[${i}]`, out);
    return;
  }
  if (isRecord(value)) {
    for (const k of Object.keys(value).toSorted()) scanValueForSecrets(value[k], `${where}.${k}`, out);
  }
}

export function isSafeRelativePath(candidate: string): boolean {
  if (candidate.length === 0 || candidate.includes('\0') || candidate.includes('\\')) return false;
  if (candidate.startsWith('/') || /^[A-Za-z]:/.test(candidate)) return false;
  return !candidate.split('/').includes('..');
}

function matchSegment(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let star = -1;
  let match = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      star = pi;
      match = ti;
      pi++;
    } else if (star !== -1) {
      pi = star + 1;
      match++;
      ti = match;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

export function matchPathGlob(pattern: string, candidate: string): boolean {
  if (!isSafeRelativePath(pattern) || !isSafeRelativePath(candidate)) return false;
  const pSegs = pattern.split('/');
  const cSegs = candidate.split('/');
  const memo = new Map<string, boolean>();
  const go = (pi: number, ci: number): boolean => {
    const key = `${pi}:${ci}`;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let ok = false;
    if (pi === pSegs.length) ok = ci === cSegs.length;
    else if (pSegs[pi] === '**') ok = go(pi + 1, ci) || (ci < cSegs.length && go(pi, ci + 1));
    else if (ci < cSegs.length && matchSegment(pSegs[pi] ?? '', cSegs[ci] ?? '')) ok = go(pi + 1, ci + 1);
    memo.set(key, ok);
    return ok;
  };
  return go(0, 0);
}

function paramTypeOf(value: Value): ParamType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return t;
  return 'object';
}

function collectStrings(value: Value, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
}

function extractStepPaths(args: Args, sideEffect: Effect): { readonly read: string[]; readonly write: string[] } {
  const read: string[] = [];
  const write: string[] = [];
  for (const key of Object.keys(args).toSorted()) {
    const val = args[key];
    if (val === undefined) continue;
    if (WRITE_KEYS.has(key)) collectStrings(val, write);
    else if (READ_KEYS.has(key)) collectStrings(val, read);
    else if (NEUTRAL_PATH_KEYS.has(key)) collectStrings(val, sideEffect === 'none' ? read : write);
  }
  return { read, write };
}

function renderBindingTemplate(binding: Binding): string {
  if (binding.kind === 'constant') return JSON.stringify(binding.value);
  if (binding.kind === 'residual_llm') return '${residual_llm}';
  const ref = binding.source.producer === null
    ? `inputs.${binding.source.path.join('.')}`
    : `steps.${binding.source.producer}.${binding.source.path.join('.')}`;
  return binding.kind === 'transform' ? `${binding.prefix}\${${ref}}${binding.suffix}` : `\${${ref}}`;
}

function buildCommandTemplate(tool: string, args: readonly Argument[]): string {
  const cmdArg = args.find((a) => a.path.length === 1 && (a.path[0] === 'cmd' || a.path[0] === 'command'));
  if (cmdArg !== undefined) return renderBindingTemplate(cmdArg.binding);
  const parts = args.map((a) => `${a.path.join('.')}=${renderBindingTemplate(a.binding)}`);
  return `${tool}(${parts.join(', ')})`;
}

function buildRuntimeCommand(tool: string, args: Args): string {
  const cmd = args['cmd'] ?? args['command'];
  if (typeof cmd === 'string') return cmd;
  const parts = Object.keys(args).toSorted().map((k) => `${k}=${JSON.stringify(args[k])}`);
  return `${tool}(${parts.join(', ')})`;
}

function computeSpellDigest(manifest: Omit<SpellManifest, 'spellDigest'>): string {
  return sha256(canonical(manifest));
}

function validateAllowedGlobs(paths: AllowedPaths): string | null {
  for (const g of [...paths.read, ...paths.write]) {
    if (!isSafeRelativePath(g)) return `unsafe path glob: ${g}`;
  }
  return null;
}

function isStringArray(v: unknown): v is readonly string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function isParamEntry(v: unknown): v is ParamSchemaEntry {
  return isRecord(v) && typeof v['name'] === 'string' && typeof v['type'] === 'string' && typeof v['required'] === 'boolean';
}

function isLockedStep(v: unknown): v is LockedStep {
  return isRecord(v)
    && typeof v['step'] === 'number'
    && typeof v['tool'] === 'string'
    && typeof v['sideEffect'] === 'string'
    && Array.isArray(v['args'])
    && typeof v['commandTemplate'] === 'string'
    && typeof v['expectedExitCode'] === 'number';
}

/** Lock a repeated green agent tool-call trace into a 0-LLM-token sealed Spell manifest. */
export function lockTrace(trace: readonly TraceStep[], options: TraceLockOptions): LockResult {
  if (options.name.trim().length === 0) return { ok: false, reason: 'INVALID_INPUT', detail: 'spell name must be non-empty' };
  if (!SHA256_HEX.test(options.inputTreeDigest)) {
    return { ok: false, reason: 'INVALID_INPUT', detail: 'inputTreeDigest must be a 64-char lowercase hex sha256' };
  }
  const findings: string[] = [];
  if (options.inputs !== undefined) scanValueForSecrets(options.inputs, 'inputs', findings);
  for (const s of trace) {
    scanValueForSecrets(s.args, `step[${s.step}].args`, findings);
    scanValueForSecrets(s.output, `step[${s.step}].output`, findings);
  }
  if (findings.length > 0) {
    return { ok: false, reason: 'SECRET_DETECTED', detail: `refusing to lock tainted trace (${findings.length} finding(s))`, findings };
  }
  const compiled = compileTrace(trace, {
    ...(options.inputs !== undefined ? { inputs: options.inputs } : {}),
    ...(options.coverage !== undefined ? { coverage: options.coverage } : {}),
  });
  if (!compiled.ok) {
    return { ok: false, reason: 'COMPILE_FAILED', detail: `${compiled.reason} at steps [${compiled.steps.join(',')}]` };
  }
  const observedRead = new Set<string>();
  const observedWrite = new Set<string>();
  const liveSteps = new Set(compiled.ir.map((n) => n.step));
  for (const s of trace) {
    if (!liveSteps.has(s.step)) continue;
    const p = extractStepPaths(s.args, s.sideEffect);
    for (const r of p.read) observedRead.add(r);
    for (const w of p.write) observedWrite.add(w);
  }
  const allowedPaths: AllowedPaths = {
    read: [...(options.allowedPaths?.read ?? [...observedRead])].toSorted(),
    write: [...(options.allowedPaths?.write ?? [...observedWrite])].toSorted(),
  };
  const badGlob = validateAllowedGlobs(allowedPaths);
  if (badGlob !== null) return { ok: false, reason: 'PATH_VIOLATION', detail: badGlob };
  for (const r of observedRead) {
    if (!allowedPaths.read.some((g) => matchPathGlob(g, r))) {
      return { ok: false, reason: 'PATH_VIOLATION', detail: `read path outside allowedPaths.read: ${r}` };
    }
  }
  for (const w of observedWrite) {
    if (!allowedPaths.write.some((g) => matchPathGlob(g, w))) {
      return { ok: false, reason: 'PATH_VIOLATION', detail: `write path outside allowedPaths.write: ${w}` };
    }
  }
  const inputs = options.inputs ?? {};
  const inputSchema: ParamSchemaEntry[] = Object.keys(inputs).toSorted().map((name) => {
    const v = inputs[name];
    return { name, type: paramTypeOf(v === undefined ? null : v), required: true };
  });
  const steps: LockedStep[] = compiled.ir.map((n) => ({
    step: n.step,
    tool: n.tool,
    sideEffect: n.sideEffect,
    args: n.args,
    commandTemplate: buildCommandTemplate(n.tool, n.args),
    expectedExitCode: options.expectedExitCodes?.[n.step] ?? 0,
  }));
  const body: Omit<SpellManifest, 'spellDigest'> = {
    schema: TRACE_LOCK_SCHEMA,
    name: options.name.trim(),
    llmTokens: 0,
    inputSchema,
    allowedPaths,
    steps,
    source: compiled.source,
    sourceSeal: compiled.seal,
    inputTreeDigest: options.inputTreeDigest,
  };
  const spellDigest = computeSpellDigest(body);
  return { ok: true, spell: { ...body, spellDigest } };
}

/** Fail-closed verification of a sealed Spell manifest: schema, globs, secrets, sourceSeal, spellDigest, and inputTreeDigest. */
export function verifySpell(raw: unknown, options: VerifySpellOptions = {}): VerifySpellResult {
  if (!isRecord(raw) || raw['schema'] !== TRACE_LOCK_SCHEMA || raw['llmTokens'] !== 0) {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: 'expected upstream.trace-lock/1 manifest with llmTokens=0' };
  }
  const { name, inputSchema, allowedPaths, steps, source, sourceSeal, inputTreeDigest, spellDigest } = raw;
  if (typeof name !== 'string' || name.trim().length === 0 || !Array.isArray(inputSchema) || !inputSchema.every(isParamEntry)) {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: 'manifest missing valid name or inputSchema' };
  }
  if (!isRecord(allowedPaths) || !isStringArray(allowedPaths['read']) || !isStringArray(allowedPaths['write'])) {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: 'manifest missing valid allowedPaths' };
  }
  if (!Array.isArray(steps) || steps.length === 0 || !steps.every(isLockedStep)) {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: 'manifest missing valid steps' };
  }
  if (typeof source !== 'string' || typeof sourceSeal !== 'string' || typeof inputTreeDigest !== 'string' || typeof spellDigest !== 'string') {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: 'manifest missing source or digests' };
  }
  if (!SHA256_HEX.test(sourceSeal) || !SHA256_HEX.test(inputTreeDigest) || !SHA256_HEX.test(spellDigest)) {
    return { ok: false, reason: 'INVALID_SCHEMA', detail: 'manifest digests must be 64-char lowercase hex sha256' };
  }
  const paths: AllowedPaths = { read: allowedPaths['read'], write: allowedPaths['write'] };
  const badGlob = validateAllowedGlobs(paths);
  if (badGlob !== null) return { ok: false, reason: 'INVALID_PATH_GLOB', detail: badGlob };
  if (scanTextForSecrets(source).length > 0) {
    return { ok: false, reason: 'SECRET_DETECTED', detail: 'secret pattern found in spell source' };
  }
  if (sha256(source) !== sourceSeal) return { ok: false, reason: 'SEAL_MISMATCH', detail: 'compiled source does not match sourceSeal' };
  const body: Omit<SpellManifest, 'spellDigest'> = {
    schema: TRACE_LOCK_SCHEMA,
    name,
    llmTokens: 0,
    inputSchema,
    allowedPaths: paths,
    steps,
    source,
    sourceSeal,
    inputTreeDigest,
  };
  if (computeSpellDigest(body) !== spellDigest) {
    return { ok: false, reason: 'DIGEST_MISMATCH', detail: 'manifest spellDigest does not match canonical contents' };
  }
  if (options.expectedInputTreeDigest !== undefined && inputTreeDigest !== options.expectedInputTreeDigest) {
    return { ok: false, reason: 'TREE_DRIFT', detail: `inputTreeDigest drifted (expected ${options.expectedInputTreeDigest})` };
  }
  return { ok: true, spellDigest };
}

function readPathValue(root: Value | undefined, path: readonly (string | number)[]): Value {
  let cur: unknown = root;
  for (const seg of path) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) {
      throw new Error(`missing binding ${String(seg)}`);
    }
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return cur as Value;
}

function materializeArgs(stepArgs: readonly Argument[], inputs: Args, outputs: ReadonlyMap<number, Value>): Args {
  const args: Record<string, Value> = Object.create(null) as Record<string, Value>;
  for (const { path, binding } of stepArgs) {
    let val: Value;
    if (binding.kind === 'constant') {
      val = binding.value;
    } else if ('source' in binding) {
      const root: Value | undefined = binding.source.producer === null ? inputs : outputs.get(binding.source.producer);
      val = readPathValue(root, binding.source.path);
      if (binding.kind === 'transform') val = `${binding.prefix}${typeof val === 'string' ? val : JSON.stringify(val)}${binding.suffix}`;
    } else {
      throw new Error('unsupported residual_llm binding');
    }
    let target: Record<string | number, unknown> = args;
    for (let i = 0; i < path.length; i++) {
      const key = path[i];
      if (key === undefined) continue;
      if (i === path.length - 1) target[key] = val;
      else {
        const next = target[key];
        if (next === undefined) target[key] = typeof path[i + 1] === 'number' ? [] : Object.create(null);
        target = target[key] as Record<string | number, unknown>;
      }
    }
  }
  return args;
}

/** Deterministically replay a verified 0-LLM-token Spell manifest using an injectable step runner. */
export async function replaySpell(spell: SpellManifest, options: ReplayOptions): Promise<ReplayResult> {
  const verified = verifySpell(
    spell,
    options.currentTreeDigest !== undefined ? { expectedInputTreeDigest: options.currentTreeDigest } : {},
  );
  if (!verified.ok) return { ok: false, reason: 'VERIFY_FAILED', detail: `${verified.reason}: ${verified.detail}` };
  const inputs: Args = options.inputs ?? {};
  for (const entry of spell.inputSchema) {
    const val = inputs[entry.name];
    if (val === undefined) {
      if (entry.required) return { ok: false, reason: 'INPUT_INVALID', detail: `missing required input: ${entry.name}` };
      continue;
    }
    if (paramTypeOf(val) !== entry.type) {
      return { ok: false, reason: 'INPUT_INVALID', detail: `input ${entry.name} expected ${entry.type}, got ${paramTypeOf(val)}` };
    }
  }
  const inputSecrets: string[] = [];
  scanValueForSecrets(inputs, 'inputs', inputSecrets);
  if (inputSecrets.length > 0) {
    return { ok: false, reason: 'SECRET_DETECTED', detail: `secret detected in runtime inputs (${inputSecrets.length} finding(s))` };
  }
  const outputsMap = new Map<number, Value>();
  const outputsObj: Record<number, Value> = {};
  let lastResult: Value = null;
  let stepsRun = 0;
  for (const locked of spell.steps) {
    let args: Args;
    try {
      args = materializeArgs(locked.args, inputs, outputsMap);
    } catch (e) {
      return { ok: false, reason: 'RUNNER_ERROR', step: locked.step, detail: e instanceof Error ? e.message : String(e) };
    }
    const stepPaths = extractStepPaths(args, locked.sideEffect);
    for (const r of stepPaths.read) {
      if (!spell.allowedPaths.read.some((g) => matchPathGlob(g, r))) {
        return { ok: false, reason: 'PATH_ESCAPE', step: locked.step, detail: `read path escaped allowed globs: ${r}` };
      }
    }
    for (const w of stepPaths.write) {
      if (!spell.allowedPaths.write.some((g) => matchPathGlob(g, w))) {
        return { ok: false, reason: 'PATH_ESCAPE', step: locked.step, detail: `write path escaped allowed globs: ${w}` };
      }
    }
    const command = buildRuntimeCommand(locked.tool, args);
    const req: StepRunRequest = {
      step: locked.step, tool: locked.tool, sideEffect: locked.sideEffect,
      args, command, expectedExitCode: locked.expectedExitCode,
    };
    let outcome: StepRunOutcome;
    try {
      outcome = await options.runner(req);
    } catch (e) {
      return { ok: false, reason: 'RUNNER_ERROR', step: locked.step, detail: e instanceof Error ? e.message : String(e) };
    }
    if (outcome.exitCode !== locked.expectedExitCode) {
      return {
        ok: false,
        reason: 'NON_ZERO_EXIT',
        step: locked.step,
        exitCode: outcome.exitCode,
        detail: `step ${locked.step} (${locked.tool}) exited ${outcome.exitCode}, expected ${locked.expectedExitCode}`,
      };
    }
    outputsMap.set(locked.step, outcome.output);
    outputsObj[locked.step] = outcome.output;
    lastResult = outcome.output;
    stepsRun++;
  }
  return { ok: true, outputs: outputsObj, result: lastResult, stepsRun };
}

export interface TraceLockCliDeps {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly runner?: StepRunner;
}

const USAGE = 'usage: upstream-trace-lock.ts lock|verify|replay <file.json> [--name NAME] [--tree SHA256] [--inputs FILE] [--out FILE] [--json]\n';

/** CLI entrypoint for bin/upstream-trace-lock.ts. */
export async function traceLockMain(argv: readonly string[], deps: TraceLockCliDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((s: string) => { process.stdout.write(s); });
  const err = deps.stderr ?? ((s: string) => { process.stderr.write(s); });
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        name: { type: 'string' }, tree: { type: 'string' }, out: { type: 'string' },
        inputs: { type: 'string' }, json: { type: 'boolean', default: false },
      },
    });
    const [cmd = '', target] = parsed.positionals;
    if (target === undefined || (cmd !== 'lock' && cmd !== 'verify' && cmd !== 'replay')) {
      err(USAGE);
      return 2;
    }
    const raw = parseJson(readFileSync(target, 'utf8'));
    if (cmd === 'lock') {
      if (!isRecord(raw) || !Array.isArray(raw['trace'])) {
        err('upstream-trace-lock: trace file must be a JSON object with a trace array\n');
        return 2;
      }
      const res = lockTrace(raw['trace'] as readonly TraceStep[], {
        name: parsed.values.name ?? '',
        inputTreeDigest: parsed.values.tree ?? '',
        ...(isRecord(raw['inputs']) ? { inputs: raw['inputs'] as Args } : {}),
        ...(isRecord(raw['coverage']) ? { coverage: raw['coverage'] as Readonly<Record<number, BranchCoverage>> } : {}),
        ...(isRecord(raw['allowedPaths']) ? { allowedPaths: raw['allowedPaths'] } : {}),
      });
      if (!res.ok) {
        err(parsed.values.json ? `${JSON.stringify(res)}\n` : `upstream-trace-lock: ${res.reason}: ${res.detail}\n`);
        return 1;
      }
      const text = `${JSON.stringify(res.spell, null, 2)}\n`;
      if (parsed.values.out !== undefined) writeFileSync(parsed.values.out, text);
      else out(text);
      return 0;
    }
    if (cmd === 'verify') {
      const res = verifySpell(raw, parsed.values.tree !== undefined ? { expectedInputTreeDigest: parsed.values.tree } : {});
      if (parsed.values.json) out(`${JSON.stringify(res)}\n`);
      else if (res.ok) out(`upstream-trace-lock: verified ${res.spellDigest}\n`);
      else err(`upstream-trace-lock: ${res.reason}: ${res.detail}\n`);
      return res.ok ? 0 : 1;
    }
    const runner: StepRunner = deps.runner ?? ((req) => ({ exitCode: req.expectedExitCode, output: req.command }));
    const inputs = parsed.values.inputs !== undefined ? parseJson(readFileSync(parsed.values.inputs, 'utf8')) as Args : {};
    const res = await replaySpell(raw as SpellManifest, {
      inputs,
      ...(parsed.values.tree !== undefined ? { currentTreeDigest: parsed.values.tree } : {}),
      runner,
    });
    if (parsed.values.json) out(`${JSON.stringify(res)}\n`);
    else if (res.ok) out(`upstream-trace-lock: replayed ${res.stepsRun} step(s)\n`);
    else err(`upstream-trace-lock: ${res.reason}: ${res.detail}\n`);
    return res.ok ? 0 : 1;
  } catch (e) {
    err(`upstream-trace-lock: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}
