// ftrace: a seccomp listener on path calls (packages/deploy/ftrace.c), compiled once per hash & smoke-tested per kernel.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sha256 } from './state.ts';
import type { Input, Kind } from './parse.ts';

export type Tracer = { readonly bin: string } | { readonly error: string };

/** The tracer source: an explicit path, else the repo's own packages/deploy/ftrace.c, else null. */
export function findFtraceSource(root: string, explicit: string | undefined): string | null {
  const cands = explicit ? [resolve(explicit)] : [join(root, 'packages', 'deploy', 'ftrace.c'), join(import.meta.dirname, '..', 'deploy', 'ftrace.c')];
  return cands.find((p) => existsSync(p)) ?? null;
}

const ptraceScope = (): string => {
  const f = '/proc/sys/kernel/yama/ptrace_scope';
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : 'none';
};

export function prepareTracer(src: string, buildDir: string, scratch: string): Tracer {
  if (process.platform !== 'linux') return { error: `ftrace needs Linux (this is ${process.platform})` };
  const dir = join(buildDir, sha256(readFileSync(src)).slice(0, 16));
  const bin = join(dir, 'ftrace');
  if (!existsSync(bin)) {
    mkdirSync(dir, { recursive: true });
    const cc = spawnSync('gcc', ['-O2', '-Wall', '-o', bin, src], { encoding: 'utf8' });
    if (cc.status !== 0) return { error: `gcc could not build ftrace: ${(cc.stderr || cc.error?.message || 'gcc missing').trim().slice(0, 200)}` };
  }
  const okFile = join(dir, `smoke-${release()}-${ptraceScope()}.ok`);
  if (existsSync(okFile)) return { bin };
  const out = join(scratch, 'smoke.trace');
  const r = spawnSync(bin, [out, process.execPath, '-e', '0'], { encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0 || !existsSync(out) || !readFileSync(out, 'utf8').includes(process.execPath)) {
    return { error: `ftrace smoke run failed (exit ${String(r.status)}): ${(r.stderr || '').trim().slice(0, 200)}` };
  }
  writeFileSync(okFile, 'ok\n');
  return { bin };
}

const KINDS: ReadonlySet<string> = new Set(['O', 'D', 'S', 'X']);

/** Copy a kept string into its own flat V8 buffer so short paths never pin multi-MB ftrace logs via SlicedString/ConsString. */
const detach = (s: string): string => (s.length === 0 ? '' : Buffer.from(s, 'utf8').toString('utf8'));

/** ftrace output -> the inputs under root, as sorted posix paths. Paths outside root, or that `skip` names, drop out. */
export function parseTrace(text: string, root: string, skip: (rel: string) => boolean): Input[] {
  const seen = new Map<string, Input>();
  for (const line of text.split('\n')) {
    const kind = line[0] ?? '';
    if (line[1] !== ' ' || !KINDS.has(kind)) continue;
    const rel = relative(root, resolve(line.slice(2)));
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) continue;
    const path = rel === '' ? '.' : rel.split(sep).join('/');
    if (skip(path)) continue;
    const key = `${kind} ${path}`;
    if (seen.has(key)) continue;
    const owned = detach(path);
    seen.set(key, { path: owned, kind: kind as Kind });
  }
  return [...seen.values()].toSorted((a, b) => (a.path === b.path ? (a.kind < b.kind ? -1 : 1) : a.path < b.path ? -1 : 1));
}

// One program, one listener: a file that execs ftrace itself voids its traced run and re-runs untraced. strace and gdb are fine.
const OWN_TRACER = /\/ftrace$/;

/** The tracer a traced run exec'd itself, or null. */
export function nestedTracer(text: string): string | null {
  for (const line of text.split('\n')) if (line.startsWith('X ') && OWN_TRACER.test(line)) return detach(line.slice(2));
  return null;
}

export function traceEffects(text: string, root: string) {
  const writes = new Set<string>(), machines = new Set<string>();
  let complete = true;
  for (const line of text.split('\n')) {
    if (line.startsWith('! ')) complete = false;
    if (line.startsWith('N ')) machines.add(detach(line.slice(2)));
    if (line.startsWith('W ')) {
      const rel = relative(root, resolve(line.slice(2)));
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) writes.add(detach(rel || '.'));
    }
  }
  return { writes: [...writes], machines: [...machines], complete };
}
