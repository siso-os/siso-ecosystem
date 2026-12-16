// Package-owned contributions to the root export, executable, layer and Knip registries.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';

export interface PackageMeta {
  readonly exports: Readonly<Record<string, string>>;
  readonly bin: Readonly<Record<string, string>>;
  readonly layers: Readonly<Record<string, string>>;
  readonly entries: readonly string[];
}
export interface MetaFragment {
  readonly pkg: string;
  readonly layer?: string;
  readonly exports?: Readonly<Record<string, string>>;
  readonly bin?: Readonly<Record<string, string>>;
  readonly entries?: readonly string[];
}

function targets(value: unknown, where: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(where + ' must be a map');
  const entries: [string, string][] = [];
  for (const [key, target] of Object.entries(value)) {
    if (!key || typeof target !== 'string' || !target) throw new Error(where + ' requires named string targets');
    entries.push([key, target]);
  }
  return Object.fromEntries(entries);
}

export function collectMetaFragments(repoRoot: string): MetaFragment[] {
  const root = join(repoRoot, 'packages');
  const packages = readdirSync(root, { withFileTypes: true }).filter(pkg => pkg.isDirectory()).map(pkg => pkg.name).toSorted();
  return packages.flatMap(pkg => {
    const path = join(root, pkg, 'pkg.meta.json');
    if (!existsSync(path)) return [];
    const parsed = parseStrictJson(readFileSync(path, 'utf8'));
    if (!parsed.ok || !isRecord(parsed.value)) throw new Error(path + ' requires a JSON object');
    const { layer, entries, exports, bin, ...unknown } = parsed.value;
    if (Object.keys(unknown).length) throw new Error(path + ' contains unknown fields');
    if (layer !== undefined && (typeof layer !== 'string' || !layer)) throw new Error(path + ' requires a layer name');
    if (entries !== undefined && !(Array.isArray(entries) && entries.every((e: unknown) => typeof e === 'string' && e))) {
      throw new Error(path + ' requires string entries');
    }
    return [{ pkg, ...(layer === undefined ? {} : { layer }), entries: entries ?? [],
      exports: targets(exports, path + ' exports'), bin: targets(bin, path + ' bin') }];
  });
}

export function overlayPackageMeta(base: PackageMeta, fragments: readonly MetaFragment[]): PackageMeta {
  const merge = (field: 'exports' | 'bin' | 'layers'): Record<string, string> => {
    const values = new Map(Object.entries(base[field]));
    for (const part of fragments) {
      const rows = field === 'layers' ? (part.layer ? { ['packages/' + part.pkg]: part.layer } : {}) : part[field] ?? {};
      for (const [key, value] of Object.entries(rows)) {
        if (values.has(key)) throw new Error('duplicate ' + field + ' key ' + key);
        values.set(key, value);
      }
    }
    return Object.fromEntries([...values].toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  };
  if (new Set(fragments.map(f => f.pkg)).size !== fragments.length) throw new Error('duplicate package fragment');
  return { exports: merge('exports'), bin: merge('bin'), layers: merge('layers'),
    entries: [...new Set([...base.entries, ...fragments.flatMap(f => f.entries ?? [])])].toSorted() };
}
