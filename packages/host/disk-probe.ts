// disk-probe: one disk-health probe for every host watchdog. It runs the installed `siso-disk doctor --json` (a runner
// is injected in tests), reads { score, status, freeGiB, findings } from the CLI envelope { data } or a flat report, and
// answers with an exit: 0 OK/HEALTHY at or above the floor; 1 DEGRADED/CRIT or below the floor; 2 the probe cannot tell
// (binary missing, unreadable output, unknown status, no free-space figure). Fail closed: never a silent pass.
import { spawnSync } from 'node:child_process';
import { isRecord, parseJson } from '../contract/contract.api.ts';

export interface DiskRun { readonly status: number | null; readonly stdout: string; readonly missing: boolean }
export type DiskRunner = (bin: string, args: readonly string[]) => DiskRun;
export interface DiskProbe {
  readonly exit: 0 | 1 | 2; readonly status: string; readonly score: number | null; readonly freeGiB: number | null;
  readonly floorGiB: number; readonly findings: readonly unknown[]; readonly reason: string;
}

const systemRunner: DiskRunner = (bin, args) => {
  const r = spawnSync(bin, [...args], { encoding: 'utf8', timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '', missing: r.error !== undefined && 'code' in r.error && r.error.code === 'ENOENT' };
};
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function probeDisk(opts: { readonly floorGiB: number; readonly bin?: string; readonly run?: DiskRunner }): DiskProbe {
  const bin = opts.bin ?? 'siso-disk', floorGiB = opts.floorGiB;
  const r = (opts.run ?? systemRunner)(bin, ['doctor', '--json']);
  const unknown = { status: 'UNKNOWN', score: null, freeGiB: null, floorGiB, findings: [] };
  if (r.missing) return { ...unknown, exit: 2, status: 'MISSING', reason: `${bin} is not installed; install siso-disk (fail closed)` };
  let top: unknown;
  try { top = parseJson(r.stdout); } catch (e) {
    return { ...unknown, exit: 2, reason: `${bin} doctor --json printed no JSON (exit ${String(r.status)}): ${e instanceof Error ? e.message : String(e)}` };
  }
  const d = isRecord(top) && isRecord(top['data']) ? top['data'] : top;
  if (!isRecord(d) || typeof d['status'] !== 'string') return { ...unknown, exit: 2, reason: `${bin} doctor --json gave no status (exit ${String(r.status)})` };
  const freeBytes = isRecord(d['health']) ? num(d['health']['df_free_bytes']) : null;
  const freeGiB = num(d['freeGiB']) ?? (freeBytes === null ? null : Math.round((freeBytes / 1024 ** 3) * 100) / 100);
  const status = d['status'].toUpperCase();
  const seen = { status, score: num(d['score']), freeGiB, floorGiB, findings: Array.isArray(d['findings']) ? d['findings'] : [] };
  if (status === 'DEGRADED' || status.startsWith('CRIT')) return { ...seen, exit: 1, reason: `status ${status}` };
  if (freeGiB === null) return { ...seen, exit: 2, reason: 'no free-space figure (freeGiB or health.df_free_bytes): the floor is unproven' };
  if (freeGiB < floorGiB) return { ...seen, exit: 1, reason: `${freeGiB} GiB free < ${floorGiB} GiB floor` };
  if (status === 'OK' || status === 'HEALTHY') return { ...seen, exit: 0, reason: `status ${status}, ${freeGiB} GiB free >= ${floorGiB} GiB floor` };
  return { ...seen, exit: 2, reason: `unknown status ${status}` };
}

/** The floor only when the canonical Disk OS is absent or unreadable; a present `siso-disk` always owns the number. */
export const FALLBACK_FLOOR_GIB = 15;
export interface DiskFloor { readonly floorGiB: number; readonly source: 'siso-disk' | 'fallback' }

/** The canonical Disk OS floor (`siso-disk capacity --json` data.floor_bytes); the fallback applies only when it cannot answer. */
export function canonicalDiskFloor(opts: { readonly bin?: string; readonly run?: DiskRunner } = {}): DiskFloor {
  const r = (opts.run ?? systemRunner)(opts.bin ?? 'siso-disk', ['capacity', '--json']);
  const top = ((): unknown => { try { return r.missing ? null : parseJson(r.stdout); } catch { return null; } })();
  const d = isRecord(top) && isRecord(top['data']) ? top['data'] : null;
  const bytes = d === null ? null : num(d['floor_bytes']);
  if (bytes !== null && bytes > 0) return { floorGiB: Math.round((bytes / 1024 ** 3) * 100) / 100, source: 'siso-disk' };
  return { floorGiB: FALLBACK_FLOOR_GIB, source: 'fallback' };
}
