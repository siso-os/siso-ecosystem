// SPDX-License-Identifier: MIT
// Byte-budgeted LRU eviction for warm CI directories (one per pull request, runner slot or branch), so they cannot fill the disk.
//   siso ci warm-evict --root <dir> --max-bytes 8g [--entries 'pr/*'] [--max-idle-hours 72] [--grace-minutes 10] [--keep pr/12]... [--apply] [--json]
//
// Without --apply it only says what it would remove. An entry stays when any of these holds:
//   kept     its name was given with --keep
//   recent   something in it was written within the grace time, or `touchWarmEntry` marked it as used
//   locked   it holds a `*.lock`, `*.pid` or `lock` file whose owner is alive, is on another host, or cannot be told
// An entry is renamed before it is removed, and its locks are read again after the rename: a job that took it in between gets it back.
// Symbolic links are never followed. Bytes that are hard-linked from elsewhere count as freed only with their last link.
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { field, parseJson } from '../contract/contract.api.ts';
import { globMatch } from './static-cache-observed.ts';

const USED = '.last-used', LEAVING = '.evict-';
const LOCK = /(?:^lock|\.lock|\.pid)$/;

export interface WarmEvictOptions {
  /** The folder that holds the entries. */
  readonly root: string;
  /** The entries may use this much together; the least recently used go first. */
  readonly maxBytes: number;
  /** Which folders are entries, relative to root: one `*` for each level. Default `pr/*`. */
  readonly entries?: string;
  /** Older than this goes even within the budget. */
  readonly maxIdleMs?: number;
  /** What was used this recently stays, and a lock without a live owner counts until it is this old. Default ten minutes. */
  readonly graceMs?: number;
  readonly keep?: readonly string[];
  /** Remove. Without it nothing is touched. */
  readonly apply?: boolean;
  readonly now: number;
  /** Is this process of this host alive? For tests. */
  readonly alive?: (pid: number) => boolean;
  /** Called between the rename and the second look at the locks. For tests. */
  readonly renamed?: (path: string) => void;
}
export type WarmFate = 'evicted' | 'would-evict' | 'fits' | 'kept' | 'recent' | 'locked' | 'failed';
export interface WarmEntry { readonly name: string; readonly bytes: number; readonly usedAt: number; readonly fate: WarmFate; readonly why: string }
export interface WarmEvictReport {
  readonly entries: readonly WarmEntry[];
  readonly bytesBefore: number;
  /** With a dry run: what would be left. */
  readonly bytesAfter: number;
  /** False when what has to stay is by itself over the budget. */
  readonly withinBudget: boolean;
}

interface Seen { readonly links: number; readonly bytes: number; here: number }
interface Walked { readonly files: ReadonlyMap<string, Seen>; readonly usedAt: number; readonly locks: readonly string[] }

const errorCode = (error: unknown): unknown => field(error, 'code');

/** Everything below `path`: its bytes by inode, its newest date and its lock files. What goes away meanwhile is not there. */
function walk(path: string): Walked {
  const files = new Map<string, Seen>(), locks: string[] = [], folders = [path];
  let usedAt = 0;
  for (let at = folders.pop(); at !== undefined; at = folders.pop()) {
    let names: string[];
    try {
      usedAt = Math.max(usedAt, lstatSync(at).mtimeMs);
      names = readdirSync(at);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      const file = join(at, name), stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat === undefined) continue;
      if (LOCK.test(name)) locks.push(file);
      if (stat.isDirectory()) { folders.push(file); continue; }
      usedAt = Math.max(usedAt, stat.mtimeMs);
      const id = `${String(stat.dev)}:${String(stat.ino)}`, seen = files.get(id);
      if (seen === undefined) files.set(id, { links: stat.nlink, bytes: stat.blocks * 512, here: 1 });
      else seen.here++;
    }
  }
  return { files, usedAt, locks };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH'; // it is there, and somebody else's
  }
}

/** The process and host that a lock names: `123`, `{"pid":123}` or `{"pid":123,"host":"a"}`. */
function ownerOf(text: string): { readonly pid: number; readonly host: string | null } | null {
  let said: unknown;
  try { said = parseJson(text); } catch { return null; }
  const pid = typeof said === 'number' ? said : field(said, 'pid'), host = field(said, 'host');
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? { pid, host: typeof host === 'string' ? host : null } : null;
}

