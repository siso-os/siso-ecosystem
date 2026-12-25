// Sandboxed child worker executed by holdout-verifier under Node's `--permission` model.
// Captures private IPC send handle and locks down `process.send` BEFORE importing target code so
// candidate code cannot forge IPC verdicts or access unmounted holdout files. Strictly `node:*` imports.
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { diffWorkdir, snapshotWorkdir, withEffectCapture } from './holdout-effects.ts';
import type { CanonicalJson, EffectEvent, FsEffectEntry } from './holdout-effects.ts';

export type WorkerRequest =
  | { readonly type: 'init'; readonly moduleFile: string; readonly exportName: string; readonly workdir: string; readonly maxEffectsPerCase: number }
  | { readonly type: 'run'; readonly nonce: string; readonly caseId: string; readonly args: readonly unknown[]; readonly caseSubdir: string }
  | { readonly type: 'shutdown' };

export type WorkerResponse =
  | { readonly type: 'ready'; readonly pid: number }
  | { readonly type: 'initialized' }
  | { readonly type: 'init-error'; readonly name: string; readonly code: string; readonly message: string; readonly sandboxEscape: boolean }
  | {
    readonly type: 'result';
    readonly nonce: string;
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
  | { readonly type: 'fatal'; readonly name: string; readonly code: string; readonly message: string; readonly sandboxEscape: boolean };

function isWorkerRequest(msg: unknown): msg is WorkerRequest {
  return typeof msg === 'object' && msg !== null && 'type' in msg && typeof (msg as { type?: unknown }).type === 'string';
}

function errorSummary(err: unknown): { readonly name: string; readonly code: string; readonly message: string; readonly sandboxEscape: boolean } {
  if (err instanceof Error) {
    const code = 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
    const sandboxEscape = code === 'ERR_ACCESS_DENIED'
      || /ERR_ACCESS_DENIED|Access to this API has been restricted/i.test(err.message);
    return { name: err.name, code, message: err.message, sandboxEscape };
  }
  const msg = String(err);
  return { name: typeof err, code: '', message: msg, sandboxEscape: /ERR_ACCESS_DENIED/.test(msg) };
}

function startWorker(): void {
  const rawSend = typeof process.send === 'function' ? process.send.bind(process) : null;
  if (rawSend === null) {
    process.stderr.write('holdout-worker: IPC channel is required\n');
    process.exit(2);
  }
  const ipcSend = (msg: WorkerResponse): void => {
    rawSend(msg);
  };
  // Lock down process.send BEFORE loading any untrusted module so candidate code cannot forge IPC frames.
  Object.defineProperty(process, 'send', {
    value: () => {
      throw new Error('ERR_ACCESS_DENIED: holdout-worker blocked direct process.send');
    },
    writable: false,
    configurable: false,
  });

  let targetFn: ((...args: readonly unknown[]) => unknown) | null = null;
  let rootWorkdir = '';
  let maxEffectsPerCase = 1000;

  process.on('uncaughtException', (err) => {
    const info = errorSummary(err);
    ipcSend({ type: 'fatal', ...info });
    process.exit(info.sandboxEscape ? 77 : 1);
  });
  process.on('unhandledRejection', (reason) => {
    const info = errorSummary(reason);
    ipcSend({ type: 'fatal', ...info });
    process.exit(info.sandboxEscape ? 77 : 1);
  });

  const handleInit = async (msg: Extract<WorkerRequest, { readonly type: 'init' }>): Promise<void> => {
    rootWorkdir = msg.workdir;
    maxEffectsPerCase = msg.maxEffectsPerCase;
    try {
      const mod: unknown = await import(pathToFileURL(msg.moduleFile).href);
      if (typeof mod !== 'object' || mod === null) {
        ipcSend({ type: 'init-error', name: 'TypeError', code: '', message: 'loaded module is not an object', sandboxEscape: false });
        return;
      }
      const exported = Reflect.get(mod, msg.exportName);
      if (typeof exported !== 'function') {
        ipcSend({
          type: 'init-error',
          name: 'TypeError',
          code: '',
          message: `export "${msg.exportName}" is ${typeof exported}, expected function`,
          sandboxEscape: false,
        });
        return;
      }
      targetFn = exported as (...args: readonly unknown[]) => unknown;
      ipcSend({ type: 'initialized' });
    } catch (err) {
      ipcSend({ type: 'init-error', ...errorSummary(err) });
    }
  };

  const handleRun = async (msg: Extract<WorkerRequest, { readonly type: 'run' }>): Promise<void> => {
    const fn = targetFn;
    if (fn === null) {
      ipcSend({ type: 'fatal', name: 'Error', code: '', message: 'run requested before init', sandboxEscape: false });
      process.exit(1);
    }
    try {
      const caseDir = join(rootWorkdir, msg.caseSubdir);
      mkdirSync(caseDir, { recursive: true });
      process.chdir(caseDir);
      process.env['HOLDOUT_WORKDIR'] = caseDir;
      const beforeFs = snapshotWorkdir(caseDir);
      const captured = await withEffectCapture(maxEffectsPerCase, () => fn(...msg.args));
      const afterFs = snapshotWorkdir(caseDir);
      const fsEffects = diffWorkdir(beforeFs, afterFs);
      const mem = process.memoryUsage();
      ipcSend({
        type: 'result',
        nonce: msg.nonce,
        caseId: msg.caseId,
        ok: captured.ok,
        value: captured.value,
        throws: captured.throws,
        sandboxEscape: captured.sandboxEscape,
        effects: captured.effects,
        effectOverflow: captured.effectOverflow,
        fsEffects,
        rssBytes: mem.rss,
        heapBytes: mem.heapUsed,
      });
    } catch (err) {
      ipcSend({ type: 'fatal', ...errorSummary(err) });
      process.exit(1);
    }
  };

  process.on('message', (msg: unknown) => {
    if (!isWorkerRequest(msg)) return;
    if (msg.type === 'shutdown') {
      process.exit(0);
    }
    if (msg.type === 'init') {
      handleInit(msg).catch((err: unknown) => {
        ipcSend({ type: 'init-error', ...errorSummary(err) });
      });
      return;
    }
    if (msg.type === 'run') {
      handleRun(msg).catch((err: unknown) => {
        ipcSend({ type: 'fatal', ...errorSummary(err) });
        process.exit(1);
      });
    }
  });

  ipcSend({ type: 'ready', pid: process.pid });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startWorker();
}
