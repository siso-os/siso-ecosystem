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
  const { rules: _r, takes: _t, gives: _g, hooks: _h, lexer: _l, numbers: _n, waivers: _w, live: _v, sg: _s, ox: _o, ...own } = s;
  return own;
}
export function keptScan(scan: Scan, get: (key: string) => unknown, content: (file: string) => string,
  before: ReadonlyMap<string, string> = new Map()): KeptScan {
  const words = sha256(JSON.stringify(scan.spec)), kept = new Map<string, Said>(), keys = new Map<string, readonly [key: string, held: string]>();
  const now = (file: string): string | null => { try { return content(file); } catch { return null; } }; // gone, or not to be read
  const asks = scan.asks.filter(({ path, kind, has }) => {
    const held = before.get(path) ?? now(path);
    if (held === null) return true;
    const key = sha256(JSON.stringify(['scan', path, kind, has, words, held])), hit = get(key);
    if (typeof hit === 'object' && hit !== null && 'path' in hit && hit.path === path) { kept.set(path, { ...hit, path }); return false; }
    keys.set(path, [key, held]);
    return true;
  });
  return {
    scan: { asks, spec: scan.spec },
    all: (said) => new Map([...said, ...[...kept].map(([path, s]) => [path, { ...said.get(path), ...s }] as const)]),
    learned: (said) => new Map([...keys].flatMap(([path, [key, held]]) => {
      const s = said.get(path);
      return s && !s.error && now(path) === held ? [[key, ofScan(s)] as const] : [];
    })),
  };
}
