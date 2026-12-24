// The scan's answer about a file depends on its text, its path and the words of the repo, so a file that did not change is not asked
// about again. What depends on more than one file (what an import leads to, which claim is still retired) is worked out in every run.
import { sha256 } from '../../contract/contract.api.ts';
import type { Ask, Said } from '../../scan/scan.api.ts';
import type { ScanSpec } from '../../scan/index.ts';

export interface Scan { readonly asks: readonly Ask[]; readonly spec: ScanSpec }
export interface KeptScan {
  /** What the engine still has to be asked. */ readonly scan: Scan;
  /** The engine's answers with the kept ones. */ readonly all: (said: ReadonlyMap<string, Said>) => ReadonlyMap<string, Said>;
  /** What this run learned, for files that still hold what they held before it. */
  readonly learned: (said: ReadonlyMap<string, Said>) => ReadonlyMap<string, unknown>;
}
/** The scan's own part of an answer; the rest is for the rules about one file, which keep theirs themselves. */
function ofScan(s: Said): Said {
  const { rules: _r, takes: _t, gives: _g, hooks: _h, lexer: _l, numbers: _n, waivers: _w, live: _v, sg: _s, hits: _i, remark: _k, ox: _o, ...own } = s;
  return own;
}
export function keptScan(scan: Scan, get: (key: string) => unknown, content: (file: string) => string, before = new Map<string, string>()): KeptScan {
  const words = sha256(JSON.stringify(scan.spec)), kept = new Map<string, Said>(), keys = new Map<string, readonly [key: string, held: string]>();
  const now = (file: string): string | null => { try { return content(file); } catch { return null; } }; // gone, or not to be read
  const asks: Ask[] = [];
  for (const ask of scan.asks) {
    const { path, kind, has } = ask, held = before.get(path) ?? now(path);
    const key = sha256(JSON.stringify([path, kind, has, words, held])), hit = held === null ? null : get(key);
    if (typeof hit === 'object' && hit !== null && 'path' in hit && hit.path === path) { kept.set(path, { ...hit, path }); continue; }
    if (held !== null) keys.set(path, [key, held]);
    asks.push(ask);
  }
  const all: KeptScan['all'] = (said) => new Map([...said, ...[...kept].map(([path, s]) => [path, { ...said.get(path), ...s }] as const)]);
  const sure = ([path, s]: readonly [string, Said]): boolean => !s.error && now(path) === keys.get(path)?.[1];
  const learned: KeptScan['learned'] = (said) => new Map([...said].filter(sure).map(([path, s]) => [keys.get(path)?.[0] ?? '', ofScan(s)]));
  return { scan: { asks, spec: scan.spec }, all, learned };
}
