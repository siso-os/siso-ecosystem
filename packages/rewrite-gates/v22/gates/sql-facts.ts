// SQL fact extraction shared by schema-key-align-gate: declared tables, JSONB keys written per column, table
// references and JSONB key reads. Regex-based and order-aware (renames/drops apply in migration order).

export function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

/** `"public"."Users"` -> `users`; returns undefined for catalog/system names. */
function normName(raw: string): string | undefined {
  const parts = raw.replaceAll('"', '').toLowerCase().split('.');
  const schema = parts.length > 1 ? parts[0] : undefined;
  if (schema === 'pg_catalog' || schema === 'information_schema') return undefined;
  const name = parts[parts.length - 1] ?? '';
  if (name === '' || name.startsWith('pg_') || name.startsWith('$')) return undefined;
  return name;
}

export interface TableEvent {
  readonly kind: 'create' | 'drop' | 'rename';
  readonly name: string;
  readonly to: string;
}

const QNAME = String.raw`((?:"[^"]+"|[\w$]+)(?:\.(?:"[^"]+"|[\w$]+))?)`;
const CREATE = new RegExp(
  String.raw`\bcreate\s+(?:or\s+replace\s+)?(?:(?:unlogged|temp|temporary|materialized)\s+)?(?:table|view)\s+(?:if\s+not\s+exists\s+)?` + QNAME, 'gi');
