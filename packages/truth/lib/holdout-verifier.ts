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
  readonly sandboxEscape: boolean;
  readonly effects: readonly EffectEvent[];
  readonly effectOverflow: boolean;
  readonly fsEffects: readonly FsEffectEntry[];
  readonly rssBytes: number;
  readonly heapBytes: number;
}

interface WorkerRunResult {
  readonly pid: number | null;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly outcomes: readonly CaseOutcome[];
  readonly failureCode: HoldoutFailureCode | null;
  readonly failureReason: string;
  readonly failedCaseId: string;
  readonly failedVisibility: 'visible' | 'hidden' | 'system';
  readonly outputBytes: number;
}

const WORKER_FILE = realpathSync(fileURLToPath(new URL('./holdout-worker.ts', import.meta.url)));
const EFFECTS_FILE = realpathSync(fileURLToPath(new URL('./holdout-effects.ts', import.meta.url)));

const DEFAULT_LIMITS: ResolvedLimits = {
  maxWallMs: 10_000,
  maxCaseMs: 2_500,
  maxOutputBytes: 65_536,
  maxRssBytes: 512 * 1024 * 1024,
  maxHeapBytes: 256 * 1024 * 1024,
  maxEffectsPerCase: 1_000,
};

function resolveLimits(limits?: HoldoutLimits): ResolvedLimits {
  return {
    maxWallMs: limits?.maxWallMs ?? DEFAULT_LIMITS.maxWallMs,
    maxCaseMs: limits?.maxCaseMs ?? DEFAULT_LIMITS.maxCaseMs,
    maxOutputBytes: limits?.maxOutputBytes ?? DEFAULT_LIMITS.maxOutputBytes,
    maxRssBytes: limits?.maxRssBytes ?? DEFAULT_LIMITS.maxRssBytes,
    maxHeapBytes: limits?.maxHeapBytes ?? DEFAULT_LIMITS.maxHeapBytes,
    maxEffectsPerCase: limits?.maxEffectsPerCase ?? DEFAULT_LIMITS.maxEffectsPerCase,
  };
}

const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

function pathOverlaps(grant: string, protectedPath: string): boolean {
  const g = grant.endsWith(sep) ? grant.slice(0, -1) : grant;
  const p = protectedPath.endsWith(sep) ? protectedPath.slice(0, -1) : protectedPath;
  return p === g || p.startsWith(`${g}${sep}`) || g.startsWith(`${p}${sep}`);
}

function killGroup(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }
}

function isWorkerResponse(msg: unknown): msg is WorkerResponse {
  return isRecord(msg) && typeof msg['type'] === 'string';
}

