// Index -> 1-based line number, with each file's newline offsets computed once and binary-searched after.
import type { SourceFile } from './types.ts';

const cache = new WeakMap<SourceFile, readonly number[]>();

function offsets(text: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) out.push(i);
  return out;
}

/** Number of newlines strictly before `index`, plus one. */
export function lineOf(f: SourceFile, index: number): number {
  let nl = cache.get(f);
  if (nl === undefined) {
    nl = offsets(f.text);
    cache.set(f, nl);
  }
  let lo = 0;
  let hi = nl.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((nl[mid] ?? 0) < index) lo = mid + 1;
    else hi = mid;
  }
  return lo + 1;
}
