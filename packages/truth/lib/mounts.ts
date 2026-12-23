// Where a page really is when its router hangs under a prefix: `app.use('/api/account', accountRoutes(db))` and, in another file, `r.post('/login', …)`.
import { posix } from 'node:path';
import type { Code } from './read-code.ts';

/** `names` hang under `prefix` of whatever `on` is in `file`. */
interface Mount { readonly file: string; readonly on: string; readonly prefix: string; readonly names: readonly string[] }

const UNDER = /(\w+)\s*\.(?:use|route)\(\s*(['"`])(\/[\w./:-]*)\2\s*,([^;\n]*)/g;
const FASTIFY = /(\w+)\s*\.register\(\s*([^;\n]*?)\bprefix\s*:\s*(['"`])(\/[\w./:-]*)\3/g;
const TAKEN = /(?:import|const|let|var)\s+([\w\s{}:,*]+?)\s*(?:from|=\s*(?:await\s+import|require)\()\s*['"](\.{1,2}\/[^'"]+)['"]/g;
const NEAR = /['"](\.{1,2}\/[^'"]+)['"]/g;
const BASE = /(\w+)\s*=\s*new\s+\w+[^;\n]*\.basePath\(\s*(['"`])(\/[\w./:-]*)\2/g, DEEP = 6;
const bare = (file: string): string => file.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '');
const joined = (a: string, b: string): string => `${a.replace(/\/$/, '')}${b === '/' ? '' : b}` || '/';

function mountsIn(code: Code): readonly Mount[] {
  return code.flatMap(([file, text]) => [
    ...[...text.matchAll(UNDER)].map(([, on = '', , prefix = '', names = '']) => ({ file, on, prefix, names })),
    ...[...text.matchAll(FASTIFY)].map(([, on = '', names = '', , prefix = '']) => ({ file, on, prefix, names })),
    ...[...text.matchAll(BASE)].map(([, names = '', , prefix = '']) => ({ file, on: '', prefix, names })),
  ].map((m) => ({ ...m, names: [...(m.names.match(/\b[A-Za-z_]\w*\b/g) ?? []), ...[...m.names.matchAll(NEAR)].map(([, near = '']) => near)] })));
}

/** Which names in a file come from which other file of this repo. */
function takenIn(code: Code): ReadonlyMap<string, ReadonlyMap<string, string>> {
  const files = new Map(code.map(([f]) => [bare(f), f]));
  return new Map(code.map(([file, text]) => {
    const from = (near: string): string => files.get(bare(posix.join(posix.dirname(file), near))) ?? '';
    const named = [...text.matchAll(TAKEN)].flatMap(([, names = '', near = '']) => {
      return names.split(/[{},]/).map((n) => [n.trim().split(/\s+/).at(-1) ?? '', from(near)] as const);
    });
    const inside = [...text.matchAll(NEAR)].map(([, near = '']) => [near, from(near)] as const); // app.use('/api', require('./pages'))
    return [file, new Map([...named, ...inside].filter(([n, f]) => n !== '' && f !== ''))];
  }));
}

/** Gives for a path that is written in `file` on the router `on` every address it may have in the running program. */
export function addresses(code: Code): (file: string, on: string, path: string) => readonly string[] {
  const mounts = mountsIn(code), taken = takenIn(code);
  const under = (file: string, on: string, deep: number): readonly string[] => {
    if (deep > DEEP) return [];
    const here = mounts.filter((m) => m.file === file && m.on !== on && m.names.includes(on));
    const hung = here.length > 0 ? here : mounts.filter((m) => m.file !== file && m.names.some((n) => taken.get(m.file)?.get(n) === file));
    return hung.length === 0 ? [''] : hung.flatMap((m) => under(m.file, m.on, deep + 1).map((p) => joined(p, m.prefix)));
  };
  const texts = new Map(code);
  // Only a router that is made in this file is surely the one that hangs elsewhere. Another may be the whole program, handed over.
  const own = (file: string, on: string): boolean => {
    return new RegExp(`\\b${on}\\s*(?::[^=]+)?=\\s*(?:new\\s+)?(?:\\w+\\.)?(?:Router|Hono)\\b`).test(texts.get(file) ?? '');
  };
  return (file, on, path) => [...new Set([...under(file, on, 0).map((p) => joined(p, path)), ...(own(file, on) ? [] : [path])])];
}
