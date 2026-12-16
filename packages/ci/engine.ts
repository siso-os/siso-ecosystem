// One trusted checkout, one in-flight job, one pending revision. New edits
// supersede queued edits. Running checks must revalidate the snapshot on return.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { sha256 } from '../contract/contract.api.ts';
import type { CiAdapter, CiCommand, CiMode, CiPlanner, CiSelection } from './engine.api.ts';
import { repoRoot, snapshot, type Snapshot } from './workspace.ts';

export interface RunResult { code: number | null; timedOut: boolean; ms: number }
type Execute = (command: CiCommand, root: string, timeout: number) => Promise<RunResult>;
export interface LocalReport {
  schema: 'siso.ci-local/1'; mode: CiMode; key: string; head: string; base: string;
  status: 'planned' | 'passed' | 'failed' | 'stale' | 'superseded' | 'empty';
  runId: string; queueMs: number; prepareMs: number; workMs: number;
  executed: boolean; shared: boolean; graphHit: boolean; wallMs: number;
  changed: readonly string[]; selection?: CiSelection; graph?: ReturnType<CiPlanner['graph']>;
  run?: RunResult;
}
const elapsed = (t: number) => Math.round(performance.now() - t);

const WORKER_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'NODE_COMPILE_CACHE'];
const PRIVATE = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)$|^(?:SISO_CI_SIGNING|SISO_R2_|AWS_|GCP_|DYLD_|LD_|NODE_TEST_CONTEXT)/i;

export function workerEnv(base: NodeJS.ProcessEnv, extra: CiCommand['env']): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { TZ: 'UTC' };
  for (const key of WORKER_KEYS) if (base[key] !== undefined) env[key] = base[key];
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (!/^[A-Za-z_]\w*$/.test(key) || PRIVATE.test(key) || typeof value !== 'string' || value.includes('\0')) {
      throw new Error('unsafe worker environment');
    }
    if (key !== 'TZ' && key !== 'NODE_OPTIONS') env[key] = value;
  }
  const options = extra?.['NODE_OPTIONS'] ?? base['NODE_OPTIONS'] ?? '';
  const safe = options.split(/\s+/).filter(x => /^--(?:enable-source-maps|no-warnings|max-old-space-size=\d+)$/.test(x));
  if (safe.length) env['NODE_OPTIONS'] = safe.join(' ');
  return env;
}

export const runCommand: Execute = (command, root, timeout) => new Promise((resolve, reject) => {
  const start = performance.now();
  const env = workerEnv(process.env, command.env);
  const proc = spawn(process.execPath, [...command.args], { cwd: root, env, detached: true, stdio: ['ignore', 2, 2] });
  let timedOut = false;
  const stop = () => {
    if (proc.pid) {
      try { process.kill(-proc.pid, 'SIGKILL'); }
      catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) proc.kill('SIGKILL'); }
    }
  };
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
  proc.once('error', e => { clearTimeout(timer); reject(e); });
  proc.once('close', code => { clearTimeout(timer); resolve({ code, timedOut, ms: elapsed(start) }); });
});

interface Request {
  id: string; queued: number; admitted?: number; mode: CiMode; state: Snapshot; started: number; promise: Promise<LocalReport>;
  finish: (value: LocalReport) => void; fail: (err: unknown) => void;
}

function report(r: Request, status: LocalReport['status'], extra: Partial<LocalReport> = {}): LocalReport {
  const { key, head, base, files } = r.state;
  const queueMs = Math.round((r.admitted ?? performance.now()) - r.queued);
  const wallMs = elapsed(r.started);
  const prepareMs = Math.max(0, wallMs - queueMs - (extra.run?.ms ?? 0));
  return { runId: r.id, queueMs, prepareMs, workMs: extra.run?.ms ?? 0, schema: 'siso.ci-local/1',
    mode: r.mode, key, head, base, changed: files, graphHit: false,
    executed: false, shared: false, wallMs, status, ...extra };
}

export class LocalEngine {
  readonly root: string;
  private readonly base: string;
  private readonly adapter: CiAdapter;
  private readonly execute: Execute;
  private readonly timeout: number;
  private cached: { key: string; planner: CiPlanner } | undefined;
  private active: Request | undefined;
  private pending: Request | undefined;

  constructor(root: string, base: string, adapter: CiAdapter, execute: Execute = runCommand, timeout = 600_000) {
    this.root = repoRoot(root);
    this.base = base;
    this.adapter = adapter;
    this.execute = execute;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600_000) throw new RangeError('invalid local deadline');
    this.timeout = timeout;
  }

  current(): Snapshot { return snapshot(this.root, this.base); }

  async request(mode: CiMode): Promise<LocalReport> {
    const started = performance.now();
    const state = this.current();
    if (mode === 'pr' && state.dirty) throw new Error('PR checks require a clean, committed tree');
    const same = [this.active, this.pending].find(item => item?.mode === mode && item.state.key === state.key);
    if (same) {
      // Evidence refers to the owner's run. Charge child time only to the owner.
      const job = await same.promise;
      const wait = elapsed(started);
      return { ...job, shared: true, wallMs: wait, queueMs: wait, prepareMs: 0, workMs: 0 };
    }
    let resolve: (v: LocalReport) => void = () => { throw new Error('no resolver'); };
    let reject: (e: unknown) => void = () => { throw new Error('no rejector'); };
    const promise = new Promise<LocalReport>((done, fail) => { resolve = done; reject = fail; });
    const request = { id: randomUUID(), queued: performance.now(), state, started, mode, promise, finish: resolve, fail: reject };
    if (this.active) {
      if (this.pending) this.pending.finish(report(this.pending, 'superseded'));
      this.pending = request;
    } else this.begin(request);
    return promise;
  }

  private begin(item: Request): void {
    item.admitted = performance.now();
    this.active = item;
    void this.perform(item).finally(() => {
      this.active = undefined;
      const next = this.pending;
      this.pending = undefined;
      if (next) this.begin(next);
    }).then(item.finish, item.fail);
  }

  private async perform(r: Request): Promise<LocalReport> {
    const { mode, state } = r;
    if (this.current().key !== state.key) return report(r, 'stale');
    const graphHit = this.cached?.key === state.key;
    const planner = this.cached?.key === state.key ? this.cached.planner : this.adapter.createPlanner(this.root);
    const base = state.base, head = state.head;
    let selection: CiSelection | undefined;
    const graph = mode === 'graph' ? planner.graph() : undefined;
    if (!graph) {
      selection = state.unsafe.length
        ? { mode: 'full', tests: planner.graph().tests, shadow: [], reasons: ['deleted or non-regular input'] }
        : planner.plan(state.files, state.dirty ? sha256(state.key) : head, base);
    }
    if (this.current().key !== state.key) return report(r, 'stale');
    this.cached = { key: state.key, planner };
    if (mode === 'graph' || mode === 'plan' || !selection) {
      return report(r, 'planned', { graphHit, ...(graph ? { graph } : {}), ...(selection ? { selection } : {}) });
    }
    if (mode !== 'pr' && !selection.tests.length && (mode === 'focus' || !selection.shadow.length)) return report(r, 'empty', { graphHit, selection });
    const cmd = this.adapter.command({ root: this.root, mode, base, head, selection });
    const remaining = this.timeout - elapsed(r.started);
    if (remaining < 1) return report(r, 'failed', { graphHit, selection });
    const run = await this.execute(cmd, this.root, remaining);
    const status = this.current().key !== state.key ? 'stale' : run.code === 0 && !run.timedOut ? 'passed' : 'failed';
    return report(r, status, { graphHit, selection, executed: true, run });
  }
}