/** Why this lock still holds, or null when its owner is certainly gone. In doubt it holds. */
function holds(lock: string, now: number, graceMs: number, alive: (pid: number) => boolean): string | null {
  const stat = lstatSync(lock, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  let owner: ReturnType<typeof ownerOf> = null;
  try { if (stat.isFile()) owner = ownerOf(readFileSync(lock, 'utf8').trim()); } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
  }
  if (owner === null) return `${lock} names no process`;
  if (owner.host !== null && owner.host !== hostname()) return `${lock} is of host ${owner.host}`;
  if (alive(owner.pid)) return `process ${String(owner.pid)} is alive`;
  // A process of another container has a number that means nothing here: its lock is given the same time as anything recent.
  return now - stat.mtimeMs < graceMs ? `${lock} is new` : null;
}

/** The folders that `pattern` names, one level for each part. Links are no entries. */
function listEntries(root: string, pattern: string): string[] {
  const parts = pattern.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('**'))) {
    throw new Error(`warm-evict: not a pattern for entries: ${pattern}`);
  }
  let found = [''];
  for (const part of parts) {
    found = found.flatMap((base) => {
      let names;
      try { names = readdirSync(join(root, base), { withFileTypes: true }); } catch (error) {
        if (errorCode(error) === 'ENOENT') return [];
        throw error;
      }
      return names.filter((one) => one.isDirectory() && !one.name.startsWith(LEAVING) && globMatch(part, one.name))
        .map((one) => (base === '' ? one.name : `${base}/${one.name}`));
    });
  }
  return found;
}

/** Mark an entry as used now. A job that only reads its warm directory calls this, since reading leaves no date that can be trusted. */
export const touchWarmEntry = (path: string): void => { writeFileSync(join(path, USED), ''); };

/** Look at every entry, and remove the least recently used until the rest fits. */
export function evictWarm(options: WarmEvictOptions): WarmEvictReport {
  const { maxBytes, now, entries: pattern = 'pr/*', maxIdleMs = Infinity, graceMs = 600_000 } = options;
  const { keep = [], apply = false, alive = isAlive, renamed } = options;
  if (!(maxBytes >= 0) || !(maxIdleMs >= 0) || !(graceMs >= 0)) throw new Error('warm-evict: a budget or a time is not a number');
  const root = realpathSync(resolve(options.root));
  if (root === sep) throw new Error('warm-evict: refusing to work on the root of the file system');
  const all = listEntries(root, pattern).map((name) => ({ name, path: join(root, name), ...walk(join(root, name)) }))
    .toSorted((a, b) => a.usedAt - b.usedAt);
  /** Links that are left to each file, by inode. */
  const left = new Map<string, number>(), bytesOf = new Map<string, number>();
  for (const { files } of all) for (const [id, { links, bytes }] of files) { left.set(id, links); bytesOf.set(id, bytes); }
  const bytesBefore = [...bytesOf.values()].reduce((a, b) => a + b, 0);
  let bytesAfter = bytesBefore;
  const free = (files: Walked['files']): void => {
    for (const [id, { bytes, here }] of files) {
      const rest = (left.get(id) ?? 0) - here;
      left.set(id, rest);
      if (rest <= 0) bytesAfter -= bytes;
    }
  };
  const lockedBy = (locks: readonly string[]): string | null => {
    for (const lock of locks) {
      const why = holds(lock, now, graceMs, alive);
      if (why !== null) return why;
    }
    return null;
  };
  const report = all.map(({ name, path, files, usedAt, locks }): WarmEntry => {
    const idle = now - usedAt, bytes = [...files.values()].reduce((a, b) => a + b.bytes, 0);
    const end = (fate: WarmFate, why: string): WarmEntry => ({ name, bytes, usedAt, fate, why });
    const old = idle > maxIdleMs;
    if (!old && bytesAfter <= maxBytes) return end('fits', '');
    if (keep.includes(name)) return end('kept', 'asked to keep it');
    const held = lockedBy(locks);
    if (held !== null) return end('locked', held);
    if (idle < graceMs) return end('recent', `used ${String(Math.max(0, Math.round(idle / 1000)))} s ago`);
    const why = old ? `not used for ${String(Math.round(idle / 3_600_000))} h` : 'least recently used, over the budget';
    if (!apply) { free(files); return end('would-evict', why); }
    const cut = path.lastIndexOf(sep), leaving = join(path.slice(0, cut), `${LEAVING}${String(process.pid)}-${path.slice(cut + 1)}`);
    try {
      renameSync(path, leaving);
      renamed?.(leaving);
      const again = walk(leaving), used = again.usedAt > usedAt && now - again.usedAt < graceMs;
      const taken = lockedBy(again.locks) ?? (used ? 'it was used just now' : null);
      if (taken !== null) {
        renameSync(leaving, path);
        return end('locked', taken);
      }
      rmSync(leaving, { recursive: true, force: true });
    } catch (error) {
      return end('failed', error instanceof Error ? error.message : String(error));
    }
    free(files);
    return end('evicted', why);
  });
  return { entries: report, bytesBefore, bytesAfter, withinBudget: bytesAfter <= maxBytes };
}

