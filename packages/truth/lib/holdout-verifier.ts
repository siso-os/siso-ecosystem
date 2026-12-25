// Separate out-of-band holdout verifier child process (`verifierPid !== callerPid`).
// Loads the hidden input generator ONLY inside this process (never mounted in candidate),
// executes reference and candidate in distinct `--permission` worker processes with isolated
// workdirs, verifies ordered effect traces + filesystem effects + resource/exit limits +
// non-vacuousness + pre/post SHA-256 tamper seals, and returns a structured HoldoutReport.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRecord } from '../../contract/contract.api.ts';
import { canonicalString, isVacuousCaseOutcome } from './holdout-effects.ts';
import type { CanonicalJson, EffectEvent, FsEffectEntry } from './holdout-effects.ts';
import type { WorkerRequest, WorkerResponse } from './holdout-worker.ts';

export type HoldoutFailureCode =
  | 'INVALID_SPEC'
  | 'REFERENCE_FAILED'
  | 'SANDBOX_ESCAPE_ATTEMPT'
  | 'HOLDOUT_TAMPERED'
  | 'TIMEOUT'
  | 'OUTPUT_LIMIT_EXCEEDED'
  | 'MEMORY_LIMIT_EXCEEDED'
  | 'TRUNCATED_OUTPUT'
  | 'EXIT_CODE_MISMATCH'
  | 'THROW_MISMATCH'
  | 'OUTPUT_MISMATCH'
  | 'EFFECT_TRACE_MISMATCH'
  | 'LAW_VIOLATION'
  | 'VACUOUS_OUTPUT';

export interface HoldoutTarget {
  readonly file: string;
  readonly exportName: string;
  readonly allowRead?: readonly string[];
}

export interface HoldoutCase {
  readonly id: string;
  readonly args: readonly unknown[];
}

export interface HoldoutGenerator {
  readonly file: string;
  readonly exportName: string;
  readonly count: number;
  readonly lawExportName?: string;
}

export interface HoldoutLimits {
  readonly maxWallMs?: number;
  readonly maxCaseMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxRssBytes?: number;
  readonly maxHeapBytes?: number;
  readonly maxEffectsPerCase?: number;
}

export interface HoldoutSpec {
  readonly reference: HoldoutTarget;
  readonly candidate: HoldoutTarget;
  readonly visibleCases?: readonly HoldoutCase[];
  readonly generator: HoldoutGenerator;
  readonly seed?: number;
  readonly sealedFiles?: readonly string[];
  readonly limits?: HoldoutLimits;
  readonly requireNonVacuous?: boolean;
  readonly checkEffects?: boolean;
}

export interface HoldoutFailureDetail {
  readonly caseId: string;
  readonly visibility: 'visible' | 'hidden' | 'system';
  readonly detail: string;
}

export interface HoldoutReport {
  readonly ok: boolean;
  readonly verdict: 'PASS' | 'REJECT';
  readonly reasonCode: HoldoutFailureCode | null;
  readonly reason: string;
  readonly seed: number;
  readonly pids: {
    readonly caller: number;
    readonly verifier: number;
    readonly reference: number | null;
    readonly candidate: number | null;
  };
  readonly cases: {
    readonly visibleTotal: number;
    readonly visiblePassed: number;
    readonly hiddenTotal: number;
    readonly hiddenPassed: number;
  };
  readonly effectsChecked: boolean;
  readonly sealVerified: boolean;
  readonly candidateExitCode: number | null;
  readonly firstFailure: HoldoutFailureDetail | null;
  readonly durationMs: number;
}

interface ResolvedLimits {
  readonly maxWallMs: number;
  readonly maxCaseMs: number;
  readonly maxOutputBytes: number;
  readonly maxRssBytes: number;
  readonly maxHeapBytes: number;
  readonly maxEffectsPerCase: number;
}

interface ScheduledCase {
  readonly id: string;
  readonly visibility: 'visible' | 'hidden';
  readonly args: readonly unknown[];
}

interface CaseOutcome {
  readonly caseId: string;
  readonly ok: boolean;
  readonly value: CanonicalJson;
  readonly throws: { readonly name: string; readonly code: string; readonly message: string } | null;
  readonly effects: readonly EffectEvent[];
  readonly fsEffects: readonly FsEffectEntry[];
}

