// Remembered answers in a few files. One small file per source file cost more than the answers: 20,000 of them on a large repo.
// A run adds one pack with all it learned: a checksum, then a line `<key> <json>` each. Packs never change, so runs beside each other
// lose nothing; a run that finds many makes them one. A line is parsed when it is asked for.
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseJson, sha256, writeFileWhole } from '../../contract/contract.api.ts';

const MAX = 16, KEY = 64;
const whole = (dir: string, body: string): string => `${sha256(basename(dir) + body)}\n${body}`;
function linesOf(dir: string, name: string): string[] {
  try {
    const text = readFileSync(join(dir, name), 'utf8'), body = text.slice(text.indexOf('\n') + 1);
    return text === whole(dir, body) ? body.split('\n') : [];
  } catch { return []; }
}
/** None yet on the first run of a key. */
function packsIn(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => n.endsWith('.pack.json')); } catch { return []; }
}
/** Written whole or not at all; a cache that cannot be written is only slower. */
export function keep(path: string, text: string): boolean {
  try { writeFileWhole(path, text, { mode: 0o600 }); return true; } catch { return false; }
}
/** `get` gives what was kept under a sha256, unchecked, or null. The caller says what a good answer looks like. */
export interface Packs { readonly get: (key: string) => unknown; readonly add: (learned: ReadonlyMap<string, unknown>) => void }
export function openPacks(dir: string): Packs {
  const all = new Map<string, string>();
  const names = packsIn(dir);
  for (const name of names) for (const line of linesOf(dir, name)) all.set(line.slice(0, KEY), line);
  return {
    get: (key) => { const line = all.get(key); return line === undefined ? null : parseJson(line.slice(KEY + 1)); },
    add: (learned) => {
      if (!learned.size) return;
      const lines = [...learned].map(([key, value]) => `${key} ${JSON.stringify(value)}`), merge = names.length >= MAX;
      if (merge) for (const [key, line] of all) if (!learned.has(key)) lines.push(line);
      const body = lines.join('\n'), name = `${sha256(body)}.pack.json`;
      if (keep(join(dir, name), whole(dir, body)) && merge) for (const old of names) if (old !== name) rmSync(join(dir, old), { force: true });
    },
  };
}