const UNITS = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 } as const;
/** `8g`, `512m` or a plain number of bytes. */
export function parseBytes(text: string): number {
  const [, amount = '', unit = ''] = /^(\d+(?:\.\d+)?)([kmgt]?)$/i.exec(text) ?? [];
  const by = Object.entries(UNITS).find(([name]) => name === unit.toLowerCase())?.[1];
  if (amount === '' || by === undefined) throw new Error(`warm-evict: not a size: ${text}`);
  return Math.floor(Number(amount) * by);
}

const USAGE =
  `usage: siso ci warm-evict --root DIR --max-bytes 8g [--entries 'pr/*'] [--max-idle-hours N] [--grace-minutes 10] [--keep NAME]... [--apply] [--json]\n`;
const MB = 1024 ** 2;

/** Exit 0 when the rest fits, 1 when something could not be removed or what must stay is over the budget, 2 for wrong arguments. */
export function warmEvictMain(argv: readonly string[], repo: string, out: (s: string) => void, err: (s: string) => void): number {
  let options: WarmEvictOptions, json: boolean;
  try {
    const text = { type: 'string' } as const, { values } = parseArgs({ args: [...argv], options: {
      root: text, 'max-bytes': text, entries: { ...text, default: 'pr/*' }, 'max-idle-hours': text, 'grace-minutes': { ...text, default: '10' },
      keep: { ...text, multiple: true, default: [] }, apply: { type: 'boolean', default: false }, json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    } });
    if (values.help) { out(USAGE); return 0; }
    if (!values.root || !values['max-bytes']) { err(USAGE); return 2; }
    const idle = values['max-idle-hours'];
    json = values.json;
    options = {
      root: resolve(repo, values.root), maxBytes: parseBytes(values['max-bytes']), entries: values.entries, keep: values.keep,
      apply: values.apply, now: Date.now(),
      graceMs: Number(values['grace-minutes']) * 60_000, ...(idle === undefined ? {} : { maxIdleMs: Number(idle) * 3_600_000 }),
    };
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  try {
    const report = evictWarm(options);
    if (json) out(`${JSON.stringify(report)}\n`);
    else {
      const mb = (bytes: number): string => (bytes / MB).toFixed(1), [then, after] = options.apply ? ['before', 'after'] : ['now', 'with --apply'];
      for (const { name, bytes, fate, why } of report.entries) {
        out(`${fate.padEnd(11)} ${mb(bytes).padStart(9)} MB  ${name}${why === '' ? '' : `  (${why})`}\n`);
      }
      out(`${mb(report.bytesBefore)} MB ${then}, ${mb(report.bytesAfter)} MB ${after}\n`);
      if (!report.withinBudget) err('warm-evict: what has to stay is over the budget by itself\n');
    }
    return report.withinBudget && !report.entries.some(({ fate }) => fate === 'failed') ? 0 : 1;
  } catch (error) {
    err(`warm-evict: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
