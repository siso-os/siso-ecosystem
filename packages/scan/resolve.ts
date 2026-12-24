// Resolves an import specifier to a repo file: relative paths, tsconfig `paths` (nearest tsconfig wins) and workspace
// package names, so a package or alias import is seen like a relative one (the v0.2 graph returned null for both).
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseJson } from '../contract/contract.api.ts';
import { lexJs } from './lex.ts';

export type Resolved =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'external'; readonly name: string }
  | { readonly kind: 'missing'; readonly spec: string };

export type Resolver = (from: string, spec: string) => Resolved;

const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];

/** JSON with comments and trailing commas, as tsconfig allows. */
function parseJsonc(text: string): unknown {
  const { comments } = lexJs(text);
  let out = '';
  let from = 0;
  for (let k = 0; k < comments.length; k += 2) {
    out += text.slice(from, comments[k]);
    from = comments[k + 1] ?? text.length;
  }
  out += text.slice(from);
  return parseJson(out.replace(/,(\s*[}\]])/g, '$1'));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const CONDITIONS = ['types', 'import', 'default', 'require', 'node'];

/** The first string target of an exports value, preferring source-like conditions. */
function exportTarget(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (!isRecord(v)) return null;
  for (const c of CONDITIONS) {
    const t = exportTarget(v[c]);
    if (t) return t;
  }
  return null;
}

/** package.json `exports` as [{ key: '.', './x', './*', target }]. */
function exportMap(exp: unknown): { key: string; target: string }[] {
  if (typeof exp === 'string') return [{ key: '.', target: exp }];
  if (!isRecord(exp)) return [];
  const keys = Object.keys(exp);
  if (!keys.some((k) => k.startsWith('.'))) {
    const t = exportTarget(exp);
    return t ? [{ key: '.', target: t }] : [];
  }
  return keys.flatMap((key) => {
    const t = exportTarget(exp[key]);
    return t ? [{ key, target: t }] : [];
  });
}

interface PathScope {
  readonly dir: string;
  readonly base: string;
  readonly rules: readonly { readonly prefix: string; readonly wildcard: boolean; readonly targets: readonly string[] }[];
}