function runWorkerBatch(opts: {
  readonly target: HoldoutTarget;
  readonly targetReal: string;
  readonly allowReads: readonly string[];
  readonly workdirReal: string;
  readonly tmpdirReal: string;
  readonly cases: readonly ScheduledCase[];
  readonly limits: ResolvedLimits;
}): Promise<WorkerRunResult> {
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
      env: {
        PATH: process.env['PATH'] ?? '',
        TZ: 'UTC',
        TMPDIR: opts.tmpdirReal,
        HOLDOUT_WORKDIR: opts.workdirReal,
      },
    });

    const pid = child.pid ?? null;
    const outcomes: CaseOutcome[] = [];
    let outputBytes = 0;
    let settled = false;
    let shuttingDown = false;
    let failureCode: HoldoutFailureCode | null = null;
    let failureReason = '';
    let failedCaseId = '<system>';
    let failedVisibility: 'visible' | 'hidden' | 'system' = 'system';
    let currentIndex = -1;
    let expectedNonce = '';
    let caseTimer: ReturnType<typeof setTimeout> | null = null;

    const clearCaseTimer = (): void => {
      if (caseTimer !== null) {
        clearTimeout(caseTimer);
        caseTimer = null;
      }
    };

    const failAndKill = (
      code: HoldoutFailureCode,
      reason: string,
      caseId: string,
      vis: 'visible' | 'hidden' | 'system',
    ): void => {
      if (failureCode === null) {
        failureCode = code;
        failureReason = reason;
        failedCaseId = caseId;
        failedVisibility = vis;
      }
      clearCaseTimer();
      killGroup(child.pid);
    };

    const wallTimer = setTimeout(() => {
      const cur = opts.cases[currentIndex];
      failAndKill(
        'TIMEOUT',
        `worker exceeded wall budget (${opts.limits.maxWallMs}ms)`,
        cur?.id ?? '<wall>',
        cur?.visibility ?? 'system',
      );
    }, opts.limits.maxWallMs);

    const finish = (exitCode: number | null, exitSignal: NodeJS.Signals | null): void => {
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
      resolveRun({
        pid,
        exitCode,
        exitSignal,
        outcomes,
        failureCode: code,
        failureReason: reason,
        failedCaseId: cId,
        failedVisibility: cVis,
        outputBytes,
      });
    };

    const onOutput = (chunk: Buffer): void => {
      outputBytes += chunk.byteLength;
      if (outputBytes > opts.limits.maxOutputBytes) {
        const cur = opts.cases[currentIndex];
        failAndKill(
          'OUTPUT_LIMIT_EXCEEDED',
          `worker emitted ${outputBytes} bytes of stdout/stderr (limit ${opts.limits.maxOutputBytes})`,
          cur?.id ?? '<stdio>',
          cur?.visibility ?? 'system',
        );
      }
    };

    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);

    const sendNextCase = (): void => {
      currentIndex++;
      const next = opts.cases[currentIndex];
      if (next === undefined) {
        shuttingDown = true;
        clearCaseTimer();
        const req: WorkerRequest = { type: 'shutdown' };
        if (child.connected) child.send(req);
        return;
      }
      expectedNonce = randomBytes(16).toString('hex');
      clearCaseTimer();
      caseTimer = setTimeout(() => {
        failAndKill('TIMEOUT', `case "${next.id}" exceeded ${opts.limits.maxCaseMs}ms`, next.id, next.visibility);
      }, opts.limits.maxCaseMs);
      const req: WorkerRequest = {
        type: 'run',
        nonce: expectedNonce,
        caseId: next.id,
        args: next.args,
        caseSubdir: `c-${String(currentIndex).padStart(4, '0')}`,
      };
      if (child.connected) child.send(req);
    };

    child.on('message', (msg: unknown) => {
      if (settled || !isWorkerResponse(msg)) return;
      if (msg.type === 'ready') {
        const initReq: WorkerRequest = {
          type: 'init',
          moduleFile: opts.targetReal,
          exportName: opts.target.exportName,
          workdir: opts.workdirReal,
          maxEffectsPerCase: opts.limits.maxEffectsPerCase,
        };
        if (child.connected) child.send(initReq);
        return;
      }
      if (msg.type === 'initialized') {
        sendNextCase();
        return;
      }
      if (msg.type === 'init-error' || msg.type === 'fatal') {
        const cur = opts.cases[currentIndex];
        const code: HoldoutFailureCode = msg.sandboxEscape ? 'SANDBOX_ESCAPE_ATTEMPT' : 'EXIT_CODE_MISMATCH';
        failAndKill(code, `${msg.type}: ${msg.name}${msg.code ? ` [${msg.code}]` : ''}: ${msg.message}`, cur?.id ?? '<init>', cur?.visibility ?? 'system');
        return;
      }
      if (msg.type === 'result') {
        const cur = opts.cases[currentIndex];
        if (cur === undefined || msg.nonce !== expectedNonce || msg.caseId !== cur.id) {
          failAndKill(
            'SANDBOX_ESCAPE_ATTEMPT',
            `unexpected IPC result nonce or caseId (got "${msg.caseId}", expected "${cur?.id ?? '<none>'}")`,
            cur?.id ?? '<ipc>',
            cur?.visibility ?? 'system',
          );
          return;
        }
        clearCaseTimer();
        if (msg.sandboxEscape) {
          failAndKill(
            'SANDBOX_ESCAPE_ATTEMPT',
            `candidate triggered permission violation on "${cur.id}": ${msg.throws?.message ?? 'ERR_ACCESS_DENIED'}`,
            cur.id,
            cur.visibility,
          );
          return;
        }
        if (msg.rssBytes > opts.limits.maxRssBytes || msg.heapBytes > opts.limits.maxHeapBytes) {
          failAndKill(
            'MEMORY_LIMIT_EXCEEDED',
            `case "${cur.id}" exceeded memory budget (rss=${msg.rssBytes}, heap=${msg.heapBytes})`,
            cur.id,
            cur.visibility,
          );
          return;
        }
        if (msg.effectOverflow) {
          failAndKill(
            'EFFECT_TRACE_MISMATCH',
            `case "${cur.id}" exceeded maxEffectsPerCase (${opts.limits.maxEffectsPerCase})`,
            cur.id,
            cur.visibility,
          );
          return;
        }
        outcomes.push({
          caseId: msg.caseId,
          ok: msg.ok,
          value: msg.value,
          throws: msg.throws,
          sandboxEscape: msg.sandboxEscape,
          effects: msg.effects,
          effectOverflow: msg.effectOverflow,
          fsEffects: msg.fsEffects,
          rssBytes: msg.rssBytes,
          heapBytes: msg.heapBytes,
        });
        sendNextCase();
      }
    });

    child.on('error', (err) => {
      failAndKill('EXIT_CODE_MISMATCH', `worker spawn error: ${err.message}`, '<spawn>', 'system');
      finish(null, null);
    });

    child.on('exit', (code, signal) => {
      if (shuttingDown && failureCode === null && code === 0) {
        finish(0, null);
        return;
      }
      finish(code, signal);
    });
  });
}

