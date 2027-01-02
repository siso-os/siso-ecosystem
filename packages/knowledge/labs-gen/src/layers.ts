// layers.json is the one place a module's layer is declared. The old scanner ignored it, so 10 of 11 modules
// rendered as "Layers: -". Order in the file is the dependency order: a layer may import itself and layers before it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJson } from '../../../contract/contract.api.ts';

export interface LayerConfig {
  readonly order: readonly string[];
  /** module root (posix, relative to the repo) -> layer name */
  readonly packages: Readonly<Record<string, string>>;
  readonly source: string | null;
}

const DEFAULT_LAYERS: readonly string[] = ['contract', 'core', 'repo', 'service', 'shell', 'ui'];
const CANDIDATES = ['layers.json', 'packages/lint/layers.json'];

export function loadLayers(repoDir: string): LayerConfig {
  for (const rel of CANDIDATES) {
    const p = join(repoDir, rel);
    if (!existsSync(p)) continue;
    const j = parseJson(readFileSync(p, 'utf8')) as { order?: unknown; packages?: unknown };
    const order = Array.isArray(j.order) && j.order.every((x) => typeof x === 'string') ? (j.order) : [...DEFAULT_LAYERS];
    const packages = j.packages && typeof j.packages === 'object' ? (j.packages as Record<string, string>) : {};
    for (const [mod, layer] of Object.entries(packages)) {
      if (!order.includes(layer)) throw new Error(`${rel}: ${mod} names layer "${layer}" which is not in "order" (${order.join(', ')})`);
    }
    return { order, packages, source: rel };
  }
  return { order: [...DEFAULT_LAYERS], packages: {}, source: null };
}

export const rankOf = (cfg: LayerConfig, layer: string | null): number => (layer === null ? -1 : cfg.order.indexOf(layer));

/** The layer of a file: its module's entry in layers.json, else apps/<app>/<layer>/ directories, else null. */
export function layerOf(cfg: LayerConfig, moduleId: string, relInModule: string): string | null {
  const declared = cfg.packages[moduleId];
  if (declared) return declared;
  const segs = relInModule.split('/');
  if (segs[0] === 'src') segs.shift();
  const first = segs[0] ?? '';
  return segs.length > 1 && cfg.order.includes(first) ? first : null;
}
