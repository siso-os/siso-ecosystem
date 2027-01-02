// Lists packages/ and apps/ through packages/scan, groups files into modules, resolves imports to files and modules.
import { readFileSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { parseJson } from '../../../contract/contract.api.ts';
import { walk } from '../../../scan/scan.api.ts';
import { analyzeSource, type EndpointRef, type ExportRef, type ImportRef } from './extract.ts';
import { layerOf, loadLayers, type LayerConfig } from './layers.ts';

const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const CODE_EXT = new Set(EXTS);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', 'out']);
const TEST_RX = /(^|\/)(__tests__|__mocks__|tests?|test-support)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface SourceFile {
  path: string; module: string; layer: string | null; loc: number;
  imports: ImportRef[]; exports: ExportRef[]; endpoints: EndpointRef[];
}
export interface Module {
  id: string; name: string | null; layer: string | null; files: string[]; testFiles: number; loc: number;
  layers: Record<string, number>; entry: string | null; externals: string[];
}
export interface Edge { from: string; to: string | null; fromModule: string; toModule: string; spec: string; line: number; typeOnly: boolean }
export interface Scan { layers: LayerConfig; modules: Module[]; files: SourceFile[]; edges: Edge[] }

/** The `name` of a package.json, or null when it is unreadable or has none: the module then keeps no name. */
function packageName(file: string): string | null {
  try {
    const j = parseJson(readFileSync(file, 'utf8'));
    return typeof j === 'object' && j !== null && 'name' in j && typeof j.name === 'string' ? j.name : null;
  } catch { return null; }
}

/** Code files and package.json files under packages/ and apps/, from the one walker (packages/scan): .gitignore
 * honoured, dot-directories and build output skipped. */
function listFiles(repoDir: string): { files: string[]; pkgs: string[] } {
  const acc = { files: [] as string[], pkgs: [] as string[] };
  for (const r of walk(repoDir)) {
    const segs = r.split('/');
    if (segs[0] !== 'packages' && segs[0] !== 'apps') continue;
    if (segs.some((s) => s.startsWith('.') || SKIP_DIRS.has(s))) continue;
    const name = segs.at(-1) ?? '';
    if (name === 'package.json') acc.pkgs.push(r);
    else if (CODE_EXT.has(extname(name))) acc.files.push(r);
  }
  return acc;
}

function findEntry(root: string, fileSet: ReadonlySet<string>): string | null {
  for (const dir of ['src/', '']) for (const ext of EXTS) { const f = `${root}/${dir}index${ext}`; if (fileSet.has(f)) return f; }
  return null;
}

export function scanRepo(repoDir: string): Scan {
  const layers = loadLayers(repoDir);
  const acc = listFiles(repoDir);

  const pkgRoots = new Map<string, string | null>();
  for (const p of acc.pkgs) {
    const dir = posix.dirname(p);
    if (dir === 'packages' || dir === 'apps') continue;
    pkgRoots.set(dir, packageName(join(repoDir, p)));
  }
  const rootList = [...pkgRoots.keys()].toSorted((a, b) => b.length - a.length);
  const moduleOf = (file: string): string | null => {
    for (const r of rootList) if (file.startsWith(`${r}/`)) return r;
    const segs = file.split('/');
    return segs.length >= 3 ? `${segs[0]}/${segs[1]}` : null;
  };

  const modules = new Map<string, Module & { ext: Set<string> }>();
  const files = new Map<string, SourceFile>();
  const srcFiles = new Set<string>();
  const pending: [string, string][] = [];
  for (const f of acc.files) {
    const id = moduleOf(f);
    if (!id) continue;
    if (!modules.has(id)) {
      modules.set(id, {
        id, name: pkgRoots.get(id) ?? null, layer: layers.packages[id] ?? null,
        files: [], testFiles: 0, loc: 0, layers: {}, entry: null, externals: [], ext: new Set(),
      });
    }
    const mod = modules.get(id);
    if (!mod) continue;
    if (TEST_RX.test(f.slice(id.length + 1)) || TEST_RX.test(f)) { mod.testFiles++; continue; }
    srcFiles.add(f);
    pending.push([f, id]);
  }
  for (const [f, id] of pending) {
    const mod = modules.get(id);
    if (!mod) continue;
    const info = analyzeSource(readFileSync(join(repoDir, f), 'utf8'));
    const layer = layerOf(layers, id, f.slice(id.length + 1));
    files.set(f, { path: f, module: id, layer, loc: info.loc, imports: info.imports, exports: info.exports, endpoints: info.endpoints });
    mod.files.push(f);
    mod.loc += info.loc;
    mod.layers[layer ?? '-'] = (mod.layers[layer ?? '-'] ?? 0) + 1;
  }
  for (const mod of modules.values()) mod.entry = findEntry(mod.id, srcFiles);

  const byName = new Map<string, Module>();
  const byBase = new Map<string, Module | null>();
  for (const mod of modules.values()) {
    if (mod.name) byName.set(mod.name, mod);
    else byBase.set(posix.basename(mod.id), byBase.has(posix.basename(mod.id)) ? null : mod);
  }
  const tryFile = (base: string): string | null => {
    const out = [base];
    const ext = extname(base);
    const swap: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] };
    if (swap[ext]) out.push(...(swap[ext] ?? []).map((e) => base.slice(0, -ext.length) + e));
    for (const e of EXTS) out.push(base + e);
    for (const e of EXTS) out.push(`${base}/index${e}`);
    return out.find((c) => srcFiles.has(c)) ?? null;
  };

  const edges: Edge[] = [];
  for (const f of [...files.values()].toSorted((a, b) => cmp(a.path, b.path))) {
    for (const imp of f.imports) {
      const spec = imp.spec;
      let toFile: string | null = null;
      let toModule: string | null = null;
      if (spec.startsWith('.')) {
        toFile = tryFile(posix.normalize(posix.join(posix.dirname(f.path), spec)));
        if (toFile) toModule = files.get(toFile)?.module ?? null;
      } else if (!spec.startsWith('node:')) {
        const parts = spec.split('/');
        const scoped = spec.startsWith('@');
        const pkg = scoped ? parts.slice(0, 2).join('/') : (parts[0] ?? '');
        const sub = parts.slice(scoped ? 2 : 1).join('/');
        const mod = byName.get(pkg) ?? byBase.get(scoped ? (parts[1] ?? '') : (parts[0] ?? '')) ?? null;
        if (!mod) { modules.get(f.module)?.ext.add(pkg); continue; }
        toModule = mod.id;
        toFile = sub ? (tryFile(`${mod.id}/${sub}`) ?? tryFile(`${mod.id}/src/${sub}`)) : mod.entry;
      } else continue;
      if (!toModule || toFile === f.path) continue;
      edges.push({ from: f.path, to: toFile, fromModule: f.module, toModule, spec, line: imp.line, typeOnly: imp.typeOnly });
    }
  }
  const mods = [...modules.values()].toSorted((a, b) => cmp(a.id, b.id)).map(({ ext, ...m }): Module => {
    m.externals = [...ext].toSorted(cmp);
    m.files = m.files.toSorted(cmp);
    return m;
  });
  return { layers, modules: mods, files: [...files.values()].toSorted((a, b) => cmp(a.path, b.path)), edges };
}
