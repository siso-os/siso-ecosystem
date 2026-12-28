import { isAbsolute, join, relative, resolve } from 'node:path';
import { isRecord, parseJson } from '../../contract/contract.api.ts';

/** Paths are relative to the project. Mark scripts and module augmentations global.
 * Supply declaration text only for an unchanged module whose API is current, including inferred types.
 * Omit it when uncertain and TypeScript will follow the import normally. */
export type LintSource =
  | { readonly path: string; readonly kind: 'changed' | 'global' }
  | { readonly path: string; readonly kind: 'unchanged'; readonly declaration?: string };

export interface LintProject {
  readonly root: string;
  readonly tsconfig: string;
  /** Complete set of TypeScript roots after resolving the project's include and exclude patterns. */
  readonly sources: readonly LintSource[];
}

function requested(configs: unknown, root: string): Set<string> | null {
  if (!Array.isArray(configs)) return null;
  const targets = new Set<string>();
  for (const config of configs) {
    const files = isRecord(config) ? config['file_paths'] : undefined;
    if (!Array.isArray(files)) return null;
    for (const path of files) {
      if (typeof path !== 'string' || !isAbsolute(path)) return null;
      targets.add(relative(root, path));
    }
  }
  return targets.size ? targets : null;
}

/** Transform the stdin of tsgolint headless for a scoped oxlint run. Never modify the disk project.
 * Preserve unfamiliar requests, editor buffers, and projects that need a full type check byte for byte. */
export function narrowTsgolint(input: string, project: LintProject): string {
  const { root, sources } = project;
  let request: unknown;
  let config: unknown;
  try {
    request = parseJson(input);
    config = parseJson(project.tsconfig);
  } catch {
    return input;
  }
  if (!isAbsolute(root) || !isRecord(request) || request['version'] !== 2 || request['report_semantic'] || request['report_syntactic']) return input;
  const overrides = request['source_overrides'];
  if (overrides !== null && (!isRecord(overrides) || Object.keys(overrides).length > 0)) return input;
  if (!isRecord(config) || 'extends' in config || 'references' in config || 'files' in config || !Array.isArray(config['include'])) return input;
  const options = config['compilerOptions'];
  if (options !== undefined && (!isRecord(options) || options['composite'] || options['allowJs'])) return input;
  const targets = requested(request['configs'], root);
  if (!targets) return input;

  const files: string[] = [];
  const seen = new Set<string>();
  const overlay: Record<string, string> = {};
  for (const source of sources) {
    const { path } = source;
    const absolute = resolve(root, path);
    if (relative(root, absolute) !== path || path.startsWith('..') || !/\.(?:[cm]?ts|tsx)$/.test(path) || seen.has(path)) return input;
    seen.add(path);
    if (targets.has(path) || source.kind !== 'unchanged' || /\.d\.[cm]?ts$/.test(path)) {
      files.push(path);
    } else if (source.declaration?.trim()) {
      overlay[absolute] = source.declaration;
    }
  }
  for (const target of targets) if (!seen.has(target)) return input;
  const { include: _include, ...rest } = config;
  overlay[join(root, 'tsconfig.json')] = JSON.stringify({ ...rest, files });
  return JSON.stringify({ ...request, source_overrides: overlay });
}
