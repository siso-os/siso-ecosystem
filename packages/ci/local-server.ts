// A private Unix socket is bound to one trusted worktree and mode. Clients can
// request that verification, never a command, path, ref, environment or adapter.
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { field, parseJson } from '../contract/contract.api.ts';
import type { CiMode } from './engine.api.ts';
import type { LocalEngine, LocalReport } from './engine.ts';

export function success(report: unknown): boolean {
  if (field(report, 'schema') !== 'siso.ci-local/1') return false;
  const mode = field(report, 'mode'), status = field(report, 'status');
  if (mode === 'graph' || mode === 'plan') return status === 'planned' && field(report, 'executed') === false;
  return (mode === 'focus' || mode === 'audit' || mode === 'pr') && status === 'passed' && field(report, 'executed') === true;
}

export async function listenLocal(engine: LocalEngine, mode: CiMode) {
  const dir = mkdtempSync(join(tmpdir(), 'siso-ci-'));
  const path = join(dir, 'local.sock');
  const server = createServer(socket => {
    socket.setTimeout(620_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    void engine.request(mode).then(
      r => socket.end(JSON.stringify(r) + '\n'),
      () => socket.end('{"status":"failed","executed":false}\n'),
    );
  });
  server.maxConnections = 32;
  try {
    await new Promise<void>((ready, fail) => {
      server.once('error', fail);
      server.listen(path, () => { server.off('error', fail); ready(); });
    });
  } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
  return {
    path,
    close: () => new Promise<void>((done) => {
      server.close(() => { rmSync(dir, { recursive: true, force: true }); done(); });
    }),
  };
}

export function connectLocal(path: string): Promise<unknown> {
  return new Promise((done, fail) => {
    const socket = createConnection(path);
    let response = '';
    socket.setTimeout(620_000, () => socket.destroy(new Error('local verifier timeout')));
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      response += String(chunk);
      if (response.length > 32 * 1024 * 1024) socket.destroy(new Error('oversize local response'));
    });
    socket.once('error', fail);
    socket.once('end', () => {
      try { done(parseJson(response)); } catch (e) { fail(e instanceof Error ? e : new Error('invalid local response')); }
    });
  });
}

// Git is the source of truth. A timer instead of one OS watch per repository
// directory keeps generated files and ignored build output out of the event stream.
export function watchLocal(engine: LocalEngine, mode: 'focus' | 'plan', emit: (r: LocalReport) => void, error: (s: string) => void) {
  let key = '';
  let running: Promise<void> | undefined;
  function tick(): void {
    if (running) return;
    try {
      const state = engine.current();
      if (state.key === key) return;
      key = state.key;
      if (!state.files.length) return;
      running = engine.request(mode).then(emit, () => { error('local check failed'); }).finally(() => { running = undefined; });
    } catch { error('cannot read local changes'); }
  }
  const timer = setInterval(tick, 1000);
  tick();
  return async () => { clearInterval(timer); await running; };
}
