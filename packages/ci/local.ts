import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { field, readJsonFile } from '../contract/contract.api.ts';
import { repoRoot } from './workspace.ts';
import { LocalEngine } from './engine.ts';
import type { CiAdapter, CiMode } from './engine.api.ts';
import { connectLocal, listenLocal, success, watchLocal } from './local-server.ts';
import { planLanes } from './lanes.ts';

const usage = 'usage: siso ci local [--repo DIR] [--base REF] [--trust-adapter FILE] [--mode plan|graph|focus|audit|pr] '
  + '[--serve [--watch] | --connect SOCKET | --lanes CHANGES.json] [--timeout-ms N]\n';
const modes: readonly CiMode[] = ['plan', 'graph', 'focus', 'audit', 'pr'];

function paths(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new Error('expected path list');
  return raw.map((path: unknown) => {
    if (typeof path !== 'string' || !path) throw new Error('expected nonempty path');
    return path;
  });
}
function changes(file: string) {
  const rows = readJsonFile(file);
  if (!Array.isArray(rows) || !rows.length) throw new Error('expected a nonempty list of changes');
  return rows.map((row: unknown) => {
    const id = field(row, 'id'), registries = field(row, 'registries');
    if (typeof id !== 'string' || !id) throw new Error('expected a change id');
    const files = paths(field(row, 'files'));
    return registries === undefined ? { id, files } : { id, files, registries: paths(registries) };
  });
}

async function adapter(dir: string, file?: string): Promise<CiAdapter> {
  if (!file) return import('./native.ts');
  const trustedPath = realpathSync(resolve(file));
  const rel = relative(repoRoot(dir), trustedPath);
  if (!isAbsolute(file) || (!isAbsolute(rel) && !rel.startsWith('..' + sep))) {
    throw new Error('--trust-adapter requires an absolute path outside the worktree');
  }
  const mod: unknown = await import(pathToFileURL(trustedPath).href);
  if (typeof field(mod, 'createPlanner') !== 'function' || typeof field(mod, 'command') !== 'function') throw new Error('invalid local adapter');
  return mod as CiAdapter;
}
type Output = (s: string) => void;

export async function localMain(argv: readonly string[], repo: string, out: Output, err: Output): Promise<number> {
  const str = { type: 'string' } as const, flag = { type: 'boolean' } as const;
  const emit = (v: unknown) => out(JSON.stringify(v) + '\n');
  try {
    const { values: v } = parseArgs({ args: [...argv], options: {
      repo: str, mode: str, base: str, 'trust-adapter': str, lanes: str, 'timeout-ms': str, serve: flag, watch: flag, connect: str, help: flag,
    } });
    if (v.help) { out(usage); return 0; }
    if (v.connect) {
      if (Object.keys(v).length !== 1) throw new Error('--connect takes only a socket');
      const result = await connectLocal(v.connect);
      emit(result);
      return success(result) ? 0 : 1;
    }
    const mode = modes.find(m => m === (v.mode ?? 'plan'));
    if (!mode || (v.lanes && (v.serve || v.watch || v.mode))) throw new Error(usage);
    if (v.watch && mode !== 'focus' && mode !== 'plan') throw new Error('watch is for plans or focused feedback only');
    const dir = resolve(v.repo ?? repo);
    const base = v.base ?? (mode === 'pr' ? 'origin/main' : 'HEAD');
    const engine = new LocalEngine(dir, base, await adapter(dir, v['trust-adapter']), undefined, Number(v['timeout-ms'] ?? 600_000));
    if (v.lanes) {
      const r = await engine.request('graph');
      if (!r.graph || r.status !== 'planned') throw new Error('no fresh graph');
      emit({ key: r.key, executed: false, ...planLanes(r.graph, changes(v.lanes)) });
      return 0;
    }
    if (!v.serve && !v.watch) {
      const r = await engine.request(mode);
      emit(r);
      return success(r) ? 0 : 1;
    }
    const server = v.serve ? await listenLocal(engine, mode) : undefined;
    if (server) emit({ socket: server.path, mode });
    const stop = v.watch ? watchLocal(engine, mode === 'focus' ? mode : 'plan', emit, s => err(s + '\n')) : undefined;
    await new Promise<void>(done => {
      const finish = () => { process.off('SIGINT', finish); process.off('SIGTERM', finish); done(); };
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
    });
    await Promise.all([stop?.(), server?.close()]);
    return 0;
  } catch (e) { err('ci local: ' + (e instanceof Error ? e.message.split('\n')[0] : 'invalid request') + '\n'); return 2; }
}
