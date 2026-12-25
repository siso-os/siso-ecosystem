// WarpClock: multi-process discrete-event virtual clock (LD_PRELOAD shim in warpclock.c), compiled once per hash & smoke-tested.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sha256 } from './state.ts';

export type WarpClock = { readonly lib: string } | { readonly error: string };
export interface WarpStats { readonly warps: number; readonly totalWarpedMs: number }
export interface WarpEnvOptions { readonly debug?: boolean; readonly graceMs?: number }

/** The WarpClock C source: an explicit path, else the repo's packages/testloop/warpclock.c, else null. */
export function findWarpClockSource(root: string, explicit?: string): string | null {
  const cands = explicit
    ? [resolve(explicit)]
    : [join(root, 'packages', 'testloop', 'warpclock.c'), join(import.meta.dirname, 'warpclock.c')];
  return cands.find((p) => existsSync(p)) ?? null;
}

const DEBUG_LINE = /\[warpclock pid=\d+\] warps=(\d+) total_warped_ms=([0-9.]+)/g;

/** Extracts the highest cumulative warp count and warped milliseconds reported when `WARP_DEBUG=1`. */
export function parseWarpDebug(text: string): WarpStats {
  let warps = 0;
  let totalWarpedMs = 0;
  for (const m of text.matchAll(DEBUG_LINE)) {
    const w = Number(m[1]);
    const ms = Number(m[2]);
    if (w > warps) warps = w;
    if (ms > totalWarpedMs) totalWarpedMs = ms;
  }
  return { warps, totalWarpedMs };
}

/** Builds a child process env that preloads `warpclock.so` against a shared-memory file `shmPath`. */
export function warpClockEnv(
  base: NodeJS.ProcessEnv,
  lib: string,
  shmPath: string,
  opts: WarpEnvOptions = {},
): NodeJS.ProcessEnv {
  const prior = base['LD_PRELOAD']?.trim();
  const env: NodeJS.ProcessEnv = {
    ...base,
    LD_PRELOAD: prior ? `${lib}:${prior}` : lib,
    WARP_SHM: shmPath,
  };
  if (opts.debug === true) env['WARP_DEBUG'] = '1';
  if (opts.graceMs !== undefined) env['WARP_GRACE_MS'] = String(opts.graceMs);
  return env;
}

/** Compiles warpclock.c once per content hash into `buildDir` and smoke-tests virtual-time advancement on Linux. */
export function prepareWarpClock(
  src: string,
  buildDir: string,
  platform: NodeJS.Platform = process.platform,
): WarpClock {
  if (platform !== 'linux') return { error: `warpclock needs Linux (this is ${platform})` };
  const dir = join(buildDir, sha256(readFileSync(src)).slice(0, 16));
  const lib = join(dir, 'warpclock.so');
  if (!existsSync(lib)) {
    mkdirSync(dir, { recursive: true });
    const tmp = `${lib}.${String(process.pid)}.tmp`;
    const cc = spawnSync('gcc', ['-O2', '-shared', '-fPIC', '-Wall', '-o', tmp, src, '-ldl', '-lpthread'], { encoding: 'utf8' });
    if (cc.status !== 0) {
      rmSync(tmp, { force: true });
      return { error: `gcc could not build warpclock: ${(cc.stderr || cc.error?.message || 'gcc missing').trim().slice(0, 200)}` };
    }
    renameSync(tmp, lib);
  }
  const okFile = join(dir, 'smoke.ok');
  if (existsSync(okFile)) return { lib };
  const smokeDir = mkdtempSync(join(dir, 'smoke-'));
  try {
    const shm = join(smokeDir, 'warp.shm');
    const r = spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], {
      encoding: 'utf8',
      timeout: 30_000,
      env: warpClockEnv(process.env, lib, shm, { debug: true }),
    });
    const stats = parseWarpDebug(r.stderr || '');
    if (r.status !== 0 || stats.warps < 1) {
      return {
        error: `warpclock smoke run failed (exit ${String(r.status)}, warps ${String(stats.warps)}): ${(r.stderr || '').trim().slice(0, 200)}`,
      };
    }
    writeFileSync(okFile, 'ok\n');
    return { lib };
  } finally {
    rmSync(smokeDir, { recursive: true, force: true });
  }
}
