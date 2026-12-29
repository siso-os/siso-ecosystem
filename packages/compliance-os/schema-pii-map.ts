// Live schema-vs-PII inventory gate: extracts PII-bearing columns from SQL DDL, Drizzle, Prisma and TS schemas,
// then verifies every column against a declarative siso.pii-inventory/1 manifest and versioned residency rulepacks.
import { lexSql } from '../scan/index.ts';
import { lexJs } from '../scan/scan.api.ts';
import { finder, oneOf, optionalStrings, readConfig, rows } from './finding.ts';
import type { Finding, SourceFile } from './finding.ts';

export const PII_INVENTORY_SCHEMA = 'siso.pii-inventory/1';

export const PII_COLUMN_TOKENS = [
  'email',
  'phone',
  'mobile',
  'address',
  'dob',
  'birth_date',
  'national_id',
  'cccd',
  'cmnd',
  'passport',
  'tax_id',
  'mst',
  'ssn',
  'iban',
  'bank_account',
  'salary',
  'payroll',
  'ip_address',
  'full_name',
] as const;

const EXTRA_PII_ALIASES = new Set([
  'birthdate',
  'date_of_birth',
  'passport_no',
  'passport_number',
  'first_name',
  'last_name',
  'surname',
  'street_address',
  'home_address',
]);

const SENSITIVE_TOKENS = new Set([
  'dob',
  'birth_date',
  'birthdate',
  'date_of_birth',
  'national_id',
  'cccd',
  'cmnd',
  'passport',
  'passport_no',
  'passport_number',
  'tax_id',
  'mst',
  'ssn',
  'iban',
  'bank_account',
  'salary',
  'payroll',
]);

export type PiiClassification = 'personal' | 'sensitive' | 'financial' | 'government_id' | 'biometric' | 'health';
export type LegalBasis = 'consent' | 'contract' | 'legal_obligation' | 'vital_interest' | 'public_task' | 'legitimate_interest';
export type ErasureStrategy = 'delete' | 'anonymize' | 'crypto_shred';
export type TransferMechanism = 'local' | 'adequacy' | 'scc' | 'bcr' | 'regulator_approval' | 'none';
export type ResidencyRegimeId = 'VN-LAW-91-2025' | 'VN-DECREE-13-2023' | 'EU-GDPR' | 'UK-GDPR';

export interface ResidencyRulepack {
  readonly id: ResidencyRegimeId;
  readonly homePrefixes: readonly string[];
  readonly localOnlyClassifications: readonly PiiClassification[];
  readonly allowedTransfers: readonly TransferMechanism[];
}

/** Versioned legal residency rulepacks. Engineering compliance checks only, not legal advice. */
export const RESIDENCY_RULEPACKS: Readonly<Record<ResidencyRegimeId, ResidencyRulepack>> = {
  'VN-LAW-91-2025': {
    id: 'VN-LAW-91-2025',
    homePrefixes: ['vn', 'local'],
    localOnlyClassifications: ['sensitive', 'government_id', 'financial', 'biometric', 'health'],
    allowedTransfers: ['local', 'regulator_approval'],
  },
  'VN-DECREE-13-2023': {
    id: 'VN-DECREE-13-2023',
    homePrefixes: ['vn', 'local'],
    localOnlyClassifications: ['sensitive', 'government_id', 'financial', 'biometric', 'health'],
    allowedTransfers: ['local', 'regulator_approval'],
  },
  'EU-GDPR': {
    id: 'EU-GDPR',
    homePrefixes: ['eu', 'eea', 'local'],
    localOnlyClassifications: [],
    allowedTransfers: ['local', 'adequacy', 'scc', 'bcr'],
  },
  'UK-GDPR': {
    id: 'UK-GDPR',
    homePrefixes: ['uk', 'gb', 'local'],
    localOnlyClassifications: [],
    allowedTransfers: ['local', 'adequacy', 'scc', 'bcr'],
  },
};

export interface PiiInventoryEntry {
  readonly table: string;
  readonly column: string;
  readonly classification: PiiClassification;
  readonly legalBasis: LegalBasis;
  readonly retentionDays: number;
  readonly residencyRegimes: readonly ResidencyRegimeId[];
  readonly erasureStrategy: ErasureStrategy | '';
  readonly storageRegion?: string;
  readonly transferMechanism?: TransferMechanism;
}

