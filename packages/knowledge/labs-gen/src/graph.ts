// Dependency graph, cycles (Tarjan SCC) and layer-inversion detection. Pure functions over a Scan.
import { rankOf, type LayerConfig } from './layers.ts';
import type { Scan } from './scan.ts';

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export type Adj = ReadonlyMap<string, readonly string[]>;

function findCycles(nodes: readonly string[], adj: Adj): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const on = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  for (const root of nodes) {
    if (idx.has(root)) continue;
    idx.set(root, index); low.set(root, index); index++; stack.push(root); on.add(root);
    const work: [string, number][] = [[root, 0]];
    while (work.length) {
      const frame = work[work.length - 1];
      if (!frame) break;
      const v = frame[0];
      const succ = adj.get(v) ?? [];
      if (frame[1] < succ.length) {
        const w = succ[frame[1]++] ?? '';
        if (!idx.has(w)) { idx.set(w, index); low.set(w, index); index++; stack.push(w); on.add(w); work.push([w, 0]); }
        else if (on.has(w)) low.set(v, Math.min(low.get(v) ?? 0, idx.get(w) ?? 0));
      } else {
        work.pop();
        const parent = work[work.length - 1];
        if (parent) low.set(parent[0], Math.min(low.get(parent[0]) ?? 0, low.get(v) ?? 0));
        if (low.get(v) === idx.get(v)) {
          const comp: string[] = [];
          let w: string | undefined;
          do { w = stack.pop(); if (w !== undefined) { on.delete(w); comp.push(w); } } while (w !== undefined && w !== v);
          if (comp.length > 1) out.push(comp.toSorted(cmp));
        }
      }
    }
  }
  return out.toSorted((a, b) => cmp(a[0] ?? '', b[0] ?? ''));
}

/** Shortest concrete cycle through the first member of a component, for a readable report. */
function cyclePath(comp: readonly string[], adj: Adj): string[] {
  const inComp = new Set(comp);
  const start = comp[0] ?? '';
  const prev = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  for (let q = 0; q < queue.length; q++) {
    const cur = queue[q] ?? '';
    for (const w of adj.get(cur) ?? []) {
      if (!inComp.has(w)) continue;
      if (w === start) {
        const path: string[] = [];
        for (let c: string | null | undefined = cur; c !== null && c !== undefined; c = prev.get(c)) path.unshift(c);
        return [...path, start];
      }
      if (!prev.has(w)) { prev.set(w, cur); queue.push(w); }
    }
  }
  return [...comp, start];
}

const adjOf = (pairs: readonly (readonly [string, string])[]): Map<string, string[]> => {
  const m = new Map<string, string[]>();
  for (const [a, b] of pairs) { const l = m.get(a) ?? []; l.push(b); m.set(a, l); }
  for (const [k, v] of m) m.set(k, [...new Set(v)].toSorted(cmp));
  return m;
};

export interface Cycle { kind: 'module-cycle' | 'file-cycle'; members: string[]; path: string[] }
export interface Inversion { kind: 'layer-inversion'; file: string; line: number; spec: string; to: string; reason: string }
export interface UnitEdge { from: string; to: string; count: number; bad: boolean }
export interface Graph { unitEdges: UnitEdge[]; cycles: Cycle[]; inversions: Inversion[] }

export const unitKey = (module: string, layer: string | null): string => (layer ? `${module}::${layer}` : module);

interface End { module: string; layer: string | null }

function inversion(cfg: LayerConfig, src: End, dst: End): string | null {
  if (src.module === dst.module) {
    if (src.layer && dst.layer && rankOf(cfg, dst.layer) > rankOf(cfg, src.layer)) return `${src.layer}/ imports upward from ${dst.layer}/`;
    return null;
  }
  const rs = rankOf(cfg, src.layer);
  const rd = rankOf(cfg, dst.layer);
  if (rs >= 0 && rd >= 0 && rd > rs) return `${src.layer} layer imports upward from the ${dst.layer} layer (${dst.module})`;
  if (src.layer === cfg.order[0] && dst.module !== src.module) return `${src.layer} is the DAG root and imports another module (${dst.module})`;
  if (src.module.startsWith('packages/') && dst.module.startsWith('apps/')) return `package imports app (${dst.module})`;
  return null;
}

export function buildGraph(scan: Scan): Graph {
  const { layers, modules, files, edges } = scan;
  const fileInfo = new Map(files.map((f) => [f.path, f]));
  const fileEdges = edges.filter((e): e is typeof e & { to: string } => e.to !== null);
  const fileAdj = adjOf(fileEdges.map((e) => [e.from, e.to] as const));
  const fileCycles: Cycle[] = findCycles(files.map((f) => f.path), fileAdj)
    .map((members) => ({ kind: 'file-cycle', members, path: cyclePath(members, fileAdj) }));
  const modAdj = adjOf(edges.filter((e) => e.fromModule !== e.toModule).map((e) => [e.fromModule, e.toModule] as const));
  const moduleCycles: Cycle[] = findCycles(modules.map((m) => m.id), modAdj)
    .map((members) => ({ kind: 'module-cycle', members, path: cyclePath(members, modAdj) }));
  const compOf = (cs: readonly Cycle[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const [i, c] of cs.entries()) for (const x of c.members) m.set(x, i);
    return m;
  };
  const fileComp = compOf(fileCycles);
  const modComp = compOf(moduleCycles);
  const modLayer = new Map(modules.map((m) => [m.id, m.layer]));

  const inversions: Inversion[] = [];
  const unitEdges = new Map<string, UnitEdge>();
  for (const e of edges) {
    const srcInfo = fileInfo.get(e.from);
    if (!srcInfo) continue;
    const src: End = { module: srcInfo.module, layer: srcInfo.layer };
    const dstInfo = e.to ? fileInfo.get(e.to) : undefined;
    const dst: End = dstInfo ? { module: dstInfo.module, layer: dstInfo.layer } : { module: e.toModule, layer: modLayer.get(e.toModule) ?? null };
    const reason = inversion(layers, src, dst);
    if (reason) inversions.push({ kind: 'layer-inversion', file: e.from, line: e.line, spec: e.spec, to: e.to ?? e.toModule, reason });
    const inCycle = (e.to !== null && fileComp.has(e.from) && fileComp.get(e.from) === fileComp.get(e.to))
      || (e.fromModule !== e.toModule && modComp.has(e.fromModule) && modComp.get(e.fromModule) === modComp.get(e.toModule));
    const a = unitKey(src.module, src.layer);
    const b = unitKey(dst.module, dst.layer);
    if (a === b) continue;
    const k = `${a}\u0000${b}`;
    const u = unitEdges.get(k) ?? { from: a, to: b, count: 0, bad: false };
    u.count++;
    u.bad = u.bad || Boolean(reason) || inCycle;
    unitEdges.set(k, u);
  }
  return { unitEdges: [...unitEdges.values()].toSorted((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to)), cycles: [...moduleCycles, ...fileCycles],
    inversions: inversions.toSorted((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.spec, b.spec)) };
}