interface WorkerRunResult {
  readonly pid: number | null;
  readonly exitCode: number | null;
  readonly outcomes: readonly CaseOutcome[];
  readonly failureCode: HoldoutFailureCode | null;
  readonly failureReason: string;
  readonly failedCaseId: string;
  readonly failedVisibility: 'visible' | 'hidden' | 'system';
}

interface SystemRejectInput {
  readonly code: HoldoutFailureCode;
  readonly reason: string;
  readonly seed: number;
  readonly callerPid: number;
  readonly verifierPid: number;
  readonly visibleTotal: number;
  readonly effectsChecked: boolean;
  readonly startedAt: number;
}

interface WorkerBatchOpts {
  readonly target: HoldoutTarget;
  readonly targetReal: string;
  readonly allowReads: readonly string[];
  readonly workdirReal: string;
  readonly tmpdirReal: string;
  readonly cases: readonly ScheduledCase[];
  readonly limits: ResolvedLimits;
}

type Visibility = 'visible' | 'hidden' | 'system';
type LawFn = (args: readonly unknown[], out: CanonicalJson, effects: readonly EffectEvent[]) => unknown;

const WORKER_FILE = realpathSync(fileURLToPath(new URL('./holdout-worker.ts', import.meta.url)));
const EFFECTS_FILE = realpathSync(fileURLToPath(new URL('./holdout-effects.ts', import.meta.url)));

function resolveLimits(l?: HoldoutLimits): ResolvedLimits {
  return {
    maxWallMs: l?.maxWallMs ?? 10_000, maxCaseMs: l?.maxCaseMs ?? 2_500, maxOutputBytes: l?.maxOutputBytes ?? 65_536,
    maxRssBytes: l?.maxRssBytes ?? 512 * 1024 * 1024, maxHeapBytes: l?.maxHeapBytes ?? 256 * 1024 * 1024, maxEffectsPerCase: l?.maxEffectsPerCase ?? 1_000,
  };
}

const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

function pathOverlaps(grant: string, protectedPath: string): boolean {
  const g = grant.endsWith(sep) ? grant.slice(0, -1) : grant;
  const p = protectedPath.endsWith(sep) ? protectedPath.slice(0, -1) : protectedPath;
  return p === g || p.startsWith(`${g}${sep}`) || g.startsWith(`${p}${sep}`);
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { return; }
  }
}

function isWorkerResponse(msg: unknown): msg is WorkerResponse {
  return isRecord(msg) && typeof msg['type'] === 'string';
}

/** Shared compact system-level reject report builder used by both holdout-gate and holdout-verifier. */
export function makeSystemReject(p: SystemRejectInput): HoldoutReport {
  return {
    ok: false, verdict: 'REJECT', reasonCode: p.code, reason: p.reason, seed: p.seed,
    pids: { caller: p.callerPid, verifier: p.verifierPid, reference: null, candidate: null },
    cases: { visibleTotal: p.visibleTotal, visiblePassed: 0, hiddenTotal: 0, hiddenPassed: 0 },
    effectsChecked: p.effectsChecked, sealVerified: false, candidateExitCode: null,
    firstFailure: { caseId: '<verifier>', visibility: 'system', detail: p.reason },
    durationMs: Math.max(1, Math.round(performance.now() - p.startedAt)),
  };
}