export interface PiiInventoryManifest {
  readonly schema: typeof PII_INVENTORY_SCHEMA;
  readonly storageRegion?: string;
  readonly transferMechanism: TransferMechanism;
  readonly entries: readonly PiiInventoryEntry[];
}

export interface SchemaColumn {
  readonly name: string;
  readonly normalized: string;
  readonly pii: boolean;
}

export interface SchemaTable {
  readonly file: string;
  readonly table: string;
  readonly normalized: string;
  readonly format: 'sql' | 'drizzle' | 'prisma' | 'typescript';
  readonly columns: readonly SchemaColumn[];
}

const REGIME_IDS = ['VN-LAW-91-2025', 'VN-DECREE-13-2023', 'EU-GDPR', 'UK-GDPR'] as const;
const CLASSIFICATIONS = ['personal', 'sensitive', 'financial', 'government_id', 'biometric', 'health'] as const;
const LEGAL_BASES = ['consent', 'contract', 'legal_obligation', 'vital_interest', 'public_task', 'legitimate_interest'] as const;
const ERASURE_STRATEGIES = ['delete', 'anonymize', 'crypto_shred'] as const;
const TRANSFER_MECHANISMS = ['local', 'adequacy', 'scc', 'bcr', 'regulator_approval', 'none'] as const;
const IDENT = /^[a-zA-Z0-9_$.-]{1,128}$/;
const REGION = /^[a-z0-9-]{2,40}$/;
const REGIME_RE = /^(?:VN-LAW-91-2025|VN-DECREE-13-2023|EU-GDPR|UK-GDPR)$/;
const SQL_KEYWORDS = new Set(['primary', 'foreign', 'unique', 'check', 'constraint', 'index', 'key', 'exclude', 'like', 'references']);
const PRISMA_SCALARS = new Set(['String', 'Int', 'BigInt', 'Float', 'Decimal', 'Boolean', 'DateTime', 'Json', 'Bytes']);
const TS_SCHEMA_FILE = /(?:schema|models?|entities|tables?)\.[cm]?[jt]s$/i;
const TS_SCHEMA_NAME = /(?:Table|Schema|Row|Record|Entity|Model)$/;
const find = finder('Update the siso.pii-inventory/1 manifest or schema so every PII column is governed.');

const isRegimeId = (v: string): v is ResidencyRegimeId => REGIME_RE.test(v);

