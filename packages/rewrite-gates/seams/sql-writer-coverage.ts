// Static Seam X-Ray — SQL writer coverage & column drift detector.
// Catches phantom-table (P0), column-drift (P0), seed-only-is-declared (P1), writer-function-uncalled (P1), dead-write (P2).
import {
  dedupeSorted, extractSqlLiterals, findMatchingParen, isSourcePath, isTestPath, matchesAnyGlob, normalizeRelPath,
  normalizeSqlIdent, readSeamTree, seamFinding, seamReport, splitSqlStatements, splitTopLevelCommas, stripSqlComments,
} from './common.ts';
import type { SeamFinding, SeamReport, SourceTree } from './common.ts';

const GATE = 'seams.sql-writer-coverage';

export interface SqlWriterCoverageConfig {
  readonly migrationGlobs: readonly string[];
  readonly seedGlobs?: readonly string[];
  readonly runtimeGlobs?: readonly string[];
  readonly externalTables?: readonly string[];
  readonly seedOnlyTables?: readonly string[];
  readonly externalFunctions?: readonly string[];
  readonly writeOnlyTables?: readonly string[];
  readonly testGlobs?: readonly string[];
}
export interface ParsedColumn { readonly name: string; readonly notNull: boolean; readonly hasDefault: boolean; readonly requiredOnInsert: boolean }
export interface ParsedTable { readonly name: string; readonly definedIn: string; readonly columns: ReadonlyMap<string, ParsedColumn> }
export interface ParsedView { readonly name: string; readonly definedIn: string; readonly readsTables: readonly string[] }
export interface ParsedInsert { readonly table: string; readonly columns: readonly string[]; readonly explicitColumns: boolean; readonly hasDynamicColumnList: boolean; readonly source: string; readonly line: number }
export interface ParsedUpdate { readonly table: string; readonly columns: readonly string[]; readonly source: string; readonly line: number }
export interface ParsedSqlFunction { readonly name: string; readonly definedIn: string; readonly writesTables: readonly string[]; readonly readsTables: readonly string[]; readonly inserts: readonly ParsedInsert[]; readonly updates: readonly ParsedUpdate[] }
export interface ParsedTrigger { readonly name: string; readonly table: string; readonly functionName: string; readonly definedIn: string }
export interface ParsedSqlSchema { readonly tables: ReadonlyMap<string, ParsedTable>; readonly views: ReadonlyMap<string, ParsedView>; readonly functions: ReadonlyMap<string, ParsedSqlFunction>; readonly triggers: readonly ParsedTrigger[] }

const QIDENT = String.raw`((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?)`;
const CONSTRAINT_HEAD = /^(?:primary\s+key|foreign\s+key|unique|check|constraint|exclude|like)\b/i;
const SKIP_TABLES = new Set(['set', 'select', 'lateral', 'only', 'values', 'skip', 'nowait', 'of', 'unnest', 'generate_series', 'json_each', 'jsonb_each', 'jsonb_array_elements', 'json_array_elements', 'dual']);
const SQL_HINT = /\b(?:select\b[\s\S]*\bfrom\b|(?:select|call)\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z0-9_$]*))?\s*\(|insert\s+into\b|update\s+(?:only\s+)?[\w."$]+\s+(?:as\s+\w+\s+)?set\b|delete\s+from\b|merge\s+into\b|with\s+(?:recursive\s+)?[\w"]+\s+as\b)/i;
const CREATE_TABLE = new RegExp(String.raw`^create\s+(?:(?:unlogged|temp|temporary)\s+)?table\s+(?:if\s+not\s+exists\s+)?` + QIDENT + String.raw`\s*\(`, 'i');
const CREATE_VIEW = new RegExp(String.raw`^create\s+(?:or\s+replace\s+)?(?:(?:temp|temporary|materialized)\s+)?view\s+(?:if\s+not\s+exists\s+)?` + QIDENT + String.raw`\s+as\s+([\s\S]+)$`, 'i');
const CREATE_FN = new RegExp(String.raw`^create\s+(?:or\s+replace\s+)?(?:function|procedure)\s+` + QIDENT + String.raw`\s*\(`, 'i');
const CREATE_TRIG = new RegExp(String.raw`^create\s+(?:constraint\s+)?trigger\s+` + QIDENT + String.raw`\s+[\s\S]+?\bon\s+` + QIDENT + String.raw`\s+[\s\S]+?\bexecute\s+(?:function|procedure)\s+` + QIDENT, 'i');
const DROP_OBJ = new RegExp(String.raw`^drop\s+(table|(?:materialized\s+)?view|function|procedure)\s+(?:if\s+exists\s+)?` + QIDENT, 'i');
interface MutableTable { name: string; definedIn: string; columns: Map<string, ParsedColumn> }

