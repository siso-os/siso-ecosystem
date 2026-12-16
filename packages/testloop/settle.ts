// A finished file's verdict reaches the cache only as a green whose inputs held still. A red is dropped, so it re-runs
// until it is green; so is a green whose trace recorded nothing, or one whose inputs were edited while it ran (an edit
// landing mid-run: the green proves nothing about the new bytes). Generated directories a test may write are exempt.
import { statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { drop, store } from './cache.ts';
import type { FileResult } from './exec.ts';
import type { Input } from './parse.ts';
import type { Hashes } from './state.ts';

const OUTPUT_DIRS: ReadonlySet<string> = new Set(['.out', 'scratch', '.siso', 'coverage', '.git']);

/** Inputs that moved after the run was spawned: a ctime later than the spawn, or a path gone now whose directory
 *  changed (deleted mid-run: the run saw it, the stored state would say "missing"). A stat'ed or exec'd directory is
 *  exempt: its cached state is "a directory", not its entries. A ctime comes from the kernel's coarse clock, which
 *  trails Date.now() by at most one tick (1 ms at HZ=1000), so an edit within that tick after the spawn can read as
 *  older; no test has read anything by then (node takes far longer than a tick to boot), so the run saw the new bytes.
 *  No slack is added: slack would flag a file saved just before the run. Assumes sub-tick filesystem timestamps (ext4,
 *  btrfs, xfs, tmpfs, APFS), not 1-2 s ones (FAT, some NFS). */
export function editedDuringRun(root: string, inputs: readonly Input[], startedAt: number): string[] {
  const at = (rel: string): Stats | undefined => statSync(join(root, rel), { throwIfNoEntry: false });
  return inputs.filter((i) => {
    if (i.kind === 'T' || OUTPUT_DIRS.has(i.path.split('/')[0] ?? '')) return false;
    const st = at(i.path);
    if (!st) return (at(dirname(i.path))?.ctimeMs ?? 0) > startedAt;
    if (st.isDirectory() && (i.kind === 'S' || i.kind === 'X')) return false;
    return st.ctimeMs > startedAt;
  }).map((i) => i.path);
}

export interface Evidence { readonly salt: string; readonly mode: 'trace' | 'graph'; readonly inputs: readonly Input[]; readonly startedAt: number }
export interface Settled { readonly stored: boolean; readonly inputs: number; readonly note: string }

export function settle(cacheDir: string, root: string, res: FileResult, ev: Evidence, hashes: Hashes): Settled {
  if (!res.ok) {
    drop(cacheDir, res.file);
    return { stored: false, inputs: 0, note: 'red: never stored' };
  }
  const edited = editedDuringRun(root, ev.inputs, ev.startedAt);
  const note = ev.mode === 'trace' && !ev.inputs.length ? 'the trace recorded no inputs' : edited.length ? `edited during the run: ${edited.slice(0, 3).join(', ')}` : '';
  if (note) {
    drop(cacheDir, res.file);
    return { stored: false, inputs: ev.inputs.length, note };
  }
  store(cacheDir, root, { file: res.file, salt: ev.salt, mode: ev.mode, inputs: ev.inputs, ms: res.ms, tests: res.counts.pass }, hashes);
  return { stored: true, inputs: ev.inputs.length, note: '' };
}
