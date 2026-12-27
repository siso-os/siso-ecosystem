// Remembered answers in a few files. One small file per source file cost more than the answers: 20,000 of them on a large repo.
// A run adds one pack with all it learned: a checksum, then a line `<key> <json>` each. Packs never change, so runs beside each other
// lose nothing; a run that finds many makes them one, and when that is too big, what no run asked for lately goes. A line is parsed
// when it is asked for.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseJson, sha256, writeFileWhole } from '../../contract/contract.api.ts';

const MAX = 16, KEY = 64, ROOM = 32 * 1024 * 1024;
interface PackSlot { readonly body: string; readonly start: number; readonly end: number }
const packHash = (tag: string, body: string): string => createHash('sha256').update(tag).update(body).digest('hex');
function indexPack(all: Map<string, PackSlot>, tag: string, dir: string, name: string): void {
  try {
    const text = readFileSync(join(dir, name), 'utf8');
    if (text.length <= KEY || text.charCodeAt(KEY) !== 10) return;
    const body = text.slice(KEY + 1);
    if (text.slice(0, KEY) !== packHash(tag, body)) return;
    for (let start = 0; start <= body.length; ) {
      const nl = body.indexOf('\n', start);
      const end = nl < 0 ? body.length : nl;
      all.set(body.slice(start, Math.min(start + KEY, end)), { body, start, end });
      if (nl < 0) break;
      start = nl + 1;
    }
  } catch { return; }
}
/** The oldest first; none yet on the first run of a key. */
function packsIn(dir: string): string[] {
  const age = (n: string): number => statSync(join(dir, n), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  try {
    return readdirSync(dir).filter((n) => n.endsWith('.pack.json')).map((n) => [age(n), n] as const).toSorted((a, b) => a[0] - b[0]).map(([, n]) => n);
  } catch { return []; }
}
/** Written whole or not at all; a cache that cannot be written is only slower. */
export function keep(path: string, text: string): boolean {
  try { writeFileWhole(path, text, { mode: 0o600 }); return true; } catch { return false; }
}
/** `get` gives what was kept under a sha256, unchecked, or null. The caller says what a good answer looks like. */
export interface Packs { readonly get: (key: string) => unknown; readonly add: (learned: ReadonlyMap<string, unknown>) => void }
export function openPacks(dir: string, room: number = ROOM): Packs {
  const all = new Map<string, PackSlot>(), asked = new Set<string>(), tag = basename(dir);
  const names = packsIn(dir);
  for (const name of names) indexPack(all, tag, dir, name);
  return {
    get: (key) => {
      const slot = all.get(key);
      if (slot === undefined) return null;
      asked.add(key);
      return parseJson(slot.body.slice(slot.start + KEY + 1, slot.end));
    },
    add: (learned) => {
      if (!learned.size) return;
      const lines = [...learned].map(([key, value]) => `${key} ${JSON.stringify(value)}`), merge = names.length >= MAX;
      if (merge) {
        // what this run asked for first, then the newest, as far as there is room
        const entries = [...all];
        let left = room, full = false;
        for (let pass = 0; pass < 2 && !full; pass++) {
          const wantAsked = pass === 0;
          for (let i = entries.length - 1; i >= 0; i--) {
            const entry = entries[i];
            if (!entry) continue;
            const [key, slot] = entry;
            if (learned.has(key) || asked.has(key) !== wantAsked) continue;
            left -= slot.end - slot.start;
            if (left < 0) { full = true; break; }
            lines.push(slot.body.slice(slot.start, slot.end));
          }
        }
      }
      const body = lines.join('\n'), name = `${sha256(body)}.pack.json`;
      if (keep(join(dir, name), `${packHash(tag, body)}\n${body}`) && merge) for (const old of names) if (old !== name) rmSync(join(dir, old), { force: true });
    },
  };
}
