// schema-key-align-gate: the tables and JSONB keys runtime SQL uses must be the ones migrations create.
// Migrations (applied in path order) declare tables (CREATE/RENAME/DROP) and the JSONB keys written per column
// (jsonb_set paths, jsonb_build_object, JSON defaults). Every SQL string in TS source is then checked:
//   unknown-table     the query reads/writes a table no migration creates (or one a later migration dropped/renamed)
//   unknown-json-key  `col->>'id'` reads a key never written to `col` when `col` has known keys (`paymentId`)
import { finding, lineOf, readTree, report } from './shared.ts';
import type { Finding, GateReport, Tree } from './shared.ts';
import { jsonReads, jsonWrites, looksLikeSql, stripSqlComments, tableEvents, tableRefs } from './sql-facts.ts';
import { extractStrings } from './ts-strings.ts';

const GATE = 'schema-key-align';

export interface SchemaAlignOptions {
  /** Repo-relative folders holding migration `.sql` files (searched recursively). */
  readonly migrationRoots: readonly string[];
  /** Table names provided outside migrations (extensions, foreign tables) that queries may use. */
  readonly externalTables: readonly string[];
}

export interface SchemaFacts {
  readonly tables: ReadonlySet<string>;
  readonly removed: ReadonlyMap<string, string>;
  readonly jsonKeys: ReadonlyMap<string, ReadonlySet<string>>;
}

const SOURCE = /\.(?:ts|tsx|mts|cts)$/;
const isTest = (p: string): boolean => /\.(?:test|spec)\.[cm]?tsx?$/.test(p);

function underRoot(path: string, roots: readonly string[]): boolean {
  return roots.some((r) => {
    const root = r.replace(/\/+$/, '');
    return path.startsWith(`${root}/`);
  });
}

/** Replays migrations in path order into the final schema facts. */
export function schemaFacts(files: Tree, roots: readonly string[]): SchemaFacts {
  const tables = new Set<string>();
  const removed = new Map<string, string>();
  const jsonKeys = new Map<string, Set<string>>();
  for (const path of [...files.keys()].filter((p) => p.endsWith('.sql') && underRoot(p, roots)).toSorted()) {
    const sql = stripSqlComments(files.get(path) ?? '');
    for (const ev of tableEvents(sql)) {
      if (ev.kind === 'create') {
        tables.add(ev.name);
        removed.delete(ev.name);
      } else if (ev.kind === 'drop') {
        tables.delete(ev.name);
        removed.set(ev.name, `dropped in ${path}`);
      } else {
        tables.delete(ev.name);
        tables.add(ev.to);
        removed.set(ev.name, `renamed to ${ev.to} in ${path}`);
      }
    }
    jsonWrites(sql, jsonKeys);
  }
  return { tables, removed, jsonKeys };
}

interface SqlSite {
  readonly path: string;
  readonly line: number;
  readonly sql: string;
}

function sqlSites(files: Tree): SqlSite[] {
  const out: SqlSite[] = [];
  for (const [path, src] of files) {
    if (!SOURCE.test(path) || isTest(path)) continue;
    for (const lit of extractStrings(src)) {
      if (looksLikeSql(lit.text)) out.push({ path, line: lineOf(src, lit.offset), sql: lit.text });
    }
  }
  return out;
}

/** Tables a non-test source creates itself (CREATE TABLE in a string), e.g. a harness's bookkeeping table. */
function localCreates(files: Tree): Set<string> {
  const out = new Set<string>();
  for (const [path, src] of files) {
    if (!SOURCE.test(path) || isTest(path) || !/create\s+(?:\w+\s+)?table/i.test(src)) continue;
    for (const lit of extractStrings(src)) for (const ev of tableEvents(lit.text)) if (ev.kind === 'create') out.add(ev.to);
  }
  return out;
}

export function checkSchemaKeyAlign(files: Tree, options: SchemaAlignOptions): GateReport {
  const facts = schemaFacts(files, options.migrationRoots);
  const external = new Set(options.externalTables.map((t) => t.toLowerCase()));
  const sites = sqlSites(files);
  const keys = new Map<string, Set<string>>();
  for (const [col, set] of facts.jsonKeys) keys.set(col, new Set(set));
  const localTables = localCreates(files);
  for (const site of sites) jsonWrites(site.sql, keys);
  const findings: Finding[] = [];
  let refs = 0;
  let reads = 0;
  for (const site of sites) {
    const subject = `${site.path}:${site.line}`;
    if (facts.tables.size > 0) {
      for (const t of new Set(tableRefs(site.sql))) {
        refs += 1;
        if (facts.tables.has(t) || external.has(t) || localTables.has(t)) continue;
        const why = facts.removed.get(t);
        findings.push(finding(GATE, 'unknown-table', 'hard', subject, why === undefined
          ? `query uses table "${t}" that no migration creates`
          : `query uses table "${t}", ${why}`));
      }
    }
    for (const r of jsonReads(site.sql)) {
      reads += 1;
      const known = keys.get(r.column);
      if (known === undefined || known.size === 0 || known.has(r.key)) continue;
      findings.push(finding(GATE, 'unknown-json-key', 'hard', subject,
        `reads ${r.column}->>'${r.key}' but ${r.column} is only written with keys: ${[...known].toSorted().join(', ')}`));
    }
  }
  return report(GATE, findings, { tables: facts.tables.size, sqlStrings: sites.length, tableRefs: refs, jsonReads: reads });
}

export function checkSchemaKeyAlignAt(root: string, options: SchemaAlignOptions): GateReport {
  return checkSchemaKeyAlign(readTree(root, ['.sql', '.ts', '.tsx', '.mts', '.cts']), options);
}