function makeReject(opts: {
  readonly code: HoldoutFailureCode;
  readonly reason: string;
  readonly seed: number;
  readonly callerPid: number;
  readonly refPid: number | null;
  readonly candPid: number | null;
  readonly visibleTotal: number;
  readonly visiblePassed: number;
  readonly hiddenTotal: number;
  readonly hiddenPassed: number;
  readonly effectsChecked: boolean;
  readonly sealVerified: boolean;
  readonly candidateExitCode: number | null;
  readonly firstFailure: HoldoutFailureDetail;
  readonly startedAt: number;
}): HoldoutReport {
  return {
    ok: false,
    verdict: 'REJECT',
    reasonCode: opts.code,
    reason: opts.reason,
    seed: opts.seed,
    pids: {
      caller: opts.callerPid,
      verifier: process.pid,
      reference: opts.refPid,
      candidate: opts.candPid,
    },
    cases: {
      visibleTotal: opts.visibleTotal,
      visiblePassed: opts.visiblePassed,
      hiddenTotal: opts.hiddenTotal,
      hiddenPassed: opts.hiddenPassed,
    },
    effectsChecked: opts.effectsChecked,
    sealVerified: opts.sealVerified,
    candidateExitCode: opts.candidateExitCode,
    firstFailure: opts.firstFailure,
    durationMs: Math.max(1, Math.round(performance.now() - opts.startedAt)),
  };
}

