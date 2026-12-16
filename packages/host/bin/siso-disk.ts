#!/usr/bin/env node
// siso-bedrock-disk: a thin adapter over the canonical Python `siso-disk` (the one Disk OS). It never plans, counts clones or
// deletes: doctor / capacity / plan delegate to it and `apply` is retired. status / blame / probe stay read-only.
//   status [--path DIR] [--min-free-gb N] [--json]        free-space preflight; floor defaults to the canonical Disk OS floor
//   blame <dir> [--limit N] [--max-entries N] [--json]    rank top-level children by allocated bytes (no symlinks, one device)
//   doctor|capacity|plan [args]                           run the canonical siso-disk (SISO_DISK_BIN overrides the binary)
//   probe [--bin PATH] [--min-free-gb N] [--json]         watchdog over `siso-disk doctor --json` (packages/host/disk-probe.ts)
// Exit: 0 ok, 1 below floor / unhealthy probe, 2 usage error, a retired command or a probe that cannot tell.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs as parse, type ParseArgsOptionDescriptor } from 'node:util';
import { canonicalDiskFloor, probeDisk } from '../disk-probe.ts';

const GIB = 1024 ** 3;

class UsageError extends Error {
  override readonly name = 'UsageError';
}

interface Parsed { readonly positional: readonly string[]; readonly flags: ReadonlyMap<string, string>; readonly json: boolean }

function parseArgs(argv: readonly string[]): Parsed {
  const s = { type: 'string' } satisfies ParseArgsOptionDescriptor;
  try {
    const { values, positionals } = parse({ args: [...argv], allowPositionals: true, options: {
      json: { type: 'boolean' }, path: s, 'min-free-gb': s, limit: s, 'max-entries': s, bin: s,
    } });
    const flags = new Map(Object.entries(values).flatMap(([k, v]) => (typeof v === 'string' ? [[`--${k}`, v]] : [])));
    return { positional: positionals, flags, json: values.json === true };
  } catch (e) { throw new UsageError(e instanceof Error ? e.message : String(e)); }
}

function numberFlag(p: Parsed, flag: string, fallback: number): number {
  const raw = p.flags.get(flag);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n) || n < 0) throw new UsageError(`${flag} must be a number >= 0`);
  return n;
}

const isSelf = (file: string): boolean => {
  const mine = new Set([process.argv[1] ?? '', import.meta.filename, join(import.meta.dirname, '../../../bin/siso-disk.ts')]
    .flatMap((f) => (existsSync(f) ? [realpathSync(f)] : [])));
  return mine.has(realpathSync(file));
};

/** The canonical siso-disk: SISO_DISK_BIN, else the first `siso-disk` on PATH that is not this adapter (it must never shadow it or call itself). */
function canonicalBin(env: NodeJS.ProcessEnv = process.env): string {
  const set = env['SISO_DISK_BIN'];
  if (set !== undefined && set !== '') return set;
  const found = (env['PATH'] ?? '').split(':').filter(Boolean).map((d) => join(d, 'siso-disk'))
    .find((f) => existsSync(f) && !isSelf(f));
  return found ?? 'siso-disk';
}
const gib = (bytes: number): number => Math.round((bytes / GIB) * 100) / 100;
const out = (text: string): void => console.log(text);

function status(p: Parsed): number {
  const path = resolve(p.flags.get('--path') ?? '.');
  const minFreeGb = numberFlag(p, '--min-free-gb', canonicalDiskFloor({ bin: canonicalBin() }).floorGiB);
  const fs = statfsSync(path);
  const totalBytes = fs.blocks * fs.bsize;
  const freeBytes = fs.bavail * fs.bsize;
  const usedBytes = (fs.blocks - fs.bfree) * fs.bsize;
  const percentUsed = totalBytes === 0 ? 0 : Math.round((usedBytes / totalBytes) * 1000) / 10;
  const ok = freeBytes / GIB >= minFreeGb;
  const report = { schema: 'siso.disk-status/1', path, totalBytes, usedBytes, freeBytes, freeGiB: gib(freeBytes), percentUsed, minFreeGb, ok,
    code: ok ? 'OK' : 'DISK_BELOW_FLOOR' };
  if (p.json) out(JSON.stringify(report, null, 2));
  else {
    out(`${path}: ${gib(freeBytes)} GiB free of ${gib(totalBytes)} GiB (${percentUsed}% used), floor ${minFreeGb} GiB`);
    out(ok ? 'OK' : `DISK_BELOW_FLOOR: ${gib(freeBytes)} GiB free < ${minFreeGb} GiB floor; refusing to proceed`);
  }
  return ok ? 0 : 1;
}

interface Consumer {
  readonly name: string; readonly kind: 'dir' | 'file' | 'symlink' | 'other'; readonly allocatedBytes: number; readonly entries: number
  readonly truncated: boolean
}

