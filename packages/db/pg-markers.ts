// On macOS each PostgreSQL 16 server leaves a 56-byte System V segment behind when it is killed, and a Mac has 32 of them. Once
// they are gone no server starts. Every throwaway cluster writes down its segment here, and the next one to start clears those
// whose server is dead and whose data folder is deleted. Nothing else on the machine is looked at.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../contract/contract.api.ts';

export const PG_MARKERS_C = join(import.meta.dirname, 'pg-markers.c');

/** This user's records. A folder that another user owns or can write to is refused. */
function records(base: string): string {
  const uid = process.getuid?.() ?? -1;
  const dir = join(base, `.siso-pg-markers-${uid}`);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0) throw new Error(`${dir} is not a private folder`);
  return dir;
}

/** The name pg-markers.c reads: segment, server, volume and data folder. Null when the pid file does not say yet. */
export function markerName(pidFile: string, folder: { readonly dev: bigint; readonly ino: bigint }): string | null {
  const lines = pidFile.split('\n');
  const pid = lines[0] ?? '', id = lines[6]?.trim().split(/\s+/)[1] ?? '';
  return /^\d+$/.test(pid) && /^\d+$/.test(id) ? `${id}-${pid}-${folder.dev}-${folder.ino}` : null;
}

/** Builds the reaper once per version of its source, in `dir`. Two processes may both build it: the last rename wins. */
export function buildReaper(dir: string): string {
  const tool = join(dir, `reap-${sha256(readFileSync(PG_MARKERS_C)).slice(0, 12)}`);
  if (existsSync(tool)) return tool;
  const fresh = `${tool}.${process.pid}`;
  try {
    const cc = spawnSync('gcc', ['-O2', '-o', fresh, PG_MARKERS_C], { encoding: 'utf8', timeout: 60_000 });
    if (cc.status !== 0) throw new Error(`gcc pg-markers.c: ${cc.stderr || (cc.error?.message ?? `exit ${cc.status}`)}`);
    renameSync(fresh, tool);
  } finally { rmSync(fresh, { force: true }); }
  return tool;
}

const warn = (error: unknown): void => { process.emitWarning(`PostgreSQL markers: ${error instanceof Error ? error.message : String(error)}`); };

/** Clears the segments of dead throwaway servers. True when the reaper ran; a Mac without a compiler keeps them, with a warning. */
export function reapPgMarkers(base = tmpdir()): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    const dir = records(base);
    return spawnSync(buildReaper(dir), [], { cwd: dir, timeout: 1_000 }).status === 0;
  } catch (error) { warn(error); return false; }
}

/** Writes down the segment of the server that now runs in `dataDir`. */
export function rememberPgMarker(dataDir: string, base = tmpdir()): void {
  if (process.platform !== 'darwin') return;
  try {
    const name = markerName(readFileSync(join(dataDir, 'postmaster.pid'), 'utf8'), lstatSync(dataDir, { bigint: true }));
    if (name !== null) writeFileSync(join(records(base), name), '', { mode: 0o600 });
  } catch (error) { warn(error); }
}