function runWorkerBatch(opts: WorkerBatchOpts): Promise<WorkerRunResult> {
  return new Promise((resolveRun) => {
    const args: string[] = [
      '--permission',
      `--allow-fs-read=${WORKER_FILE}`,
      `--allow-fs-read=${EFFECTS_FILE}`,
      `--allow-fs-read=${opts.workdirReal}`,
      `--allow-fs-read=${opts.tmpdirReal}`,
      `--allow-fs-write=${opts.workdirReal}`,
      `--allow-fs-write=${opts.tmpdirReal}`,
      ...opts.allowReads.map((p) => `--allow-fs-read=${p}`),
      WORKER_FILE,
    ];
    const child = spawn(process.execPath, args, {
      cwd: opts.workdirReal,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { PATH: process.env['PATH'] ?? '', TZ: 'UTC', TMPDIR: opts.tmpdirReal, HOLDOUT_WORKDIR: opts.workdirReal },
    });

    const pid = child.pid ?? null;
    const outcomes: CaseOutcome[] = [];
    let outputBytes = 0;
    let settled = false;
    let failureCode: HoldoutFailureCode | null = null;
    let failureReason = '';
    let failedCaseId = '<system>';
    let failedVisibility: 'visible' | 'hidden' | 'system' = 'system';
    let currentIndex = -1;
    let expectedNonce = '';
    let caseTimer: ReturnType<typeof setTimeout> | null = null;

    const sendReq = (req: WorkerRequest): void => { if (child.connected) child.send(req); };
    const clearCaseTimer = (): void => { if (caseTimer !== null) { clearTimeout(caseTimer); caseTimer = null; } };

    function failAndKill(code: HoldoutFailureCode, reason: string, caseId: string, vis: 'visible' | 'hidden' | 'system'): void {
      if (failureCode === null) { failureCode = code; failureReason = reason; failedCaseId = caseId; failedVisibility = vis; }
      clearCaseTimer();
      killGroup(child.pid);
    }

    const wallTimer = setTimeout(() => {
      const cur = opts.cases[currentIndex];
      const msg = `worker exceeded wall budget (${opts.limits.maxWallMs}ms)`;
      failAndKill('TIMEOUT', msg, cur?.id ?? '<wall>', cur?.visibility ?? 'system');
    }, opts.limits.maxWallMs);

    function finish(exitCode: number | null, exitSignal: NodeJS.Signals | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      clearCaseTimer();
      let code = failureCode;
      let reason = failureReason;
      let cId = failedCaseId;
      let cVis = failedVisibility;
      if (code === null && outcomes.length < opts.cases.length) {
        const missing = opts.cases[outcomes.length];
        cId = missing?.id ?? '<exit>';
        cVis = missing?.visibility ?? 'system';
        if (exitCode === 0) {
          code = 'TRUNCATED_OUTPUT';
          reason = `worker exited 0 early after ${outcomes.length}/${opts.cases.length} cases`;
        } else {
          code = 'EXIT_CODE_MISMATCH';
          reason = `worker exited ${exitCode === null ? `signal ${String(exitSignal)}` : String(exitCode)} after ${outcomes.length}/${opts.cases.length} cases`;
        }
      } else if (code === null && (exitCode !== 0 || exitSignal !== null)) {
        code = 'EXIT_CODE_MISMATCH';
        reason = `worker exited ${exitCode === null ? `signal ${String(exitSignal)}` : String(exitCode)}, expected 0`;
      }
      resolveRun({ pid, exitCode, outcomes, failureCode: code, failureReason: reason, failedCaseId: cId, failedVisibility: cVis });
    }

    const onOutput = (chunk: Buffer): void => {
      outputBytes += chunk.byteLength;
      if (outputBytes > opts.limits.maxOutputBytes) {
        const cur = opts.cases[currentIndex];
        const msg = `worker emitted ${outputBytes} bytes of stdout/stderr (limit ${opts.limits.maxOutputBytes})`;
        failAndKill('OUTPUT_LIMIT_EXCEEDED', msg, cur?.id ?? '<stdio>', cur?.visibility ?? 'system');
      }
    };

    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);

    function sendNextCase(): void {
      currentIndex++;
      const next = opts.cases[currentIndex];
      if (next === undefined) {
        clearCaseTimer();
        sendReq({ type: 'shutdown' });
        return;
      }
      expectedNonce = randomBytes(16).toString('hex');
      clearCaseTimer();
      const timeoutMsg = `case "${next.id}" exceeded ${opts.limits.maxCaseMs}ms`;
      caseTimer = setTimeout(() => failAndKill('TIMEOUT', timeoutMsg, next.id, next.visibility), opts.limits.maxCaseMs);
      const caseSubdir = `c-${String(currentIndex).padStart(4, '0')}`;
      sendReq({ type: 'run', nonce: expectedNonce, caseId: next.id, args: next.args, caseSubdir });
    }

    child.on('message', (msg: unknown) => {
      if (settled || !isWorkerResponse(msg)) return;
      if (msg.type === 'ready') {
        sendReq({
          type: 'init', moduleFile: opts.targetReal, exportName: opts.target.exportName,
          workdir: opts.workdirReal, maxEffectsPerCase: opts.limits.maxEffectsPerCase,
        });
        return;
      }
      if (msg.type === 'initialized') { sendNextCase(); return; }
      if (msg.type === 'init-error' || msg.type === 'fatal') {
        const cur = opts.cases[currentIndex];
        const code: HoldoutFailureCode = msg.sandboxEscape ? 'SANDBOX_ESCAPE_ATTEMPT' : 'EXIT_CODE_MISMATCH';
        const reason = `${msg.type}: ${msg.name}${msg.code ? ` [${msg.code}]` : ''}: ${msg.message}`;
        failAndKill(code, reason, cur?.id ?? '<init>', cur?.visibility ?? 'system');
        return;
      }
      if (msg.type === 'result') {
        const cur = opts.cases[currentIndex];
        if (cur === undefined || msg.nonce !== expectedNonce || msg.caseId !== cur.id) {
          const reason = `unexpected IPC result nonce or caseId (got "${msg.caseId}", expected "${cur?.id ?? '<none>'}")`;
          failAndKill('SANDBOX_ESCAPE_ATTEMPT', reason, cur?.id ?? '<ipc>', cur?.visibility ?? 'system');
          return;
        }
        clearCaseTimer();
        if (msg.sandboxEscape) {
          const reason = `candidate triggered permission violation on "${cur.id}": ${msg.throws?.message ?? 'ERR_ACCESS_DENIED'}`;
          failAndKill('SANDBOX_ESCAPE_ATTEMPT', reason, cur.id, cur.visibility);
          return;
        }
        if (msg.rssBytes > opts.limits.maxRssBytes || msg.heapBytes > opts.limits.maxHeapBytes) {
          const reason = `case "${cur.id}" exceeded memory budget (rss=${msg.rssBytes}, heap=${msg.heapBytes})`;
          failAndKill('MEMORY_LIMIT_EXCEEDED', reason, cur.id, cur.visibility);
          return;
        }
        if (msg.effectOverflow) {
          const reason = `case "${cur.id}" exceeded maxEffectsPerCase (${opts.limits.maxEffectsPerCase})`;
          failAndKill('EFFECT_TRACE_MISMATCH', reason, cur.id, cur.visibility);
          return;
        }
        outcomes.push({ caseId: msg.caseId, ok: msg.ok, value: msg.value, throws: msg.throws, effects: msg.effects, fsEffects: msg.fsEffects });
        sendNextCase();
      }
    });

    child.on('error', (err) => {
      failAndKill('EXIT_CODE_MISMATCH', `worker spawn error: ${err.message}`, '<spawn>', 'system');
      finish(null, null);
    });
    child.on('exit', finish);
  });
}