const RENAME = new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?` + QNAME + String.raw`\s+rename\s+to\s+` + QNAME, 'gi');
const DROP = /\bdrop\s+(?:table|view|materialized\s+view)\s+(?:if\s+exists\s+)?((?:"[^"]+"|[\w$]+)(?:\.(?:"[^"]+"|[\w$]+))?)/gi;

/** Table lifecycle events in text order. */
export function tableEvents(sql: string): TableEvent[] {
  const lower = sql.toLowerCase();
  const hasCreate = lower.includes('create');
  const hasRename = lower.includes('rename');
  const hasDrop = lower.includes('drop');
  if (!hasCreate && !hasRename && !hasDrop) return [];
  const events: { readonly at: number; readonly ev: TableEvent }[] = [];
  if (hasCreate) {
    for (const m of sql.matchAll(CREATE)) {
      const name = normName(m[1] ?? '');
      if (name !== undefined) events.push({ at: m.index, ev: { kind: 'create', name, to: name } });
    }
  }
  if (hasRename) {
    for (const m of sql.matchAll(RENAME)) {
      const name = normName(m[1] ?? '');
      const to = normName(m[2] ?? '');
      if (name !== undefined && to !== undefined) events.push({ at: m.index, ev: { kind: 'rename', name, to } });
    }
  }
  if (hasDrop) {
    for (const m of sql.matchAll(DROP)) {
      const name = normName(m[1] ?? '');
      if (name !== undefined) events.push({ at: m.index, ev: { kind: 'drop', name, to: name } });
    }
  }
  return events.length <= 1 ? events.map((e) => e.ev) : events.toSorted((a, b) => a.at - b.at).map((e) => e.ev);
}

function balanced(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

function addKey(into: Map<string, Set<string>>, column: string, key: string): void {
  const set = into.get(column) ?? new Set<string>();
  set.add(key);
  into.set(column, set);
}

const EMPTY_ALIASES: ReadonlySet<string> = new Set();
const ROWSET_FN = /\b(jsonb?_array_elements|jsonb?_each)\s*\(/gi;
const ROWSET_ALIAS = /^\s*(?:with\s+ordinality\s+)?(?:as\s+)?("[^"]+"|[\w$]+)(?:\s*\(([^)]*)\))?/i;
const ROWSET_SKIP_WORDS = new Set([
  'where', 'on', 'using', 'order', 'group', 'having', 'limit', 'offset', 'fetch',
  'join', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural', 'lateral',
  'union', 'intersect', 'except', 'for', 'window', 'values', 'returning', 'set',
  'and', 'or', 'end', 'else', 'when', 'then', 'from', 'select', 'into',
]);

function hasRowsetFn(lower: string): boolean {
  return lower.includes('jsonb_array_elements')
    || lower.includes('json_array_elements')
    || lower.includes('jsonb_each')
    || lower.includes('json_each');
}

/** Local element/value aliases introduced by JSON set-returning functions in the SQL string. */
export function jsonRowsetAliases(sql: string, lower = sql.toLowerCase()): ReadonlySet<string> {
  if (!hasRowsetFn(lower)) return EMPTY_ALIASES;
  const clean = sql.replace(/'(?:[^']|'')*'/g, "''");
  const aliases = new Set<string>();
  for (const m of clean.matchAll(ROWSET_FN)) {
    const fn = (m[1] ?? '').toLowerCase();
    const open = m.index + m[0].length - 1;
    const inner = balanced(clean, open);
    const close = open + 1 + inner.length;
    if (close >= clean.length || clean[close] !== ')') continue;
    const am = ROWSET_ALIAS.exec(clean.slice(close + 1));
    if (am === null) continue;
    const rawAlias = am[1] ?? '';
    const alias = normName(rawAlias);
    if (alias === undefined || (!rawAlias.startsWith('"') && ROWSET_SKIP_WORDS.has(alias))) continue;
    const colsRaw = am[2];
    if (colsRaw !== undefined) {
      const cols = colsRaw.split(',');
      const target = fn.endsWith('_each') ? cols[1] : cols[0];
      const colAlias = target !== undefined ? normName(target.trim()) : undefined;
      if (colAlias !== undefined) aliases.add(colAlias);
    } else {
      aliases.add(alias);
    }
  }
  return aliases;
}

const SET_PATH = /\bjsonb_set\s*\(\s*([\w."]+)\s*,\s*'\{([^}]*)\}'/gi;
const BUILD = /([\w"]+)\s*(?:=|\|\||\bdefault)\s*(?:[\w."]+\s*\|\|\s*)?jsonb_build_object\s*\(/gi;
const LITERAL = /([\w"]+)\s+(?:jsonb\s+)?(?:not\s+null\s+)?default\s+'(\{[^']*\})'/gi;

/** JSONB keys written per column (jsonb_set paths, jsonb_build_object, JSON defaults). Keys are first-level. */
export function jsonWrites(sql: string, into: Map<string, Set<string>>): void {
  const lower = sql.toLowerCase();
  const rowsetAliases = jsonRowsetAliases(sql, lower);
  if (lower.includes('jsonb_set')) {
    for (const m of sql.matchAll(SET_PATH)) {
      const col = normName(m[1] ?? '');
      const first = (m[2] ?? '').split(',')[0]?.trim().replaceAll('"', '');
      if (col !== undefined && !rowsetAliases.has(col) && first !== undefined && first !== '') addKey(into, col, first);
    }
  }
  if (lower.includes('jsonb_build_object')) {
    for (const m of sql.matchAll(BUILD)) {
      const col = normName(m[1] ?? '');
      if (col === undefined || rowsetAliases.has(col)) continue;
      const args = balanced(sql, m.index + m[0].length - 1);
      for (const k of args.matchAll(/'([\w-]+)'\s*,/g)) addKey(into, col, k[1] ?? '');
    }
  }
  if (lower.includes('default')) {
    for (const m of sql.matchAll(LITERAL)) {
      const col = normName(m[1] ?? '');
      if (col === undefined) continue;
      for (const k of (m[2] ?? '').matchAll(/"([\w-]+)"\s*:/g)) addKey(into, col, k[1] ?? '');
    }
  }
}

const SKIP_WORDS = new Set(['set', 'select', 'lateral', 'only', 'values', 'skip', 'nowait', 'of', 'x', 'unnest']);
const EXPR_FROM_FN = /\b(?:extract|substring|trim|overlay)\s*\(/gi;
const TABLE_REF = new RegExp(
  String.raw`\b(from|join|update|(?:insert|merge)\s+into|into\s+(?:(?:temp|temporary|unlogged)\s+)?table)\s+(?:only\s+)?`
  + QNAME
  + String.raw`(\s*\()?`,
  'gi',
);

/** Neutralizes depth-1 `FROM` inside EXTRACT/SUBSTRING/TRIM/OVERLAY while preserving nested subqueries. */
function stripExprFromKeywords(sql: string): string {
  const lower = sql.toLowerCase();
  if (!lower.includes('extract') && !lower.includes('substring') && !lower.includes('trim') && !lower.includes('overlay')) {
    return sql;
  }
  const chars = sql.split('');
  for (const m of sql.matchAll(EXPR_FROM_FN)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    for (let i = open; i < sql.length; i += 1) {
      const ch = sql[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      } else if (
        depth === 1
        && (ch === 'f' || ch === 'F')
        && /^from\b/i.test(sql.slice(i, i + 5))
        && (i === 0 || !/[\w$"]/.test(sql[i - 1] ?? ''))
      ) {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        chars[i + 2] = ' ';
        chars[i + 3] = ' ';
      }
    }
  }
  return chars.join('');
}

/** Table names a DML/query string reads or writes, minus CTE names, expression FROM clauses, PL/pgSQL INTO targets, functions and subqueries. */
export function tableRefs(sql: string): string[] {
  const lower = sql.toLowerCase();
  if (!lower.includes('from') && !lower.includes('join') && !lower.includes('into') && !lower.includes('update')) return [];
  const clean = stripExprFromKeywords(
    sql
      .replace(/'(?:[^']|'')*'/g, "''")
      .replace(/\bis\s+(?:not\s+)?distinct\s+from\b/gi, ' = '),
  )
    .replace(/\bfor\s+(?:no\s+key\s+)?(?:update|share)\b/gi, ' ')
    .replace(/\bdo\s+update\b/gi, ' ');
  const ctes = new Set<string>();
  for (const m of clean.matchAll(/(?:\bwith(?:\s+recursive)?|,)\s+([\w"]+)\s*(?:\([^)]*\)\s*)?as\s*(?:not\s+)?(?:materialized\s*)?\(/gi)) {
    const n = normName(m[1] ?? '');
    if (n !== undefined) ctes.add(n);
  }
  const out: string[] = [];
  for (const m of clean.matchAll(TABLE_REF)) {
    const kw = (m[1] ?? '').toLowerCase();
    if (m[3] !== undefined && (kw === 'from' || kw === 'join')) continue;
    const n = normName(m[2] ?? '');
    if (n === undefined || ctes.has(n) || SKIP_WORDS.has(n) || /^\d/.test(n)) continue;
    out.push(n);
  }
  return out;
}

export interface JsonRead {
  readonly column: string;
  readonly key: string;
}

export function jsonReads(sql: string): JsonRead[] {
  if (!sql.includes('->')) return [];
  const rowsetAliases = jsonRowsetAliases(sql);
  const out: JsonRead[] = [];
  for (const m of sql.matchAll(/([\w."]+)\s*->>?\s*'([\w-]+)'/g)) {
    const col = normName(m[1] ?? '');
    if (col !== undefined && !rowsetAliases.has(col)) out.push({ column: col, key: m[2] ?? '' });
  }
  return out;
}

const STATEMENT = new RegExp(String.raw`(?:^|;)\s*(?:with\s+(?:recursive\s+)?[\w"]+\s+as\b|select\b[\s\S]*\bfrom\b|insert\s+into\b|`
  + String.raw`update\s+(?:only\s+)?[\w."$]+\s+(?:as\s+)?(?:\w+\s+)?set\b|delete\s+from\b|merge\s+into\b)`, 'i');
const JSON_READ_HINT = /\w\s*->>?\s*'/;

/** A DML/query statement (not prose that happens to start with "Delete" or "Update"), or a JSONB read. */
export function looksLikeSql(text: string): boolean {
  if (text.length < 5) return false;
  return STATEMENT.test(text) || JSON_READ_HINT.test(text);
}
