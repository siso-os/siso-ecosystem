// LOCK.sha256 verification. Format (sha256sum): `<64 hex>  <path relative to the lock's folder>` per line, `#` comments.
// Every entry must exist and hash to its recorded value; an empty lock is broken; a `specs/` folder must hold a lock.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Hit, LockStatus, SourceFile } from './types.ts';

const ENTRY = /^([0-9a-f]{64})\s+\*?(.+)$/;

export function sha256File(abs: string): string {
  return createHash('sha256').update(readFileSync(abs)).digest('hex');
}

interface LockEntry { readonly hash: string; readonly path: string; readonly line: number }

export function parseLock(text: string): LockEntry[] {
  const out: LockEntry[] = [];
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = ENTRY.exec(line);
    out.push({ hash: m?.[1] ?? '', path: (m?.[2] ?? line).trim(), line: i + 1 });
  }
  return out;
}

/** Verifies one lock; returns the entry count, the verified count and a hit per broken line. */
function verifyLock(root: string, lock: SourceFile): { readonly entries: number; readonly ok: number; readonly bad: Hit[] } {
  const dir = posix.dirname(lock.rel) === '.' ? '' : posix.dirname(lock.rel);
  const entries = parseLock(lock.text);
  const bad: Hit[] = [];
  let ok = 0;
  for (const e of entries) {
    const rel = posix.normalize(posix.join(dir, e.path));
    const abs = join(root, rel);
    const good = e.hash !== '' && !rel.startsWith('..') && existsSync(abs) && sha256File(abs) === e.hash;
    if (good) ok += 1;
    else bad.push({ file: lock.rel, line: e.line });
  }
  if (entries.length === 0) bad.push({ file: lock.rel, line: 1 });
  return { entries: entries.length, ok, bad };
}

export function lockStatus(root: string, files: readonly SourceFile[]): LockStatus {
  const locks = files.filter((f) => f.base === 'LOCK.sha256' && f.kind !== 'fixture');
  let entries = 0;
  let ok = 0;
  const bad: Hit[] = [];
  for (const l of locks) {
    const r = verifyLock(root, l);
    entries += r.entries;
    ok += r.ok;
    bad.push(...r.bad);
  }
  const lockDirs = locks.map((l) => posix.dirname(l.rel));
  const specDirs = new Set<string>();
  for (const f of files) {
    const m = /^(.*?(?:^|\/)specs)\//.exec(f.rel);
    if (m !== null && m[1] !== undefined && f.kind !== 'fixture') specDirs.add(m[1]);
  }
  const specsWithoutLock = [...specDirs].filter((d) => !lockDirs.some((l) => l === d || l.startsWith(`${d}/`))).toSorted();
  return { locks: locks.map((l) => l.rel), entries, ok, bad, specsWithoutLock };
}