/** Executes the full out-of-band verification workflow inside the verifier child process. */
async function executeHoldoutVerification(spec: HoldoutSpec, callerPid: number): Promise<HoldoutReport> {
  const startedAt = performance.now();
  const seed = spec.seed !== undefined && Number.isInteger(spec.seed) ? spec.seed : randomBytes(4).readUInt32BE(0);
  const limits = resolveLimits(spec.limits);
  const checkEffects = spec.checkEffects !== false;
  const requireNonVacuous = spec.requireNonVacuous !== false;
  const visibleCases = spec.visibleCases ?? [];

  let refPid: number | null = null;
  let candPid: number | null = null;
  let candExit: number | null = null;
  let hiddenTotal = 0;
  let visiblePassed = 0;
  let hiddenPassed = 0;

  function reject(code: HoldoutFailureCode, reason: string, caseId: string, visibility: Visibility, sealVerified: boolean, detail = reason): HoldoutReport {
    return {
      ok: false, verdict: 'REJECT', reasonCode: code, reason, seed,
      pids: { caller: callerPid, verifier: process.pid, reference: refPid, candidate: candPid },
      cases: { visibleTotal: visibleCases.length, visiblePassed, hiddenTotal, hiddenPassed },
      effectsChecked: checkEffects, sealVerified, candidateExitCode: candExit,
      firstFailure: { caseId, visibility, detail },
      durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
    };
  }
  const rejectSpec = (reason: string): HoldoutReport => reject('INVALID_SPEC', reason, '<spec>', 'system', false);

  if (!spec.reference?.file || !spec.candidate?.file || !spec.generator?.file) {
    return rejectSpec('reference.file, candidate.file, and generator.file are required');
  }
  if (!Number.isInteger(spec.generator.count) || spec.generator.count < 1) {
    return rejectSpec(`generator.count must be a positive integer (got ${String(spec.generator.count)})`);
  }
  const refPath = resolve(spec.reference.file);
  const candPath = resolve(spec.candidate.file);
  const genPath = resolve(spec.generator.file);
  for (const [label, file] of [['reference', refPath], ['candidate', candPath], ['generator', genPath]] as const) {
    if (!existsSync(file)) return rejectSpec(`${label}.file does not exist: ${file}`);
  }
  const refReal = realpathSync(refPath);
  const candReal = realpathSync(candPath);
  const genReal = realpathSync(genPath);
  const sealedReal: string[] = [];
  for (const sf of spec.sealedFiles ?? []) {
    const abs = resolve(sf);
    if (!existsSync(abs)) return rejectSpec(`sealed file does not exist: ${abs}`);
    sealedReal.push(realpathSync(abs));
  }

  // Private verifier-only vault (0o700) + isolated worker directories.
  const scratchRoot = realpathSync(mkdtempSync(join(tmpdir(), 'siso-holdout-')));
  const vaultDir = join(scratchRoot, 'vault');
  const refWorkdir = join(scratchRoot, 'ref-work');
  const refTmpdir = join(scratchRoot, 'ref-tmp');
  const candWorkdir = join(scratchRoot, 'cand-work');
  const candTmpdir = join(scratchRoot, 'cand-tmp');
  for (const d of [vaultDir, refWorkdir, refTmpdir, candWorkdir, candTmpdir]) mkdirSync(d, { mode: 0o700 });

  const canaryFile = join(vaultDir, 'holdout-canary.secret');
  writeFileSync(canaryFile, `holdout-canary:${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });

  try {
    // Compute candidate read grants and fail closed if any grant overlaps unmounted protected paths.
    const protectedForCandidate = [vaultDir, genReal, refWorkdir, refTmpdir, ...sealedReal];
    if (refReal !== candReal) protectedForCandidate.push(refReal);

    const candGrants = [candReal, ...(spec.candidate.allowRead ?? []).map((p) => realpathSync(resolve(p)))];
    for (const grant of candGrants) {
      for (const prot of protectedForCandidate) {
        if (pathOverlaps(grant, prot)) return rejectSpec(`candidate allowRead grant "${grant}" overlaps protected holdout path "${prot}"`);
      }
    }
    const refGrants = [refReal, ...(spec.reference.allowRead ?? []).map((p) => realpathSync(resolve(p)))];
    const refDir = dirname(refReal);
    const candDir = dirname(candReal);
    if (!protectedForCandidate.some((p) => pathOverlaps(candDir, p))) candGrants.push(candDir);
    if (![vaultDir, genReal, candWorkdir, candTmpdir].some((p) => pathOverlaps(refDir, p))) refGrants.push(refDir);

    // Pre-run SHA-256 tamper seals over every holdout-critical artifact.
    const sealPaths = [...new Set([refReal, genReal, canaryFile, WORKER_FILE, EFFECTS_FILE, ...sealedReal])].toSorted();
    const preSeals = new Map<string, string>();
    for (const f of sealPaths) preSeals.set(f, sha256File(f));

    // Load hidden generator ONLY inside verifier process; hidden cases stay in verifier RAM (never written to disk).
    let genMod: unknown;
    try {
      genMod = await import(pathToFileURL(genReal).href);
    } catch (err) {
      return rejectSpec(`failed to load generator module: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isRecord(genMod) || typeof genMod[spec.generator.exportName] !== 'function') {
      return rejectSpec(`generator export "${spec.generator.exportName}" is not a function`);
    }
    const genFn = genMod[spec.generator.exportName] as (s: number, n: number) => unknown;
    let lawFn: LawFn | null = null;
    if (spec.generator.lawExportName !== undefined) {
      const candidateLaw = genMod[spec.generator.lawExportName];
      if (typeof candidateLaw !== 'function') return rejectSpec(`generator law export "${spec.generator.lawExportName}" is not a function`);
      lawFn = candidateLaw as LawFn;
    }

    const rawHidden = await genFn(seed, spec.generator.count);
    if (!Array.isArray(rawHidden) || rawHidden.length < spec.generator.count) {
      return rejectSpec(`generator produced ${Array.isArray(rawHidden) ? rawHidden.length : 0} hidden cases, need >= ${spec.generator.count}`);
    }
    const hiddenScheduled: ScheduledCase[] = rawHidden.map((entry: unknown, idx: number) => {
      if (isRecord(entry) && Array.isArray(entry['args'])) {
        const id = typeof entry['id'] === 'string' && entry['id'] ? entry['id'] : `hidden-${idx}`;
        return { id, visibility: 'hidden', args: entry['args'] };
      }
      return { id: `hidden-${idx}`, visibility: 'hidden', args: Array.isArray(entry) ? entry : [entry] };
    });
    hiddenTotal = hiddenScheduled.length;
    const visibleScheduled: ScheduledCase[] = visibleCases.map((c) => ({ id: c.id, visibility: 'visible', args: c.args }));
    const allCases: readonly ScheduledCase[] = [...visibleScheduled, ...hiddenScheduled];

    // Step 1: Run Reference in its isolated `--permission` worker.
    const refRun = await runWorkerBatch({
      target: spec.reference, targetReal: refReal, allowReads: [...new Set(refGrants)],
      workdirReal: refWorkdir, tmpdirReal: refTmpdir, cases: allCases, limits,
    });
    refPid = refRun.pid;
    if (refRun.failureCode !== null || refRun.outcomes.length !== allCases.length) {
      const reason = `reference worker failed (${refRun.failureCode ?? 'INCOMPLETE'}): ${refRun.failureReason}`;
      return reject('REFERENCE_FAILED', reason, refRun.failedCaseId, refRun.failedVisibility, true, refRun.failureReason);
    }

    // Step 2: Reject vacuous hidden benchmarks before comparing candidate (defeats double-null / no-op parity).
    if (requireNonVacuous) {
      const hiddenOutcomes = refRun.outcomes.slice(visibleScheduled.length);
      if (!hiddenOutcomes.some((o) => !isVacuousCaseOutcome(o.ok, o.value, o.effects, o.fsEffects))) {
        const reason = `all ${hiddenOutcomes.length} hidden reference outcomes are vacuous (null/empty/error with 0 effects)`;
        return reject('VACUOUS_OUTPUT', reason, hiddenScheduled[0]?.id ?? '<hidden>', 'hidden', true, 'vacuous hidden reference outputs');
      }
    }

    // Step 3: Run Candidate in a completely separate `--permission` worker process.
    const candRun = await runWorkerBatch({
      target: spec.candidate, targetReal: candReal, allowReads: [...new Set(candGrants)],
      workdirReal: candWorkdir, tmpdirReal: candTmpdir, cases: allCases, limits,
    });
    candPid = candRun.pid;
    candExit = candRun.exitCode;

    // Step 4: Post-run tamper seal check (always runs before declaring PASS, and takes priority on tamper).
    let tamperedFile: string | null = null;
    for (const [f, wantSha] of preSeals) {
      if (!existsSync(f) || sha256File(f) !== wantSha) { tamperedFile = f; break; }
    }
    if (tamperedFile !== null) {
      const reason = `sealed holdout artifact modified or removed during verification: ${tamperedFile}`;
      return reject('HOLDOUT_TAMPERED', reason, '<seal>', 'system', false, `tampered: ${tamperedFile}`);
    }

    // Step 5: Process isolation / runtime / resource failures on candidate worker.
    if (candPid !== null && (candPid === refPid || candPid === process.pid || candPid === callerPid)) {
      const msg = `candidate did not execute in a distinct OS process (pid=${candPid})`;
      return reject('SANDBOX_ESCAPE_ATTEMPT', msg, '<pid>', 'system', true, 'non-distinct worker PID');
    }
    if (candRun.failureCode !== null) {
      return reject(candRun.failureCode, candRun.failureReason, candRun.failedCaseId, candRun.failedVisibility, true);
    }

    // Step 6: Compare outputs, throw shapes, ordered effect traces, filesystem effects, and optional laws.
    for (let i = 0; i < allCases.length; i++) {
      const c = allCases[i];
      const refOut = refRun.outcomes[i];
      const candOut = candRun.outcomes[i];
      if (c === undefined || refOut === undefined || candOut === undefined) continue;
      const rejectCase = (code: HoldoutFailureCode, detail: string): HoldoutReport =>
        reject(code, `${c.visibility} case "${c.id}": ${detail}`, c.id, c.visibility, true, detail);

      if (refOut.ok !== candOut.ok) {
        const detail = refOut.ok
          ? `reference returned cleanly, candidate threw ${candOut.throws?.name ?? 'Error'}: ${candOut.throws?.message ?? ''}`
          : `reference threw ${refOut.throws?.name ?? 'Error'}, candidate returned cleanly`;
        return rejectCase('THROW_MISMATCH', detail);
      }
      if (!refOut.ok && !candOut.ok) {
        if (refOut.throws?.name !== candOut.throws?.name || refOut.throws?.code !== candOut.throws?.code) {
          const wantThrow = `${refOut.throws?.name ?? ''}[${refOut.throws?.code ?? ''}]`;
          const gotThrow = `${candOut.throws?.name ?? ''}[${candOut.throws?.code ?? ''}]`;
          return rejectCase('THROW_MISMATCH', `throw mismatch: expected ${wantThrow}, got ${gotThrow}`);
        }
      } else {
        const refStr = canonicalString(refOut.value);
        const candStr = canonicalString(candOut.value);
        if (refStr !== candStr) return rejectCase('OUTPUT_MISMATCH', `expected ${refStr.slice(0, 140)}, got ${candStr.slice(0, 140)}`);
      }

      if (checkEffects) {
        const refEff = JSON.stringify(refOut.effects);
        const candEff = JSON.stringify(candOut.effects);
        if (refEff !== candEff) {
          const want = `${refOut.effects.length} (${refEff.slice(0, 120)})`;
          const got = `${candOut.effects.length} (${candEff.slice(0, 120)})`;
          return rejectCase('EFFECT_TRACE_MISMATCH', `ordered effects diverged: expected ${want}, got ${got}`);
        }
        const refFs = JSON.stringify(refOut.fsEffects);
        const candFs = JSON.stringify(candOut.fsEffects);
        if (refFs !== candFs) {
          return rejectCase('EFFECT_TRACE_MISMATCH', `filesystem effects diverged: expected ${refFs.slice(0, 120)}, got ${candFs.slice(0, 120)}`);
        }
      }

      if (lawFn !== null && candOut.ok) {
        const lawVerdict = await lawFn(c.args, candOut.value, candOut.effects);
        if (lawVerdict !== true) return rejectCase('LAW_VIOLATION', typeof lawVerdict === 'string' ? lawVerdict : 'generator law returned false');
      }

      if (c.visibility === 'visible') visiblePassed++;
      else hiddenPassed++;
    }

    return {
      ok: true, verdict: 'PASS', reasonCode: null,
      reason: `passed ${visiblePassed}/${visibleScheduled.length} visible + ${hiddenPassed}/${hiddenTotal} hidden holdout cases`,
      seed,
      pids: { caller: callerPid, verifier: process.pid, reference: refPid, candidate: candPid },
      cases: { visibleTotal: visibleScheduled.length, visiblePassed, hiddenTotal, hiddenPassed },
      effectsChecked: checkEffects, sealVerified: true, candidateExitCode: candExit, firstFailure: null,
      durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
    };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

interface VerifierIpcRequest {
  readonly type: 'verify';
  readonly callerPid: number;
  readonly spec: HoldoutSpec;
}

function isVerifyRequest(msg: unknown): msg is VerifierIpcRequest {
  return isRecord(msg) && msg['type'] === 'verify' && typeof msg['callerPid'] === 'number' && isRecord(msg['spec']);
}

function startVerifierProcess(): void {
  const send = typeof process.send === 'function' ? process.send.bind(process) : null;
  if (send === null) {
    process.stderr.write('holdout-verifier: IPC channel is required\n');
    process.exit(2);
  }
  const sendAndExit = (report: HoldoutReport, code: number): void => { send({ type: 'report', report }, () => process.exit(code)); };
  const handleVerify = async (msg: VerifierIpcRequest): Promise<void> => {
    try {
      sendAndExit(await executeHoldoutVerification(msg.spec, msg.callerPid), 0);
    } catch (err) {
      const reason = `verifier internal error: ${err instanceof Error ? err.message : String(err)}`;
      const report = makeSystemReject({
        code: 'INVALID_SPEC', reason, seed: 0, callerPid: msg.callerPid, verifierPid: process.pid,
        visibleTotal: 0, effectsChecked: true, startedAt: performance.now(),
      });
      sendAndExit(report, 1);
    }
  };
  process.on('message', (msg: unknown) => {
    if (!isVerifyRequest(msg)) return;
    handleVerify(msg).catch((err: unknown) => {
      process.stderr.write(`holdout-verifier fatal: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startVerifierProcess();
}