function parseColumnDef(def: string): ParsedColumn | undefined {
  const trimmed = def.trim();
  const m = trimmed === '' || CONSTRAINT_HEAD.test(trimmed) ? null : /^("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/.exec(trimmed);
  const name = m === null ? undefined : normalizeSqlIdent(m[1] ?? '');
  if (name === undefined || m === null) return undefined;
  const rest = m[2] ?? '', notNull = /\bnot\s+null\b/i.test(rest) || /\bprimary\s+key\b/i.test(rest);
  const hasDefault = /\bdefault\b/i.test(rest) || /\bgenerated\s+(?:always|by\s+default)\s+as\b/i.test(rest) || /^(?:small|big)?serial(?:2|4|8)?\b/i.test(rest);
  return { name, notNull, hasDefault, requiredOnInsert: notNull && !hasDefault };
}

function extractFunctionBody(stmt: string): string | undefined {
  const dm = /\bas\s+(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/i.exec(stmt);
  if (dm !== null) { const tag = dm[1] ?? '$$', s = dm.index + dm[0].length, e = stmt.indexOf(tag, s); return e >= 0 ? stmt.slice(s, e) : stmt.slice(s); }
  const sm = /\bas\s+'/i.exec(stmt);
  if (sm === null) return undefined;
  let body = '';
  for (let i = sm.index + sm[0].length; i < stmt.length; i += 1) {
    if (stmt[i] === "'") { if (stmt[i + 1] === "'") { body += "'"; i += 1; } else break; } else body += stmt[i] ?? '';
  }
  return body;
}

const cleanDml = (sql: string): string => stripSqlComments(sql).replace(/'(?:[^']|'')*'/g, "''")
  .replace(/\bis\s+(?:not\s+)?distinct\s+from\b/gi, ' = ').replace(/\b(?:extract|substring|trim|overlay|position)\s*\([^()]*\)/gi, ' 0 ')
  .replace(/\bfor\s+(?:no\s+key\s+)?(?:update|share)\b/gi, ' ').replace(/\bdo\s+update\b/gi, ' ');

function extractReadTables(sql: string): string[] {
  const clean = cleanDml(sql), ctes = new Set<string>(), reads = new Set<string>();
  for (const m of clean.matchAll(/(?:\bwith(?:\s+recursive)?|,)\s+((?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))\s*(?:\([^)]*\)\s*)?as\s*(?:not\s+)?(?:materialized\s*)?\(/gi)) {
    const n = normalizeSqlIdent(m[1] ?? ''); if (n !== undefined) ctes.add(n);
  }
  const noDel = clean.replace(/\bdelete\s+from\s+(?:only\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?/gi, 'DEL');
  for (const m of noDel.matchAll(new RegExp(String.raw`\b(?:from|join)\s+(?:only\s+)?` + QIDENT + String.raw`(\s*\()?`, 'gi'))) {
    const n = m[2] === undefined ? normalizeSqlIdent(m[1] ?? '') : undefined;
    if (n !== undefined && !ctes.has(n) && !SKIP_TABLES.has(n) && !/^\d/.test(n)) reads.add(n);
  }
  return [...reads];
}

function extractWriteTables(sql: string): string[] {
  const writes = new Set<string>();
  for (const m of cleanDml(sql).matchAll(new RegExp(String.raw`\b(?:insert\s+into\s+|update\s+(?:only\s+)?|delete\s+from\s+(?:only\s+)?|merge\s+into\s+)` + QIDENT, 'gi'))) {
    const n = normalizeSqlIdent(m[1] ?? ''); if (n !== undefined && !SKIP_TABLES.has(n)) writes.add(n);
  }
  return [...writes];
}

function extractInserts(sql: string, source: string, line: number): ParsedInsert[] {
  const clean = stripSqlComments(sql), out: ParsedInsert[] = [];
  for (const m of clean.matchAll(new RegExp(String.raw`\binsert\s+into\s+` + QIDENT + String.raw`(?:\s+as\s+[A-Za-z_][A-Za-z0-9_$]*)?`, 'gi'))) {
    const table = normalizeSqlIdent(m[1] ?? ''); if (table === undefined) continue;
    const after = clean.slice(m.index + m[0].length), trimmed = after.trimStart();
    if (trimmed.startsWith('(')) {
      const open = after.indexOf('('), close = findMatchingParen(after, open); if (close < 0) continue;
      const raw = after.slice(open + 1, close);
      out.push({ table, columns: splitTopLevelCommas(raw).map(normalizeSqlIdent).filter((c): c is string => c !== undefined), explicitColumns: true, hasDynamicColumnList: raw.includes('$X'), source, line });
    } else out.push({ table, columns: [], explicitColumns: /^default\s+values\b/i.test(trimmed), hasDynamicColumnList: false, source, line });
  }
  return out;
}

function extractUpdates(sql: string, source: string, line: number): ParsedUpdate[] {
  const clean = stripSqlComments(sql), out: ParsedUpdate[] = [];
  for (const m of clean.matchAll(new RegExp(String.raw`\bupdate\s+(?:only\s+)?` + QIDENT + String.raw`(?:\s+(?:as\s+)?[A-Za-z_][A-Za-z0-9_$]*)?\s+set\s+`, 'gi'))) {
    const table = normalizeSqlIdent(m[1] ?? ''); if (table === undefined || SKIP_TABLES.has(table)) continue;
    const rest = clean.slice(m.index + m[0].length), end = /\b(?:where|from|returning|on\s+conflict)\b|;/i.exec(rest);
    const cols = splitTopLevelCommas(end === null ? rest : rest.slice(0, end.index))
      .map((p) => /^("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s*=/.exec(p.trim()))
      .map((eq) => (eq === null ? undefined : normalizeSqlIdent(eq[1] ?? ''))).filter((c): c is string => c !== undefined);
    if (cols.length > 0) out.push({ table, columns: cols, source, line });
  }
  return out;
}

const extractFnCalls = (sql: string): string[] => [...stripSqlComments(sql).replace(/'(?:[^']|'')*'/g, "''")
  .replace(/\b(?:create\s+(?:or\s+replace\s+)?|drop\s+|alter\s+)(?:function|procedure)\s+(?:if\s+(?:not\s+)?exists\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?/gi, ' ')
  .replace(/\bexecute\s+(?:function|procedure)\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\.(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))?/gi, ' ')
  .matchAll(new RegExp(QIDENT + String.raw`\s*\(`, 'g'))].map((m) => normalizeSqlIdent(m[1] ?? '')).filter((n): n is string => n !== undefined);

function applyAlterTable(stmt: string, tables: Map<string, MutableTable>): void {
  const head = new RegExp(String.raw`^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?` + QIDENT + String.raw`\s+([\s\S]+)$`, 'i').exec(stmt);
  const tName = head === null ? undefined : normalizeSqlIdent(head[1] ?? ''); if (tName === undefined || head === null) return;
  const body = head[2] ?? '', rename = new RegExp(String.raw`^rename\s+to\s+` + QIDENT + '$', 'i').exec(body.trim());
  if (rename !== null) { const nx = normalizeSqlIdent(rename[1] ?? ''), cur = tables.get(tName); if (nx && cur) { tables.delete(tName); cur.name = nx; tables.set(nx, cur); } return; }
  const table = tables.get(tName); if (table === undefined) return;
  for (const raw of splitTopLevelCommas(body)) {
    const a = raw.trim();
    const add = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\s\S]+)$/i.exec(a);
    if (add !== null) { const c = parseColumnDef(add[1] ?? ''); if (c !== undefined) table.columns.set(c.name, c); continue; }
    const drop = /^drop\s+column\s+(?:if\s+exists\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)/i.exec(a);
    if (drop !== null) { const cn = normalizeSqlIdent(drop[1] ?? ''); if (cn !== undefined) table.columns.delete(cn); continue; }
    const rcol = /^rename\s+(?:column\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+to\s+("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)/i.exec(a);
    if (rcol !== null) { const f = normalizeSqlIdent(rcol[1] ?? ''), t = normalizeSqlIdent(rcol[2] ?? ''), ex = f ? table.columns.get(f) : undefined; if (f && t && ex) { table.columns.delete(f); table.columns.set(t, { ...ex, name: t }); } continue; }
    const alt = /^alter\s+(?:column\s+)?("(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+([\s\S]+)$/i.exec(a);
    const cn = alt === null ? undefined : normalizeSqlIdent(alt[1] ?? ''), ex = cn ? table.columns.get(cn) : undefined;
    if (alt !== null && ex !== undefined) {
      const mod = alt[2] ?? '', nn = /\bset\s+not\s+null\b/i.test(mod) ? true : /\bdrop\s+not\s+null\b/i.test(mod) ? false : ex.notNull;
      const hd = /\bset\s+default\b/i.test(mod) ? true : /\bdrop\s+default\b/i.test(mod) ? false : ex.hasDefault;
      table.columns.set(ex.name, { name: ex.name, notNull: nn, hasDefault: hd, requiredOnInsert: nn && !hd });
    }
  }
}

export function parseSqlSchema(files: readonly { readonly path: string; readonly content: string }[]): ParsedSqlSchema {
  const tables = new Map<string, MutableTable>(), views = new Map<string, ParsedView>(), functions = new Map<string, ParsedSqlFunction>(), triggers: ParsedTrigger[] = [];
  for (const file of [...files].toSorted((a, b) => a.path.localeCompare(b.path))) {
    for (const stmt of splitSqlStatements(file.content)) {
      const tbl = CREATE_TABLE.exec(stmt), vw = CREATE_VIEW.exec(stmt), fn = CREATE_FN.exec(stmt), tr = CREATE_TRIG.exec(stmt), dr = DROP_OBJ.exec(stmt);
      if (tbl !== null) {
        const n = normalizeSqlIdent(tbl[1] ?? ''); if (n === undefined) continue;
        const open = stmt.indexOf('(', tbl[0].length - 1), close = findMatchingParen(stmt, open), columns = new Map<string, ParsedColumn>();
        if (close > open) for (const part of splitTopLevelCommas(stmt.slice(open + 1, close))) { const col = parseColumnDef(part); if (col !== undefined) columns.set(col.name, col); }
        tables.set(n, { name: n, definedIn: file.path, columns });
      } else if (/^alter\s+table\b/i.test(stmt)) applyAlterTable(stmt, tables);
      else if (vw !== null) { const n = normalizeSqlIdent(vw[1] ?? ''); if (n !== undefined) views.set(n, { name: n, definedIn: file.path, readsTables: extractReadTables(vw[2] ?? '') }); }
      else if (fn !== null) {
        const n = normalizeSqlIdent(fn[1] ?? ''), body = extractFunctionBody(stmt);
        if (n !== undefined && body !== undefined) {
          const writes = new Set<string>(), reads = new Set<string>(), inserts: ParsedInsert[] = [], updates: ParsedUpdate[] = [];
          for (const s of splitSqlStatements(body)) { for (const w of extractWriteTables(s)) writes.add(w); for (const r of extractReadTables(s)) reads.add(r); inserts.push(...extractInserts(s, `${file.path}#${n}`, 1)); updates.push(...extractUpdates(s, `${file.path}#${n}`, 1)); }
          functions.set(n, { name: n, definedIn: file.path, writesTables: dedupeSorted(writes), readsTables: dedupeSorted(reads), inserts, updates });
        }
      } else if (tr !== null) {
        const tn = normalizeSqlIdent(tr[1] ?? ''), tblN = normalizeSqlIdent(tr[2] ?? ''), fnN = normalizeSqlIdent(tr[3] ?? '');
        if (tn && tblN && fnN) triggers.push({ name: tn, table: tblN, functionName: fnN, definedIn: file.path });
      } else if (dr !== null) {
        const k = (dr[1] ?? '').toLowerCase(), n = normalizeSqlIdent(dr[2] ?? '');
        if (n !== undefined) { if (k === 'table') tables.delete(n); else if (k.includes('view')) views.delete(n); else functions.delete(n); }
      }
    }
  }
  return { tables, views, functions, triggers };
}

function scanDml(files: readonly { path: string; content: string }[]) {
  const reads = new Set<string>(), writes = new Set<string>(), calls = new Set<string>(), inserts: ParsedInsert[] = [], updates: ParsedUpdate[] = [];
  for (const f of files) {
    const chunks = f.path.endsWith('.sql') ? splitSqlStatements(f.content).map((text) => ({ text, line: 1 })) : extractSqlLiterals(f.content).filter((l) => SQL_HINT.test(l.text));
    for (const c of chunks) { for (const r of extractReadTables(c.text)) reads.add(r); for (const w of extractWriteTables(c.text)) writes.add(w); for (const fn of extractFnCalls(c.text)) calls.add(fn); inserts.push(...extractInserts(c.text, f.path, c.line)); updates.push(...extractUpdates(c.text, f.path, c.line)); }
  }
  return { reads, writes, calls, inserts, updates };
}

function checkColumnDrift(schema: ParsedSqlSchema, inserts: readonly ParsedInsert[], updates: readonly ParsedUpdate[], findings: SeamFinding[]): void {
  for (const ins of inserts) {
    const tbl = schema.tables.get(ins.table); if (tbl === undefined || tbl.columns.size === 0 || ins.hasDynamicColumnList || !ins.explicitColumns) continue;
    const provided = new Set(ins.columns);
    for (const col of ins.columns) if (!tbl.columns.has(col)) findings.push(seamFinding(GATE, 'column-drift', 'P0', `${ins.source}:${ins.line}`, `INSERT into "${ins.table}" names unknown column "${col}"`, { blocking: true }));
    for (const col of tbl.columns.values()) if (col.requiredOnInsert && !provided.has(col.name)) findings.push(seamFinding(GATE, 'column-drift', 'P0', `${ins.source}:${ins.line}`, `INSERT into "${ins.table}" omits NOT NULL column "${col.name}" without default`, { blocking: true }));
  }
  for (const upd of updates) {
    const tbl = schema.tables.get(upd.table); if (tbl === undefined || tbl.columns.size === 0) continue;
    for (const col of upd.columns) if (!tbl.columns.has(col)) findings.push(seamFinding(GATE, 'column-drift', 'P0', `${upd.source}:${upd.line}`, `UPDATE "${upd.table}" sets unknown column "${col}"`, { blocking: true }));
  }
}

export function checkSqlWriterCoverage(tree: SourceTree, config: SqlWriterCoverageConfig): SeamReport {
  const migrations: { path: string; content: string }[] = [], seeds: { path: string; content: string }[] = [], runtime: { path: string; content: string }[] = [];
  const seedGlobs = config.seedGlobs ?? [], testGlobs = config.testGlobs ?? [];
  for (const [raw, content] of tree) {
    const path = normalizeRelPath(raw);
    if (path.endsWith('.sql') && matchesAnyGlob(path, config.migrationGlobs)) migrations.push({ path, content });
    else if (seedGlobs.length > 0 && matchesAnyGlob(path, seedGlobs)) seeds.push({ path, content });
    else if (!isTestPath(path, testGlobs) && (config.runtimeGlobs?.length ? matchesAnyGlob(path, config.runtimeGlobs) : isSourcePath(path) || path.endsWith('.sql'))) runtime.push({ path, content });
  }
  if (config.migrationGlobs.length === 0 || migrations.length === 0) return seamReport(GATE, [], { migrations: 0, tables: 0, views: 0, functions: 0, triggers: 0 }, { inconclusive: true, summary: `INCONCLUSIVE ${GATE}: no migration files matched migrationGlobs` });
  const schema = parseSqlSchema(migrations);
  if (schema.tables.size === 0 && schema.views.size === 0) return seamReport(GATE, [], { migrations: migrations.length, tables: 0, views: 0, functions: schema.functions.size, triggers: schema.triggers.length }, { inconclusive: true, summary: `INCONCLUSIVE ${GATE}: zero tables or views parsed from migrations` });
  const normSet = (xs?: readonly string[]): Set<string> => new Set((xs ?? []).map((x) => normalizeSqlIdent(x) ?? x.toLowerCase()));
  const extTables = normSet(config.externalTables), seedOnly = normSet(config.seedOnlyTables), extFns = normSet(config.externalFunctions), writeOnly = normSet(config.writeOnlyTables);
  const rt = scanDml(runtime), sd = scanDml(seeds);
  const reachableFns = new Set<string>([...rt.calls, ...extFns].filter((n) => schema.functions.has(n)));
  const effWrites = new Set<string>(rt.writes), effReads = new Set<string>(rt.reads);
  for (let changed = true; changed; ) {
    changed = false;
    for (const tr of schema.triggers) if (effWrites.has(tr.table) && schema.functions.has(tr.functionName) && !reachableFns.has(tr.functionName)) { reachableFns.add(tr.functionName); changed = true; }
    for (const fnName of reachableFns) { const fn = schema.functions.get(fnName); if (fn === undefined) continue; for (const w of fn.writesTables) if (!effWrites.has(w)) { effWrites.add(w); changed = true; } for (const r of fn.readsTables) if (!effReads.has(r)) { effReads.add(r); changed = true; } }
  }
  for (const name of [...effReads]) { const vw = schema.views.get(name); if (vw !== undefined) for (const b of vw.readsTables) effReads.add(b); }
  const findings: SeamFinding[] = [];
  checkColumnDrift(schema, [...rt.inserts, ...sd.inserts, ...[...schema.functions.values()].flatMap((f) => f.inserts)], [...rt.updates, ...sd.updates, ...[...schema.functions.values()].flatMap((f) => f.updates)], findings);
  for (const fnName of dedupeSorted(schema.functions.keys())) {
    const fn = schema.functions.get(fnName);
    if (fn && fn.writesTables.length > 0 && !reachableFns.has(fnName) && !extFns.has(fnName)) findings.push(seamFinding(GATE, 'writer-function-uncalled', 'P1', fnName, `SQL writer function "${fnName}" writes [${fn.writesTables.join(', ')}] but is never called or triggered at runtime`, { evidence: fn.definedIn }));
  }
  for (const tName of dedupeSorted(schema.tables.keys())) {
    const t = schema.tables.get(tName); if (t === undefined) continue;
    const isRead = effReads.has(tName), hasRt = effWrites.has(tName), hasSd = sd.writes.has(tName);
    if (isRead && !hasRt) {
      if (extTables.has(tName) || (seedOnly.has(tName) && hasSd)) continue;
      findings.push(hasSd
        ? seamFinding(GATE, 'seed-only-is-declared', 'P1', tName, `table "${tName}" is read at runtime and written only by seeds; declare it in seedOnlyTables or add a runtime writer`, { evidence: t.definedIn })
        : seamFinding(GATE, 'phantom-table', 'P0', tName, `table "${tName}" is read at runtime with zero reachable writers (phantom table)`, { blocking: true, evidence: t.definedIn }));
    } else if (hasRt && !isRead && !writeOnly.has(tName)) findings.push(seamFinding(GATE, 'dead-write', 'P2', tName, `table "${tName}" is written at runtime but never read by runtime code or views`, { evidence: t.definedIn }));
  }
  return seamReport(GATE, findings, { migrations: migrations.length, tables: schema.tables.size, views: schema.views.size, functions: schema.functions.size, triggers: schema.triggers.length, runtimeFiles: runtime.length, seedFiles: seeds.length, reachableFunctions: reachableFns.size });
}

export const checkSqlWriterCoverageAt = (repoRoot: string, config: SqlWriterCoverageConfig): SeamReport =>
  checkSqlWriterCoverage(readSeamTree(repoRoot, { extensions: ['.sql', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] }), config);