/** Allocated bytes under one entry: lstat only, never a symlink followed, never another device, each inode once. Clone-unaware (`siso-disk unique` is not). */
function measure(abs: string, dev: number, budget: { left: number }, seen: Set<string>): { bytes: number; entries: number; truncated: boolean } {
  let bytes = 0;
  let entries = 0;
  const stack = [abs];
  while (stack.length > 0) {
    const cur = stack.pop() ?? '';
    if (budget.left <= 0) return { bytes, entries, truncated: true };
    budget.left -= 1;
    const st = lstatSync(cur);
    if (st.dev !== dev) continue;
    entries += 1;
    const key = `${st.dev}:${st.ino}`;
    if (!seen.has(key)) {
      seen.add(key);
      bytes += st.blocks * 512;
    }
    if (st.isDirectory()) for (const child of readdirSync(cur)) stack.push(join(cur, child));
  }
  return { bytes, entries, truncated: false };
}

function blame(p: Parsed): number {
  const dirArg = p.positional[1];
  if (dirArg === undefined) throw new UsageError('blame needs <dir>');
  const dir = resolve(dirArg);
  const limit = numberFlag(p, '--limit', 20);
  const budget = { left: numberFlag(p, '--max-entries', 2_000_000) };
  const root = lstatSync(dir);
  if (!root.isDirectory()) throw new UsageError(`${dir} is not a directory (symlinks are not followed)`);
  const seen = new Set<string>();
  const ranked: Consumer[] = readdirSync(dir).map((name): Consumer => {
    const abs = join(dir, name);
    const st = lstatSync(abs);
    const kind = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
    const m = measure(abs, root.dev, budget, seen);
    return { name, kind, allocatedBytes: m.bytes, entries: m.entries, truncated: m.truncated };
  }).toSorted((a, b) => b.allocatedBytes - a.allocatedBytes || (a.name < b.name ? -1 : 1)).slice(0, limit);
  const truncated = ranked.some((c) => c.truncated);
  if (p.json) out(JSON.stringify({ schema: 'siso.disk-blame/1', dir, truncated, cloneAware: false, consumers: ranked }, null, 2));
  else {
    for (const c of ranked) out(`${String(gib(c.allocatedBytes)).padStart(9)} GiB  ${String(c.allocatedBytes).padStart(14)} B  ${c.kind.padEnd(7)} ${c.name}`);
    if (truncated) out('TRUNCATED: --max-entries reached; totals are lower bounds');
    out('NOTE: clone-unaware ranking; run `siso-disk unique` for physical bytes before any cleanup decision');
  }
  return 0;
}

/** Run the canonical Disk OS with the caller's arguments; Bedrock plans and deletes nothing itself. */
function delegate(argv: readonly string[]): number {
  const bin = canonicalBin();
  if (process.env['SISO_DISK_DELEGATED'] === '1') throw new UsageError('delegation loop: SISO_DISK_BIN resolves back to this adapter');
  const r = spawnSync(bin, [...argv], { stdio: 'inherit', env: { ...process.env, SISO_DISK_DELEGATED: '1' } });
  if (r.error !== undefined) {
    console.error(`siso-bedrock-disk: the canonical siso-disk is not runnable (${bin}): ${r.error.message}; install it (fail closed)`);
    return 2;
  }
  return r.status ?? 1;
}

function probe(p: Parsed): number {
  const bin = p.flags.get('--bin') ?? canonicalBin();
  const r = probeDisk({ floorGiB: numberFlag(p, '--min-free-gb', canonicalDiskFloor({ bin }).floorGiB), bin });
  out(p.json ? JSON.stringify({ schema: 'siso.disk-probe/1', ...r }, null, 2) : `${['HEALTHY', 'UNHEALTHY', 'PROBE_FAILED'][r.exit] ?? ''}: ${r.reason}`);
  return r.exit;
}

const USAGE = 'usage: siso-bedrock-disk status [--path DIR] [--min-free-gb N] [--json] | blame <dir> [--limit N] [--json]\n'
  + '       siso-bedrock-disk doctor|capacity|plan [args]  (the canonical siso-disk; apply is retired)\n'
  + '       siso-bedrock-disk probe [--bin PATH] [--min-free-gb N] [--json]';

export function main(argv: readonly string[]): number {
  try {
    // Delegated commands keep their own flags (--policy, --jobs, ...): never parse them here.
    if (argv[0] === 'doctor' || argv[0] === 'capacity' || argv[0] === 'plan') return delegate(argv);
    const p = parseArgs(argv);
    const cmd = p.positional[0];
    if (cmd === 'status') return status(p);
    if (cmd === 'blame') return blame(p);
    if (cmd === 'probe') return probe(p);
    if (cmd === 'apply') throw new UsageError('apply is retired: Bedrock deletes nothing; use the canonical siso-disk quarantine / purge');
    throw new UsageError(cmd === undefined ? 'missing command' : `unknown command: ${cmd}`);
  } catch (error: unknown) {
    if (error instanceof UsageError) {
      console.error(`siso-bedrock-disk: ${error.message}\n${USAGE}`);
      return 2;
    }
    console.error(`siso-bedrock-disk: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
