// Event-driven pixel settle loop: waits for network-idle, document.fonts.ready, QUIET_FRAMES
// MutationObserver quiet frames, and two consecutive identical PNG captures. Zero fixed sleeps.
import { createHash } from 'node:crypto';

export const DEFAULT_QUIET_FRAMES = 2;
export const DEFAULT_MAX_FRAMES = 60;
export const DEFAULT_MAX_ROUNDS = 5;
export const DEFAULT_SETTLE_TIMEOUT_MS = 10_000;

export type SettleFailureCode =
  | 'UNSTABLE_RENDER'
  | 'NETWORK_IDLE_TIMEOUT'
  | 'FONTS_TIMEOUT'
  | 'SETTLE_TIMEOUT'
  | 'INVALID_OPTIONS'
  | 'EMPTY_CAPTURE';

export class SettleError extends Error {
  readonly code: SettleFailureCode;
  constructor(code: SettleFailureCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SettleError';
    this.code = code;
  }
}

export interface QuietFramesOutcome {
  readonly quiet: boolean;
  readonly framesObserved: number;
  readonly mutationsObserved: number;
}

export interface SettleDriver {
  /** Resolves once in-flight network requests settle to idle. */
  waitForNetworkIdle(signal: AbortSignal): Promise<void>;
  /** Resolves once `document.fonts.ready` settles. */
  waitForFontsReady(signal: AbortSignal): Promise<void>;
  /** Waits for `quietFrames` consecutive animation frames with zero DOM mutations. */
  waitForQuietFrames(params: {
    readonly quietFrames: number;
    readonly maxFrames: number;
    readonly signal: AbortSignal;
  }): Promise<QuietFramesOutcome>;
  /** Captures the current viewport as a PNG buffer. */
  capturePng(signal: AbortSignal): Promise<Buffer>;
}

export interface SettleOptions {
  /** Consecutive animation frames with zero DOM mutations required. Default: 2. */
  readonly quietFrames?: number;
  /** Maximum animation frames to wait per quiet-frame check before declaring UNSTABLE_RENDER. Default: 60. */
  readonly maxFrames?: number;
  /** Maximum screenshot stability comparison rounds before declaring UNSTABLE_RENDER. Default: 5. */
  readonly maxRounds?: number;
  /** Hard cancellation deadline for hung driver promises (never used as a sleep wait). Default: 10000 ms. */
  readonly timeoutMs?: number;
  /** Optional external abort signal. */
  readonly signal?: AbortSignal;
}

export type SettleResult =
  | {
      readonly ok: true;
      readonly png: Buffer;
      readonly sha256: string;
      readonly rounds: number;
      readonly quietFrames: number;
      readonly totalFramesObserved: number;
      readonly totalMutationsObserved: number;
    }
  | {
      readonly ok: false;
      readonly code: SettleFailureCode;
      readonly message: string;
      readonly rounds: number;
      readonly totalFramesObserved: number;
      readonly totalMutationsObserved: number;
    };

/**
 * Generates a pure browser-side script that waits for `document.fonts.ready` and then
 * observes `quietFrames` consecutive `requestAnimationFrame` ticks with zero DOM mutations.
 * Contains zero fixed sleeps (`setTimeout` is never used).
 */
export function buildQuietFramesScript(
  quietFrames = DEFAULT_QUIET_FRAMES,
  maxFrames = DEFAULT_MAX_FRAMES,
): string {
  const q = Math.max(1, Math.trunc(quietFrames));
  const m = Math.max(q, Math.trunc(maxFrames));
  return [
    '(async () => {',
    '  if (document.fonts && typeof document.fonts.ready?.then === "function") {',
    '    await document.fonts.ready;',
    '  }',
    '  return await new Promise((resolve) => {',
    '    let dirty = false;',
    '    let quietStreak = 0;',
    '    let framesObserved = 0;',
    '    let mutationsObserved = 0;',
    '    const root = document.documentElement || document.body;',
    '    const observer = new MutationObserver((records) => {',
    '      if (records.length > 0) {',
    '        dirty = true;',
    '        mutationsObserved += records.length;',
    '      }',
    '    });',
    '    if (root) {',
    '      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });',
    '    }',
    '    const tick = () => {',
    '      framesObserved += 1;',
    '      if (dirty) {',
    '        quietStreak = 0;',
    '        dirty = false;',
    '      } else {',
    '        quietStreak += 1;',
    '      }',
    `      if (quietStreak >= ${String(q)}) {`,
    '        observer.disconnect();',
    '        resolve({ quiet: true, framesObserved, mutationsObserved });',
    '        return;',
    '      }',
    `      if (framesObserved >= ${String(m)}) {`,
    '        observer.disconnect();',
    '        resolve({ quiet: false, framesObserved, mutationsObserved });',
    '        return;',
    '      }',
    '      requestAnimationFrame(tick);',
    '    };',
    '    requestAnimationFrame(tick);',
    '  });',
    '})()',
  ].join('\n');
}

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

function validateOptions(opts: SettleOptions): {
  readonly quietFrames: number;
  readonly maxFrames: number;
  readonly maxRounds: number;
  readonly timeoutMs: number;
} | null {
  const quietFrames = opts.quietFrames ?? DEFAULT_QUIET_FRAMES;
  const maxFrames = opts.maxFrames ?? DEFAULT_MAX_FRAMES;
  const maxRounds = opts.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
  if (!Number.isInteger(quietFrames) || quietFrames < 1) return null;
  if (!Number.isInteger(maxFrames) || maxFrames < quietFrames) return null;
  if (!Number.isInteger(maxRounds) || maxRounds < 1) return null;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  return { quietFrames, maxFrames, maxRounds, timeoutMs };
}

