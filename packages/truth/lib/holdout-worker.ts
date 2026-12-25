// Sandboxed child worker executed by holdout-verifier under Node's `--permission` model.
// Captures private IPC send handle and locks down `process.send` BEFORE importing target code so
// candidate code cannot forge IPC verdicts or access unmounted holdout files. Strictly `node:*` imports.
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyError, diffWorkdir, snapshotWorkdir, withEffectCapture } from './holdout-effects.ts';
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

function startWorker(): void {
  const rawSend = typeof process.send === 'function' ? process.send.bind(process) : null;
  if (rawSend === null) {
    process.stderr.write('holdout-worker: IPC channel is required\n');
    process.exit(2);
  }
  const ipcSend = (msg: WorkerResponse): void => { rawSend(msg); };
  const failFatal = (err: unknown): never => {
    const info = classifyError(err);
    ipcSend({ type: 'fatal', ...info });
    process.exit(info.sandboxEscape ? 77 : 1);
  };
  // Lock down process.send BEFORE loading any untrusted module so candidate code cannot forge IPC frames.
  Object.defineProperty(process, 'send', {
    value: () => { throw new Error('ERR_ACCESS_DENIED: holdout-worker blocked direct process.send'); },
    writable: false,
    configurable: false,
  });

  let targetFn: (...args: readonly unknown[]) => unknown = () => undefined;
  let rootWorkdir = '';
  let maxEffectsPerCase = 1000;

  process.on('uncaughtException', failFatal);
  process.on('unhandledRejection', failFatal);

  const handleInit = async (msg: Extract<WorkerRequest, { readonly type: 'init' }>): Promise<void> => {
    rootWorkdir = msg.workdir;
    maxEffectsPerCase = msg.maxEffectsPerCase;
    try {
      const mod: unknown = await import(pathToFileURL(msg.moduleFile).href);
      const exported = Reflect.get(mod as Record<string, unknown>, msg.exportName);
      if (typeof exported !== 'function') {
        const message = `export "${msg.exportName}" is ${typeof exported}, expected function`;
        ipcSend({ type: 'init-error', name: 'TypeError', code: '', message, sandboxEscape: false });
        return;
      }
      targetFn = exported as (...args: readonly unknown[]) => unknown;
      ipcSend({ type: 'initialized' });
    } catch (err) {
      ipcSend({ type: 'init-error', ...classifyError(err) });
    }
  };

  const handleRun = async (msg: Extract<WorkerRequest, { readonly type: 'run' }>): Promise<void> => {
    const caseDir = join(rootWorkdir, msg.caseSubdir);
    mkdirSync(caseDir, { recursive: true });
    process.chdir(caseDir);
    process.env['HOLDOUT_WORKDIR'] = caseDir;
    const beforeFs = snapshotWorkdir(caseDir);
    const captured = await withEffectCapture(maxEffectsPerCase, () => targetFn(...msg.args));
    const fsEffects = diffWorkdir(beforeFs, snapshotWorkdir(caseDir));
    const mem = process.memoryUsage();
    ipcSend({
      type: 'result', nonce: msg.nonce, caseId: msg.caseId, ...captured, fsEffects, rssBytes: mem.rss, heapBytes: mem.heapUsed,
    });
  };

  process.on('message', (msg: unknown) => {
    if (!isWorkerRequest(msg)) return;
    if (msg.type === 'shutdown') process.exit(0);
    if (msg.type === 'init') {
      handleInit(msg).catch((err: unknown) => ipcSend({ type: 'init-error', ...classifyError(err) }));
      return;
    }
    if (msg.type === 'run') handleRun(msg).catch(failFatal);
  });

  ipcSend({ type: 'ready', pid: process.pid });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startWorker();
}
