// Out-of-Band Behavioral + Effects Holdout Gate.
// Spawns an isolated verifier child process (`verifierPid !== callerPid`) which alone loads the
// hidden input generator, executes reference and candidate inside separate `--permission` workers,
// checks deep canonical outputs, ordered side-effect traces, filesystem effects, exit codes,
// resource limits, non-vacuousness, and SHA-256 tamper seals.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../contract/contract.api.ts';
import { makeSystemReject } from './lib/holdout-verifier.ts';
import type { HoldoutFailureCode, HoldoutReport, HoldoutSpec } from './lib/holdout-verifier.ts';

export { canonicalize, canonicalString, recordEffect } from './lib/holdout-effects.ts';
export type { CanonicalJson, EffectEvent, FsEffectEntry } from './lib/holdout-effects.ts';
export type {
  HoldoutCase,
  HoldoutFailureCode,
  HoldoutFailureDetail,
  HoldoutGenerator,
  HoldoutLimits,
  HoldoutReport,
  HoldoutSpec,
  HoldoutTarget,
} from './lib/holdout-verifier.ts';

const VERIFIER_FILE = realpathSync(fileURLToPath(new URL('./lib/holdout-verifier.ts', import.meta.url)));

function isReportMessage(msg: unknown): msg is { readonly type: 'report'; readonly report: HoldoutReport } {
  return isRecord(msg) && msg['type'] === 'report' && isRecord(msg['report']);
}

/** Runs the out-of-band behavioral + effects holdout gate in a separate child verifier process. */
export function runHoldoutGate(spec: HoldoutSpec): Promise<HoldoutReport> {
  const startedAt = performance.now();
  const outerTimeoutMs = Math.max(15_000, (spec.limits?.maxWallMs ?? 10_000) * 3);

  return new Promise((resolveReport) => {
    const child = spawn(process.execPath, [VERIFIER_FILE], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, TZ: 'UTC' },
    });

    let settled = false;
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => { if (stderrTail.length < 4096) stderrTail += chunk.toString('utf8'); });

    const finish = (report: HoldoutReport): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveReport(report);
    };

    const failClosed = (reason: string, code: HoldoutFailureCode = 'EXIT_CODE_MISMATCH'): void => {
      finish(makeSystemReject({
        code, reason, seed: spec.seed ?? 0, callerPid: process.pid, verifierPid: child.pid ?? 0,
        visibleTotal: spec.visibleCases?.length ?? 0, effectsChecked: spec.checkEffects !== false, startedAt,
      }));
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      failClosed(`out-of-band verifier process timed out after ${outerTimeoutMs}ms`, 'TIMEOUT');
    }, outerTimeoutMs);

    child.on('message', (msg: unknown) => {
      if (!isReportMessage(msg)) return;
      if (msg.report.pids.verifier === process.pid) {
        failClosed('verifier did not execute out-of-band (verifierPid === callerPid)', 'SANDBOX_ESCAPE_ATTEMPT');
        return;
      }
      finish(msg.report);
    });

    child.on('error', (err) => failClosed(`failed to spawn out-of-band verifier: ${err.message}`));
    // 'close', not 'exit': on Linux 'exit' can come before the child's last IPC message is read (29 of 200 lost under load).
    child.on('close', (code, signal) => {
      if (settled) return;
      const tail = stderrTail.trim();
      failClosed(`verifier exited without report (code=${String(code)}, signal=${String(signal)})${tail ? `: ${tail}` : ''}`);
    });

    child.send({ type: 'verify', callerPid: process.pid, spec });
  });
}