/** Executes the full out-of-band verification workflow inside the verifier child process. */
export async function executeHoldoutVerification(spec: HoldoutSpec, callerPid: number): Promise<HoldoutReport> {
  const startedAt = performance.now();
  const seed = spec.seed !== undefined && Number.isInteger(spec.seed) ? spec.seed : randomBytes(4).readUInt32BE(0);
  const limits = resolveLimits(spec.limits);
  const checkEffects = spec.checkEffects !== false;
  const requireNonVacuous = spec.requireNonVacuous !== false;
  const visibleCases = spec.visibleCases ?? [];

  const rejectEarly = (code: HoldoutFailureCode, reason: string, sealVerified = false): HoldoutReport => makeReject({
    code,
    reason,
    seed,
    callerPid,
    refPid: null,
    candPid: null,
    visibleTotal: visibleCases.length,
    visiblePassed: 0,
    hiddenTotal: 0,
    hiddenPassed: 0,
    effectsChecked: checkEffects,
    sealVerified,
    candidateExitCode: null,
    firstFailure: { caseId: '<spec>', visibility: 'system', detail: reason },
    startedAt,
  });

  if (!spec.reference?.file || !spec.candidate?.file || !spec.generator?.file) {
    return rejectEarly('INVALID_SPEC', 'reference.file, candidate.file, and generator.file are required');
  }
  if (!Number.isInteger(spec.generator.count) || spec.generator.count < 1) {
    return rejectEarly('INVALID_SPEC', `generator.count must be a positive integer (got ${String(spec.generator.count)})`);
  }
  const refPath = resolve(spec.reference.file);
  const candPath = resolve(spec.candidate.file);
  const genPath = resolve(spec.generator.file);
  for (const [label, file] of [['reference', refPath], ['candidate', candPath], ['generator', genPath]] as const) {
    if (!existsSync(file)) return rejectEarly('INVALID_SPEC', `${label}.file does not exist: ${file}`);
  }
  const refReal = realpathSync(refPath);
  const candReal = realpathSync(candPath);
  const genReal = realpathSync(genPath);
  const sealedReal: string[] = [];
  for (const sf of spec.sealedFiles ?? []) {
    const abs = resolve(sf);
    if (!existsSync(abs)) return rejectEarly('INVALID_SPEC', `sealed file does not exist: ${abs}`);
    sealedReal.push(realpathSync(abs));
  }

  // Private verifier-only vault (0o700) + isolated worker directories.
  const scratchRoot = realpathSync(mkdtempSync(join(tmpdir(), 'siso-holdout-')));
  const vaultDir = join(scratchRoot, 'vault');
  const refWorkdir = join(scratchRoot, 'ref-work');
  const refTmpdir = join(scratchRoot, 'ref-tmp');
  const candWorkdir = join(scratchRoot, 'cand-work');
  const candTmpdir = join(scratchRoot, 'cand-tmp');
  mkdirSync(vaultDir, { mode: 0o700 });
  mkdirSync(refWorkdir, { mode: 0o700 });
  mkdirSync(refTmpdir, { mode: 0o700 });
  mkdirSync(candWorkdir, { mode: 0o700 });
  mkdirSync(candTmpdir, { mode: 0o700 });

  const canaryFile = join(vaultDir, 'holdout-canary.secret');
  writeFileSync(canaryFile, `holdout-canary:${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });

  try {
    // Compute candidate read grants and fail closed if any grant overlaps unmounted protected paths.
    const protectedForCandidate = [vaultDir, genReal, refWorkdir, refTmpdir, ...sealedReal];
    if (refReal !== candReal) protectedForCandidate.push(refReal);

    const candGrants = [candReal, ...(spec.candidate.allowRead ?? []).map((p) => realpathSync(resolve(p)))];
    for (const grant of candGrants) {
      for (const prot of protectedForCandidate) {
        if (pathOverlaps(grant, prot)) {
          return rejectEarly('INVALID_SPEC', `candidate allowRead grant "${grant}" overlaps protected holdout path "${prot}"`);
        }
      }
    }
    const refGrants = [refReal, ...(spec.reference.allowRead ?? []).map((p) => realpathSync(resolve(p)))];
    const refDir = dirname(refReal);
    const candDir = dirname(candReal);
    // Grant parent directory ONLY when it does not overlap any protected path (so candidate local imports work safely).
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
      return rejectEarly('INVALID_SPEC', `failed to load generator module: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isRecord(genMod) || typeof genMod[spec.generator.exportName] !== 'function') {
      return rejectEarly('INVALID_SPEC', `generator export "${spec.generator.exportName}" is not a function`);
    }
    const genFn = genMod[spec.generator.exportName] as (s: number, n: number) => unknown;
    const lawFn = spec.generator.lawExportName !== undefined
      ? (typeof genMod[spec.generator.lawExportName] === 'function'
        ? (genMod[spec.generator.lawExportName] as (args: readonly unknown[], out: CanonicalJson, effects: readonly EffectEvent[]) => unknown)
        : null)
      : undefined;
    if (spec.generator.lawExportName !== undefined && lawFn === null) {
      return rejectEarly('INVALID_SPEC', `generator law export "${spec.generator.lawExportName}" is not a function`);
    }

    const rawHidden = await genFn(seed, spec.generator.count);
    if (!Array.isArray(rawHidden) || rawHidden.length < spec.generator.count) {
      return rejectEarly('INVALID_SPEC', `generator produced ${Array.isArray(rawHidden) ? rawHidden.length : 0} hidden cases, need >= ${spec.generator.count}`);
    }
    const hiddenScheduled: ScheduledCase[] = rawHidden.map((entry: unknown, idx: number) => {
      if (isRecord(entry) && Array.isArray(entry['args'])) {
        const id = typeof entry['id'] === 'string' && entry['id'] ? entry['id'] : `hidden-${idx}`;
        return { id, visibility: 'hidden', args: entry['args'] };
      }
      if (Array.isArray(entry)) {
        return { id: `hidden-${idx}`, visibility: 'hidden', args: entry };
      }
      return { id: `hidden-${idx}`, visibility: 'hidden', args: [entry] };
    });
    const visibleScheduled: ScheduledCase[] = visibleCases.map((c) => ({ id: c.id, visibility: 'visible', args: c.args }));
    const allCases: readonly ScheduledCase[] = [...visibleScheduled, ...hiddenScheduled];

    // Step 1: Run Reference in its isolated `--permission` worker.
    const refRun = await runWorkerBatch({
      target: spec.reference,
      targetReal: refReal,
      allowReads: [...new Set(refGrants)],
      workdirReal: refWorkdir,
      tmpdirReal: refTmpdir,
      cases: allCases,
      limits,
    });
    if (refRun.failureCode !== null || refRun.outcomes.length !== allCases.length) {
      return makeReject({
        code: 'REFERENCE_FAILED',
        reason: `reference worker failed (${refRun.failureCode ?? 'INCOMPLETE'}): ${refRun.failureReason}`,
        seed,
        callerPid,
        refPid: refRun.pid,
        candPid: null,
        visibleTotal: visibleScheduled.length,
        visiblePassed: 0,
        hiddenTotal: hiddenScheduled.length,
        hiddenPassed: 0,
        effectsChecked: checkEffects,
        sealVerified: true,
        candidateExitCode: null,
        firstFailure: { caseId: refRun.failedCaseId, visibility: refRun.failedVisibility, detail: refRun.failureReason },
        startedAt,
      });
    }

    // Step 2: Reject vacuous hidden benchmarks before comparing candidate (defeats double-null / no-op parity).
    if (requireNonVacuous) {
      const hiddenOutcomes = refRun.outcomes.slice(visibleScheduled.length);
      const anyNonVacuous = hiddenOutcomes.some((o) => !isVacuousCaseOutcome(o.ok, o.value, o.effects, o.fsEffects));
      if (!anyNonVacuous) {
        return makeReject({
          code: 'VACUOUS_OUTPUT',
          reason: `all ${hiddenOutcomes.length} hidden reference outcomes are vacuous (null/empty/error with 0 effects)`,
          seed,
          callerPid,
          refPid: refRun.pid,
          candPid: null,
          visibleTotal: visibleScheduled.length,
          visiblePassed: 0,
          hiddenTotal: hiddenScheduled.length,
          hiddenPassed: 0,
          effectsChecked: checkEffects,
          sealVerified: true,
          candidateExitCode: null,
          firstFailure: { caseId: hiddenScheduled[0]?.id ?? '<hidden>', visibility: 'hidden', detail: 'vacuous hidden reference outputs' },
          startedAt,
        });
      }
    }

    // Step 3: Run Candidate in a completely separate `--permission` worker process.
    const candRun = await runWorkerBatch({
      target: spec.candidate,
      targetReal: candReal,
      allowReads: [...new Set(candGrants)],
      workdirReal: candWorkdir,
      tmpdirReal: candTmpdir,
      cases: allCases,
      limits,
    });

    // Step 4: Post-run tamper seal check (always runs before declaring PASS, and takes priority on tamper).
    let tamperedFile: string | null = null;
    for (const [f, wantSha] of preSeals) {
      if (!existsSync(f) || sha256File(f) !== wantSha) {
        tamperedFile = f;
        break;
      }
    }
    const sealVerified = tamperedFile === null;
    if (!sealVerified) {
      return makeReject({
        code: 'HOLDOUT_TAMPERED',
        reason: `sealed holdout artifact modified or removed during verification: ${tamperedFile}`,
        seed,
        callerPid,
        refPid: refRun.pid,
        candPid: candRun.pid,
        visibleTotal: visibleScheduled.length,
        visiblePassed: 0,
        hiddenTotal: hiddenScheduled.length,
        hiddenPassed: 0,
        effectsChecked: checkEffects,
        sealVerified: false,
        candidateExitCode: candRun.exitCode,
        firstFailure: { caseId: '<seal>', visibility: 'system', detail: `tampered: ${tamperedFile}` },
        startedAt,
      });
    }

    // Step 5: Process isolation / runtime / resource failures on candidate worker.
    if (candRun.pid !== null && (candRun.pid === refRun.pid || candRun.pid === process.pid || candRun.pid === callerPid)) {
      return makeReject({
        code: 'SANDBOX_ESCAPE_ATTEMPT',
        reason: `candidate did not execute in a distinct OS process (pid=${candRun.pid})`,
        seed,
        callerPid,
        refPid: refRun.pid,
        candPid: candRun.pid,
        visibleTotal: visibleScheduled.length,
        visiblePassed: 0,
        hiddenTotal: hiddenScheduled.length,
        hiddenPassed: 0,
        effectsChecked: checkEffects,
        sealVerified: true,
        candidateExitCode: candRun.exitCode,
        firstFailure: { caseId: '<pid>', visibility: 'system', detail: 'non-distinct worker PID' },
        startedAt,
      });
    }

    if (candRun.failureCode !== null) {
      return makeReject({
        code: candRun.failureCode,
        reason: candRun.failureReason,
        seed,
        callerPid,
        refPid: refRun.pid,
        candPid: candRun.pid,
        visibleTotal: visibleScheduled.length,
        visiblePassed: 0,
        hiddenTotal: hiddenScheduled.length,
        hiddenPassed: 0,
        effectsChecked: checkEffects,
        sealVerified: true,
        candidateExitCode: candRun.exitCode,
        firstFailure: { caseId: candRun.failedCaseId, visibility: candRun.failedVisibility, detail: candRun.failureReason },
        startedAt,
      });
    }

    // Step 6: Compare outputs, throw shapes, ordered effect traces, filesystem effects, and optional laws.
    let visiblePassed = 0;
    let hiddenPassed = 0;
    for (let i = 0; i < allCases.length; i++) {
      const c = allCases[i];
      const refOut = refRun.outcomes[i];
      const candOut = candRun.outcomes[i];
      if (c === undefined || refOut === undefined || candOut === undefined) continue;

      const rejectCase = (code: HoldoutFailureCode, detail: string): HoldoutReport => makeReject({
        code,
        reason: `${c.visibility} case "${c.id}": ${detail}`,
        seed,
        callerPid,
        refPid: refRun.pid,
        candPid: candRun.pid,
        visibleTotal: visibleScheduled.length,
        visiblePassed,
        hiddenTotal: hiddenScheduled.length,
        hiddenPassed,
        effectsChecked: checkEffects,
        sealVerified: true,
        candidateExitCode: candRun.exitCode,
        firstFailure: { caseId: c.id, visibility: c.visibility, detail },
        startedAt,
      });

      if (refOut.ok !== candOut.ok) {
        return rejectCase(
          'THROW_MISMATCH',
          refOut.ok
            ? `reference returned cleanly, candidate threw ${candOut.throws?.name ?? 'Error'}: ${candOut.throws?.message ?? ''}`
            : `reference threw ${refOut.throws?.name ?? 'Error'}, candidate returned cleanly`,
        );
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
        if (refStr !== candStr) {
          return rejectCase('OUTPUT_MISMATCH', `expected ${refStr.slice(0, 140)}, got ${candStr.slice(0, 140)}`);
        }
      }

      if (checkEffects) {
        const refEff = JSON.stringify(refOut.effects);
        const candEff = JSON.stringify(candOut.effects);
        if (refEff !== candEff) {
          return rejectCase(
            'EFFECT_TRACE_MISMATCH',
            `ordered effects diverged: expected ${refOut.effects.length} (${refEff.slice(0, 120)}), got ${candOut.effects.length} (${candEff.slice(0, 120)})`,
          );
        }
        const refFs = JSON.stringify(refOut.fsEffects);
        const candFs = JSON.stringify(candOut.fsEffects);
        if (refFs !== candFs) {
          return rejectCase(
            'EFFECT_TRACE_MISMATCH',
            `filesystem effects diverged: expected ${refFs.slice(0, 120)}, got ${candFs.slice(0, 120)}`,
          );
        }
      }

      if (lawFn !== undefined && lawFn !== null && candOut.ok) {
        const lawVerdict = await lawFn(c.args, candOut.value, candOut.effects);
        if (lawVerdict !== true) {
          return rejectCase('LAW_VIOLATION', typeof lawVerdict === 'string' ? lawVerdict : 'generator law returned false');
        }
      }

      if (c.visibility === 'visible') visiblePassed++;
      else hiddenPassed++;
    }

    return {
      ok: true,
      verdict: 'PASS',
      reasonCode: null,
      reason: `passed ${visiblePassed}/${visibleScheduled.length} visible + ${hiddenPassed}/${hiddenScheduled.length} hidden holdout cases`,
      seed,
      pids: {
        caller: callerPid,
        verifier: process.pid,
        reference: refRun.pid,
        candidate: candRun.pid,
      },
      cases: {
        visibleTotal: visibleScheduled.length,
        visiblePassed,
        hiddenTotal: hiddenScheduled.length,
        hiddenPassed,
      },
      effectsChecked: checkEffects,
      sealVerified: true,
      candidateExitCode: candRun.exitCode,
      firstFailure: null,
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
  const handleVerify = async (msg: VerifierIpcRequest): Promise<void> => {
    try {
      const report = await executeHoldoutVerification(msg.spec, msg.callerPid);
      send({ type: 'report', report }, () => {
        process.exit(0);
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      send({
        type: 'report',
        report: makeReject({
          code: 'INVALID_SPEC',
          reason: `verifier internal error: ${reason}`,
          seed: 0,
          callerPid: msg.callerPid,
          refPid: null,
          candPid: null,
          visibleTotal: 0,
          visiblePassed: 0,
          hiddenTotal: 0,
          hiddenPassed: 0,
          effectsChecked: true,
          sealVerified: false,
          candidateExitCode: null,
          firstFailure: { caseId: '<verifier>', visibility: 'system', detail: reason },
          startedAt: performance.now(),
        }),
      }, () => {
        process.exit(1);
      });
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