export function createResolver(root: string, files: readonly string[]): {
  resolve: Resolver;
  packages: ReadonlyMap<string, string>;
  entries: ReadonlySet<string>;
} {
  const fileSet = new Set(files);
  const packages = new Map<string, string>();
  const pkgMain = new Map<string, string>();
  const pkgExports = new Map<string, { key: string; target: string }[]>();
  const pkgDirs = new Set<string>();
  const scopes: PathScope[] = [];
  const readJson = (rel: string): unknown => {
    try {
      return parseJsonc(readFileSync(join(root, rel), 'utf8'));
    } catch {
      return null;
    }
  };
  for (const f of files) {
    if (/(?:^|\/)(?:fixtures?|__fixtures__|testdata)\//.test(f)) continue;
    if (f.endsWith('/package.json') || f === 'package.json') {
      const pkg = readJson(f);
      if (!isRecord(pkg)) continue;
      const dir = posix.dirname(f) === '.' ? '' : posix.dirname(f);
      if (dir) pkgDirs.add(dir);
      if (typeof pkg['name'] === 'string' && dir) packages.set(pkg['name'], dir);
      const exp = pkg['exports'];
      const map = exportMap(exp);
      if (dir && map.length) pkgExports.set(dir, map);
      const main = map.find((e) => e.key === '.')?.target ?? (typeof pkg['main'] === 'string' ? pkg['main'] : null);
      if (main && dir) pkgMain.set(dir, posix.normalize(`${dir}/${main}`));
    } else if (/(?:^|\/)tsconfig[^/]*\.json$/.test(f)) {
      const cfg = readJson(f);
      const opts = isRecord(cfg) && isRecord(cfg['compilerOptions']) ? cfg['compilerOptions'] : null;
      const paths = opts && isRecord(opts['paths']) ? opts['paths'] : null;
      if (!paths) continue;
      const dir = posix.dirname(f) === '.' ? '' : posix.dirname(f);
      const base = posix.normalize(posix.join(dir, typeof opts?.['baseUrl'] === 'string' ? opts['baseUrl'] : '.'));
      scopes.push({
        dir,
        base: base === '.' ? '' : base,
        rules: Object.entries(paths).map(([key, value]) => ({
          prefix: key.replace(/\*$/, ''),
          wildcard: key.endsWith('*'),
          targets: Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string') : [],
        })),
      });
    }
  }
  const byDepth = scopes.toSorted((a, b) => b.dir.length - a.dir.length);
  const names = [...packages.keys()].toSorted((a, b) => b.length - a.length);

  const tryFile = (p: string): string | null => {
    const n = posix.normalize(p).replace(/^\.\//, '');
    if (n.startsWith('../')) return null;
    if (fileSet.has(n)) return n;
    if (/\.[cm]?jsx?$/.test(n)) {
      const stem = n.replace(/\.([cm]?)js(x?)$/, '.$1ts$2');
      if (fileSet.has(stem)) return stem;
    }
    for (const e of EXTS) if (fileSet.has(n + e)) return n + e;
    const main = pkgMain.get(n);
    if (main && fileSet.has(main)) return main;
    if (main) { const m = tryFileNoDir(main); if (m) return m; }
    for (const e of EXTS) if (fileSet.has(`${n}/index${e}`)) return `${n}/index${e}`;
    return null;
  };
  const tryFileNoDir = (n: string): string | null => {
    if (/\.[cm]?jsx?$/.test(n)) {
      const stem = n.replace(/\.([cm]?)js(x?)$/, '.$1ts$2');
      if (fileSet.has(stem)) return stem;
    }
    for (const e of EXTS) if (fileSet.has(n + e)) return n + e;
    return null;
  };

  /** A built path (dist/x.js, build/x.d.ts) mapped back to its source (src/x.ts), as tsc's rootDir/outDir would. */
  const fromBuild = (dir: string, target: string): string | null => {
    const hit = tryFile(posix.join(dir, target));
    if (hit) return hit;
    const src = posix.normalize(target).replace(/^(?:dist|build|lib|out)\//, 'src/').replace(/\.d\.([cm]?)ts$/, '.$1ts');
    return src !== posix.normalize(target) ? tryFile(posix.join(dir, src)) : null;
  };
  const viaPackage = (dir: string, rest: string): string | null => {
    const map = pkgExports.get(dir);
    if (map) {
      const sub = `.${rest}`;
      const exact = map.find((e) => e.key === sub);
      if (exact) return fromBuild(dir, exact.target);
      for (const e of map) {
        const star = e.key.indexOf('*');
        if (star < 0) continue;
        const pre = e.key.slice(0, star);
        const post = e.key.slice(star + 1);
        if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= pre.length + post.length) {
          const hit = fromBuild(dir, e.target.replace('*', sub.slice(pre.length, sub.length - post.length)));
          if (hit) return hit;
        }
      }
    }
    const main = pkgMain.get(dir);
    return tryFile(dir + rest) ?? (rest ? tryFile(`${dir}/src${rest}`) : main ? fromBuild(dir, posix.relative(dir, main)) : null);
  };

  /** The answer for a file is the answer for its folder, so it is worked out once per folder and word. */
  const known = new Map<string, Map<string, Resolved>>();
  const resolve: Resolver = (from, spec) => {
    const dir = from.slice(0, from.lastIndexOf('/') + 1);
    let here = known.get(dir);
    if (!here) known.set(dir, here = new Map());
    let r = here.get(spec);
    if (!r) here.set(spec, r = lookUp(from, spec));
    return r;
  };
  const lookUp: Resolver = (from, spec) => {
    const clean = spec.split('?')[0] ?? spec;
    if (clean.startsWith('.')) {
      const hit = tryFile(posix.join(posix.dirname(from), clean));
      return hit ? { kind: 'file', path: hit } : { kind: 'missing', spec };
    }
    if (clean.startsWith('/')) {
      // repo-root, or (as Vite reads it) the importing app's own root
      let hit = tryFile(clean.slice(1));
      for (let d = posix.dirname(from); !hit && d !== '.' && d !== ''; d = posix.dirname(d)) if (pkgDirs.has(d)) hit = tryFile(d + clean);
      return hit ? { kind: 'file', path: hit } : { kind: 'missing', spec };
    }
    for (const scope of byDepth) {
      if (scope.dir && !from.startsWith(`${scope.dir}/`)) continue;
      for (const rule of scope.rules) {
        const match = rule.wildcard ? clean.startsWith(rule.prefix) : clean === rule.prefix;
        if (!match) continue;
        const rest = rule.wildcard ? clean.slice(rule.prefix.length) : '';
        for (const t of rule.targets) {
          const hit = tryFile(posix.join(scope.base, t.replace('*', rest)));
          if (hit) return { kind: 'file', path: hit };
        }
      }
    }
    for (const name of names) {
      if (clean === name || clean.startsWith(`${name}/`)) {
        const hit = viaPackage(packages.get(name) ?? '', clean.slice(name.length));
        return hit ? { kind: 'file', path: hit } : { kind: 'missing', spec };
      }
    }
    return { kind: 'external', name: clean.startsWith('@') ? clean.split('/').slice(0, 2).join('/') : clean.split('/')[0] ?? clean };
  };
  const entries = new Set<string>();
  for (const dir of new Set([...pkgMain.keys(), ...pkgExports.keys()])) {
    const hit = viaPackage(dir, '');
    if (hit) entries.add(hit);
    for (const e of pkgExports.get(dir) ?? []) {
      if (e.key.includes('*')) continue;
      const sub = fromBuild(dir, e.target);
      if (sub) entries.add(sub);
    }
  }
  return { resolve, packages, entries };
}
