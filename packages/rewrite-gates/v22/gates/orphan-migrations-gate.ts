// orphan-migrations-gate: every numbered SQL migration (`NNNN_name.sql`) must live directly in a declared migration
// root. A numbered file anywhere else (an `owed/` folder, a feature folder, a doc) is never applied by the migrator,
// so the schema it describes silently never ships. Also flags two files in one root sharing a number.
import { listFiles, finding, report } from './shared.ts';
import type { Finding, GateReport, Tree } from './shared.ts';

const GATE = 'orphan-migrations';
const NUMBERED = /^(\d{4,})_[\w.-]+\.sql$/;

export interface OrphanOptions {
  /** Repo-relative folders whose direct children are applied by the migrator, e.g. `db/migrations/app`. */
  readonly roots: readonly string[];
  /** Repo-relative prefixes allowed to hold numbered SQL that is not a migration (archives, docs). */
  readonly allow: readonly string[];
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function baseOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function trimSlash(p: string): string {
  return p.replace(/\/+$/, '');
}

/** Checks repo-relative SQL paths without reading file contents. */
export function checkOrphanMigrationPaths(paths: Iterable<string>, options: OrphanOptions): GateReport {
  const roots = new Set(options.roots.map(trimSlash));
  const allow = options.allow.map(trimSlash);
  const findings: Finding[] = [];
  const seen = new Map<string, string>();
  let numbered = 0;
  let registered = 0;
  for (const path of [...paths].toSorted()) {
    const m = NUMBERED.exec(baseOf(path));
    if (m === null) continue;
    numbered += 1;
    const dir = dirOf(path);
    if (roots.has(dir)) {
      registered += 1;
      const key = `${dir}#${m[1] ?? ''}`;
      const prior = seen.get(key);
      if (prior !== undefined) {
        findings.push(finding(GATE, 'duplicate-number', 'hard', path, `shares migration number ${m[1] ?? ''} with ${prior}`));
      } else seen.set(key, path);
      continue;
    }
    if (allow.some((a) => path === a || path.startsWith(`${a}/`))) continue;
    findings.push(
      finding(GATE, 'orphan-migration', 'hard', path,
        `numbered migration outside every registered root (${[...roots].join(', ') || 'none'}); the migrator never applies it`),
    );
  }
  if (roots.size > 0 && registered === 0) {
    findings.push(finding(GATE, 'empty-roots', 'soft', [...roots].join(','), 'no numbered migration found in any registered root'));
  }
  return report(GATE, findings, { numbered, registered, orphans: findings.filter((f) => f.code === 'orphan-migration').length });
}

export function checkOrphanMigrations(files: Tree, options: OrphanOptions): GateReport {
  return checkOrphanMigrationPaths(files.keys(), options);
}

export function checkOrphanMigrationsAt(root: string, options: OrphanOptions): GateReport {
  return checkOrphanMigrationPaths(listFiles(root, ['.sql']), options);
}