/** Normalizes SQL/Drizzle/Prisma/TS identifiers to lower snake_case without schema prefix or quotes. */
export function normalizeIdentifier(raw: string): string {
  const unquoted = raw.replaceAll(/["'`]/g, '').replace(/^(?:public|dbo|main)\./i, '');
  return unquoted
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

const matchesTokenSet = (norm: string, tokens: readonly string[] | ReadonlySet<string>): boolean => {
  for (const tok of tokens) {
    if (norm === tok || norm.endsWith(`_${tok}`) || norm.startsWith(`${tok}_`)) return true;
  }
  return false;
};

/** True when a column name matches any canonical PII token (exact, prefix, suffix or camelCase). */
export function isPiiColumn(column: string): boolean {
  const norm = normalizeIdentifier(column);
  return matchesTokenSet(norm, PII_COLUMN_TOKENS) || matchesTokenSet(norm, EXTRA_PII_ALIASES);
}

const isSensitivePiiColumn = (column: string): boolean => matchesTokenSet(normalizeIdentifier(column), SENSITIVE_TOKENS);

const toColumn = (name: string): SchemaColumn => {
  const normalized = normalizeIdentifier(name);
  return { name, normalized, pii: isPiiColumn(name) };
};

const dedupeColumns = (cols: readonly SchemaColumn[]): SchemaColumn[] => {
  const seen = new Set<string>();
  const out: SchemaColumn[] = [];
  for (const c of cols) {
    if (c.normalized === '' || seen.has(c.normalized)) continue;
    seen.add(c.normalized);
    out.push(c);
  }
  return out;
};

function parseSqlTables(file: SourceFile): SchemaTable[] {
  const { code } = lexSql(file.text);
  const byTable = new Map<string, { raw: string; cols: SchemaColumn[] }>();
  const add = (rawTable: string, rawCol: string | undefined): void => {
    if (rawCol === undefined) return;
    const colNorm = normalizeIdentifier(rawCol);
    if (colNorm === '' || SQL_KEYWORDS.has(colNorm)) return;
    const tableNorm = normalizeIdentifier(rawTable);
    if (tableNorm === '') return;
    const bucket = byTable.get(tableNorm) ?? { raw: rawTable.replaceAll('"', ''), cols: [] };
    bucket.cols.push(toColumn(rawCol.replaceAll('"', '')));
    byTable.set(tableNorm, bucket);
  };

  for (const m of code.matchAll(/\bcreate\s+(?:(?:unlogged|temp|temporary)\s+)?table\s+(?:if\s+not\s+exists\s+)?([\w."`]+)\s*\(/gi)) {
    let depth = 1;
    let from = m.index + m[0].length;
    const rawTable = m[1] ?? '';
    for (let i = from; i < code.length && depth > 0; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') depth--;
      if (depth === 0 || (depth === 1 && code[i] === ',')) {
        const segment = code.slice(from, i);
        const col = /^\s*([\w"`]+)\s/.exec(segment)?.[1];
        add(rawTable, col);
        from = i + 1;
      }
    }
  }

  for (const m of code.matchAll(/\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([\w."`]+)([^;]*)/gi)) {
    const rawTable = m[1] ?? '';
    for (const c of (m[2] ?? '').matchAll(/\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\w"`]+)\s/gi)) {
      add(rawTable, c[1]);
    }
  }

  return [...byTable.entries()].map(([normalized, data]) => ({
    file: file.path,
    table: data.raw,
    normalized,
    format: 'sql',
    columns: dedupeColumns(data.cols),
  }));
}

function parsePrismaTables(file: SourceFile): SchemaTable[] {
  const clean = file.text.replaceAll(/\/\/[^\n]*/g, '');
  const out: SchemaTable[] = [];
  for (const m of clean.matchAll(/\bmodel\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g)) {
    const modelName = m[1] ?? '';
    const body = m[2] ?? '';
    const mappedTable = /@@map\(\s*"([^"]+)"\s*\)/.exec(body)?.[1] ?? modelName;
    const cols: SchemaColumn[] = [];
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim();
      if (line === '' || line.startsWith('@@') || line.includes('@relation')) continue;
      const field = /^([a-zA-Z_]\w*)\s+([A-Za-z_]\w*)(\[\])?/.exec(line);
      if (field === null) continue;
      const [, fieldName = '', fieldType = '', isList] = field;
      if (isList === '[]' || !PRISMA_SCALARS.has(fieldType)) continue;
      const mappedCol = /@map\(\s*"([^"]+)"\s*\)/.exec(line)?.[1] ?? fieldName;
      cols.push(toColumn(mappedCol));
    }
    if (cols.length > 0) {
      out.push({
        file: file.path,
        table: mappedTable,
        normalized: normalizeIdentifier(mappedTable),
        format: 'prisma',
        columns: dedupeColumns(cols),
      });
    }
  }
  return out;
}

function sliceBraceBlock(text: string, openIdx: number): string {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(openIdx + 1, i);
  }
  return '';
}

function parseDrizzleColumns(rawBody: string): SchemaColumn[] {
  const cols: SchemaColumn[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= rawBody.length; i++) {
    const c = rawBody[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (depth === 0 && (c === ',' || i === rawBody.length)) {
      const entry = rawBody.slice(start, i).trim();
      start = i + 1;
      const prop = /^([a-zA-Z_$][\w$]*)\s*:\s*([\s\S]+)$/.exec(entry);
      if (prop === null) continue;
      const [, propName = '', expr = ''] = prop;
      const sqlCol = /\(\s*['"`]([a-zA-Z_][\w-]*)['"`]/.exec(expr)?.[1];
      cols.push(toColumn(sqlCol ?? propName));
    }
  }
  return dedupeColumns(cols);
}

function parseTsAndDrizzleTables(file: SourceFile): SchemaTable[] {
  const lexed = lexJs(file.text, file.path.endsWith('.tsx'));
  let uncommented = file.text;
  for (let i = 0; i + 1 < lexed.comments.length; i += 2) {
    const s = lexed.comments[i] ?? 0;
    const e = lexed.comments[i + 1] ?? 0;
    uncommented = `${uncommented.slice(0, s)}${' '.repeat(e - s)}${uncommented.slice(e)}`;
  }

  const out: SchemaTable[] = [];
  const drizzleRe = /\b(?:pgTable|sqliteTable|mysqlTable|table)\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*\{/g;
  for (const m of uncommented.matchAll(drizzleRe)) {
    const tableName = m[1] ?? '';
    const openBrace = m.index + m[0].length - 1;
    const body = sliceBraceBlock(uncommented, openBrace);
    const cols = parseDrizzleColumns(body);
    if (cols.length > 0) {
      out.push({
        file: file.path,
        table: tableName,
        normalized: normalizeIdentifier(tableName),
        format: 'drizzle',
        columns: cols,
      });
    }
  }

  const tsFileEligible = TS_SCHEMA_FILE.test(file.path);
  const tsDeclRe = /\b(?:export\s+)?(?:interface\s+([A-Za-z_]\w*)\s*\{|type\s+([A-Za-z_]\w*)\s*=\s*\{)/g;
  for (const m of uncommented.matchAll(tsDeclRe)) {
    const typeName = m[1] ?? m[2] ?? '';
    if (!tsFileEligible && !TS_SCHEMA_NAME.test(typeName)) continue;
    const openBrace = m.index + m[0].length - 1;
    const body = sliceBraceBlock(uncommented, openBrace);
    const cols: SchemaColumn[] = [];
    for (const line of body.split(/[;\n]/)) {
      const prop = /^\s*(?:readonly\s+)?([a-zA-Z_]\w*)\??\s*:/.exec(line);
      if (prop?.[1] !== undefined) cols.push(toColumn(prop[1]));
    }
    if (cols.length > 0) {
      const stripped = typeName.replace(TS_SCHEMA_NAME, '') || typeName;
      out.push({
        file: file.path,
        table: stripped,
        normalized: normalizeIdentifier(stripped),
        format: 'typescript',
        columns: dedupeColumns(cols),
      });
    }
  }
  return out;
}

/** Extracts tables and columns across SQL DDL, Prisma, Drizzle, and TypeScript schema files. */
export function extractSchemaTables(files: readonly SourceFile[]): readonly SchemaTable[] {
  const tables: SchemaTable[] = [];
  for (const file of files) {
    if (file.path.endsWith('.sql')) tables.push(...parseSqlTables(file));
    else if (file.path.endsWith('.prisma')) tables.push(...parsePrismaTables(file));
    else if (/\.[cm]?[jt]sx?$/.test(file.path)) tables.push(...parseTsAndDrizzleTables(file));
  }
  return tables;
}

/** Parses and validates a siso.pii-inventory/1 manifest. Fails closed on unknown keys or bad schema. */
export function parsePiiInventory(raw: unknown): { readonly value: PiiInventoryManifest; readonly findings: readonly Finding[] } {
  const entryKeys = [
    'table',
    'column',
    'classification',
    'legalBasis',
    'retentionDays',
    'residencyRegimes',
    'erasureStrategy',
    'storageRegion',
    'transferMechanism',
  ] as const;

  const read = readConfig(
    raw,
    'pii-inventory/config',
    ['schema', 'storageRegion', 'transferMechanism', 'entries'],
    (s, o): PiiInventoryManifest => {
      const schemaVal = s.str(o, 'schema', '', /^siso\.pii-inventory\/1$/);
      const storageRegion = o['storageRegion'] === undefined ? undefined : s.str(o, 'storageRegion', '', REGION);
      const transferMechanism: TransferMechanism =
        o['transferMechanism'] === undefined ? 'none' : oneOf(s, o, 'transferMechanism', '', TRANSFER_MECHANISMS);

      const entries = rows(s, o, 'entries', entryKeys, (r, at): PiiInventoryEntry => {
        const rawRetention = r['retentionDays'];
        let retentionDays = -1;
        if (rawRetention !== undefined) {
          if (typeof rawRetention === 'number' && Number.isSafeInteger(rawRetention)) retentionDays = rawRetention;
          else s.problems.push(`${at}retentionDays: must be a whole number of days`);
        }

        const rawStrategy = r['erasureStrategy'];
        let erasureStrategy: ErasureStrategy | '' = '';
        if (typeof rawStrategy === 'string' && rawStrategy !== '') {
          const matched = ERASURE_STRATEGIES.find((k) => k === rawStrategy);
          if (matched !== undefined) erasureStrategy = matched;
          else if (rawStrategy !== 'none') s.problems.push(`${at}erasureStrategy: must be one of ${ERASURE_STRATEGIES.join(', ')}`);
        } else if (rawStrategy !== undefined && rawStrategy !== '') {
          s.problems.push(`${at}erasureStrategy: must be one of ${ERASURE_STRATEGIES.join(', ')}`);
        }

        const regimes = optionalStrings(s, r, 'residencyRegimes', at, REGIME_RE).filter(isRegimeId);
        const entryRegion = r['storageRegion'] === undefined ? undefined : s.str(r, 'storageRegion', at, REGION);
        const entryTransfer =
          r['transferMechanism'] === undefined ? undefined : oneOf(s, r, 'transferMechanism', at, TRANSFER_MECHANISMS);

        return {
          table: s.str(r, 'table', at, IDENT),
          column: s.str(r, 'column', at, IDENT),
          classification: oneOf(s, r, 'classification', at, CLASSIFICATIONS),
          legalBasis: oneOf(s, r, 'legalBasis', at, LEGAL_BASES),
          retentionDays,
          residencyRegimes: regimes,
          erasureStrategy,
          ...(entryRegion === undefined ? {} : { storageRegion: entryRegion }),
          ...(entryTransfer === undefined ? {} : { transferMechanism: entryTransfer }),
        };
      });

      return {
        schema: schemaVal === PII_INVENTORY_SCHEMA ? PII_INVENTORY_SCHEMA : PII_INVENTORY_SCHEMA,
        ...(storageRegion === undefined ? {} : { storageRegion }),
        transferMechanism,
        entries,
      };
    },
  );
  return read;
}

const isHomeRegion = (region: string, prefixes: readonly string[]): boolean => {
  const lower = region.toLowerCase();
  return prefixes.some((p) => lower === p || lower.startsWith(`${p}-`) || lower.startsWith(`${p}_`));
};

function checkResidency(manifest: PiiInventoryManifest, entry: PiiInventoryEntry, at: string): Finding[] {
  const out: Finding[] = [];
  const region = entry.storageRegion ?? manifest.storageRegion ?? '';
  const transfer = entry.transferMechanism ?? manifest.transferMechanism;

  for (const regimeId of entry.residencyRegimes) {
    const pack = RESIDENCY_RULEPACKS[regimeId];
    if (region === '') {
      out.push(
        find(
          'pii-inventory/residency-violation',
          at,
          `${entry.table}.${entry.column} declares ${regimeId} with no storageRegion`,
          `Set storageRegion to an in-country region (${pack.homePrefixes.join(', ')}) or valid transfer region.`,
        ),
      );
      continue;
    }
    if (isHomeRegion(region, pack.homePrefixes)) continue;

    const sensitive = pack.localOnlyClassifications.includes(entry.classification) || isSensitivePiiColumn(entry.column);
    if (pack.localOnlyClassifications.length > 0 && sensitive) {
      out.push(
        find(
          'pii-inventory/residency-violation',
          at,
          `${entry.table}.${entry.column} (${entry.classification}) stored in ${region} breaches ${regimeId} local residency`,
          `Keep sensitive personal data in an in-country region (${pack.homePrefixes.join(', ')}).`,
        ),
      );
      continue;
    }

    if (!pack.allowedTransfers.includes(transfer)) {
      out.push(
        find(
          'pii-inventory/residency-violation',
          at,
          `${entry.table}.${entry.column} stored in ${region} under ${regimeId} lacks an accepted transferMechanism (${transfer})`,
          `Store in ${pack.homePrefixes.join('/')} or set transferMechanism to one of: ${pack.allowedTransfers.join(', ')}.`,
        ),
      );
    }
  }
  return out;
}

/** Verifies extracted live schema tables/columns against a siso.pii-inventory/1 manifest. Fails closed on drift. */
export function auditSchemaPiiInventory(manifest: PiiInventoryManifest, files: readonly SourceFile[]): readonly Finding[] {
  const tables = extractSchemaTables(files);
  const out: Finding[] = [];

  if (tables.length === 0) {
    return [
      find(
        'pii-inventory/no-schema',
        'schema',
        'no SQL, Drizzle, Prisma, or TypeScript schema tables were found to check',
        'Pass schema files (--dir) containing CREATE TABLE, Drizzle, Prisma, or TS table definitions.',
      ),
    ];
  }

  // Merge columns across migrations/files for the same normalized table.
  const schemaIndex = new Map<string, { file: string; rawTable: string; cols: Map<string, SchemaColumn> }>();
  for (const t of tables) {
    const existing = schemaIndex.get(t.normalized) ?? { file: t.file, rawTable: t.table, cols: new Map<string, SchemaColumn>() };
    for (const c of t.columns) existing.cols.set(c.normalized, c);
    schemaIndex.set(t.normalized, existing);
  }

  const inventoryKeys = new Map<string, PiiInventoryEntry>();
  for (const [i, entry] of manifest.entries.entries()) {
    const at = `entries[${i}] (${entry.table}.${entry.column})`;
    const key = `${normalizeIdentifier(entry.table)}.${normalizeIdentifier(entry.column)}`;
    if (inventoryKeys.has(key)) {
      out.push(
        find(
          'pii-inventory/duplicate-entry',
          at,
          `${entry.table}.${entry.column} is declared more than once in the PII inventory`,
          'Keep one canonical inventory row per table.column.',
        ),
      );
      continue;
    }
    inventoryKeys.set(key, entry);

    const tbl = schemaIndex.get(normalizeIdentifier(entry.table));
    if (tbl === undefined || !tbl.cols.has(normalizeIdentifier(entry.column))) {
      out.push(
        find(
          'pii-inventory/stale-entry',
          at,
          `${entry.table}.${entry.column} is listed in inventory but absent from the live schema`,
          'Remove dropped tables/columns from the PII inventory or restore the missing schema file.',
        ),
      );
    }

    if (!Number.isSafeInteger(entry.retentionDays) || entry.retentionDays <= 0) {
      out.push(
        find(
          'pii-inventory/missing-retention',
          at,
          `${entry.table}.${entry.column} has no positive retentionDays ceiling (${entry.retentionDays})`,
          'Set retentionDays to a positive integer retention ceiling.',
        ),
      );
    }

    if (entry.erasureStrategy === '') {
      out.push(
        find(
          'pii-inventory/missing-erasure-strategy',
          at,
          `${entry.table}.${entry.column} has no valid erasureStrategy`,
          `Set erasureStrategy to one of: ${ERASURE_STRATEGIES.join(', ')}.`,
        ),
      );
    }

    out.push(...checkResidency(manifest, entry, at));
  }

  for (const [tableNorm, tbl] of schemaIndex.entries()) {
    for (const [colNorm, col] of tbl.cols.entries()) {
      if (!col.pii) continue;
      if (!inventoryKeys.has(`${tableNorm}.${colNorm}`)) {
        out.push(
          find(
            'pii-inventory/undeclared-column',
            `${tbl.file}:${tbl.rawTable}.${col.name}`,
            `PII column ${tbl.rawTable}.${col.name} exists in schema but is missing from siso.pii-inventory/1`,
            `Declare ${tbl.rawTable}.${col.name} with classification, legalBasis, retentionDays, residencyRegimes, and erasureStrategy.`,
          ),
        );
      }
    }
  }

  return out;
}

export const SUPPORTED_RESIDENCY_REGIMES: readonly ResidencyRegimeId[] = REGIME_IDS;