function linkDeadline(timeoutMs: number, external?: AbortSignal): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort(external?.reason ?? new SettleError('SETTLE_TIMEOUT', 'aborted by caller'));
  };
  if (external?.aborted) {
    onExternalAbort();
  } else if (external) {
    external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new SettleError('SETTLE_TIMEOUT', `exceeded ${String(timeoutMs)} ms settle deadline`));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
    },
  };
}

/**
 * Runs an event-driven settle loop:
 *   1. Wait for network idle
 *   2. Wait for `document.fonts.ready`
 *   3. Wait for `quietFrames` consecutive MutationObserver-quiet animation frames
 *   4. Require two consecutive identical PNG captures
 *
 * Rejects constantly mutating or drifting pages as `UNSTABLE_RENDER`. Zero fixed sleeps.
 */
export async function settlePage(driver: SettleDriver, options: SettleOptions = {}): Promise<SettleResult> {
  const cfg = validateOptions(options);
  if (!cfg) {
    return {
      ok: false,
      code: 'INVALID_OPTIONS',
      message: 'quietFrames >= 1, maxFrames >= quietFrames, maxRounds >= 1, and timeoutMs > 0 are required',
      rounds: 0,
      totalFramesObserved: 0,
      totalMutationsObserved: 0,
    };
  }

  const deadline = linkDeadline(cfg.timeoutMs, options.signal);
  let rounds = 0;
  let totalFramesObserved = 0;
  let totalMutationsObserved = 0;

  const waitBarrier = async (): Promise<SettleResult | null> => {
    try {
      await driver.waitForNetworkIdle(deadline.signal);
    } catch (e) {
      return {
        ok: false,
        code: deadline.signal.aborted ? 'SETTLE_TIMEOUT' : 'NETWORK_IDLE_TIMEOUT',
        message: e instanceof Error ? e.message : String(e),
        rounds,
        totalFramesObserved,
        totalMutationsObserved,
      };
    }
    try {
      await driver.waitForFontsReady(deadline.signal);
    } catch (e) {
      return {
        ok: false,
        code: deadline.signal.aborted ? 'SETTLE_TIMEOUT' : 'FONTS_TIMEOUT',
        message: e instanceof Error ? e.message : String(e),
        rounds,
        totalFramesObserved,
        totalMutationsObserved,
      };
    }
    const quiet = await driver.waitForQuietFrames({
      quietFrames: cfg.quietFrames,
      maxFrames: cfg.maxFrames,
      signal: deadline.signal,
    });
    totalFramesObserved += quiet.framesObserved;
    totalMutationsObserved += quiet.mutationsObserved;
    if (!quiet.quiet) {
      return {
        ok: false,
        code: 'UNSTABLE_RENDER',
        message: `DOM kept mutating across ${String(quiet.framesObserved)} frames`
          + ` (${String(quiet.mutationsObserved)} mutations); failed to achieve ${String(cfg.quietFrames)} quiet frames`,
        rounds,
        totalFramesObserved,
        totalMutationsObserved,
      };
    }
    return null;
  };

  try {
    const initialErr = await waitBarrier();
    if (initialErr) return initialErr;

    let prev = await driver.capturePng(deadline.signal);
    if (prev.length === 0) {
      return {
        ok: false,
        code: 'EMPTY_CAPTURE',
        message: 'initial PNG capture was empty',
        rounds: 0,
        totalFramesObserved,
        totalMutationsObserved,
      };
    }

    for (let round = 1; round <= cfg.maxRounds; round++) {
      rounds = round;
      const barrierErr = await waitBarrier();
      if (barrierErr) return barrierErr;

      const next = await driver.capturePng(deadline.signal);
      if (next.length === 0) {
        return {
          ok: false,
          code: 'EMPTY_CAPTURE',
          message: `PNG capture on round ${String(round)} was empty`,
          rounds,
          totalFramesObserved,
          totalMutationsObserved,
        };
      }

      if (prev.equals(next)) {
        return {
          ok: true,
          png: next,
          sha256: sha256Hex(next),
          rounds: round,
          quietFrames: cfg.quietFrames,
          totalFramesObserved,
          totalMutationsObserved,
        };
      }
      prev = next;
    }

    return {
      ok: false,
      code: 'UNSTABLE_RENDER',
      message: `PNG output did not stabilize within ${String(cfg.maxRounds)} comparison rounds`,
      rounds,
      totalFramesObserved,
      totalMutationsObserved,
    };
  } catch (e) {
    if (deadline.signal.aborted) {
      return {
        ok: false,
        code: 'SETTLE_TIMEOUT',
        message: e instanceof Error ? e.message : String(e),
        rounds,
        totalFramesObserved,
        totalMutationsObserved,
      };
    }
    return {
      ok: false,
      code: 'UNSTABLE_RENDER',
      message: e instanceof Error ? e.message : String(e),
      rounds,
      totalFramesObserved,
      totalMutationsObserved,
    };
  } finally {
    deadline.dispose();
  }
}

/** Convenience wrapper around `settlePage` that throws `SettleError` on failure. */
export async function assertPageSettled(
  driver: SettleDriver,
  options: SettleOptions = {},
): Promise<Extract<SettleResult, { readonly ok: true }>> {
  const result = await settlePage(driver, options);
  if (!result.ok) throw new SettleError(result.code, result.message);
  return result;
}
