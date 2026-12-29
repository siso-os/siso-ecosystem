// The right to erasure, checked as a contract: every store that holds personal data says how one person's data leaves it
// and by when, the handler it names really touches it, and a run is proven only by a zero count from every store.
import { lexSql } from '../scan/index.ts';
import { finder, oneOf, optionalStrings, readConfig, rows } from './finding.ts';
import type { Finding, SourceFile } from './finding.ts';
import { mentions, readSource } from './source.ts';

export type ErasureMethod = 'delete' | 'tombstone' | 'crypto-shred' | 'none';
export interface DataStore {
  readonly name: string;
  readonly kind: 'table' | 'log' | 'backup';
  /** Columns or fields holding personal data; empty means it holds none. */
  readonly piiFields: readonly string[];
  readonly method: ErasureMethod;
  /** `path#function` of the code that erases one person. */
  readonly handler: string;
  /** The fields a tombstone overwrites. */
  readonly clears: readonly string[];
  /** Days until a row expires by itself; 0 means it is kept until it is erased. */
  readonly retentionDays: number;
  /** For crypto-shred: the store that holds the keys, and whether each person has their own. */
  readonly keyStore: string;
  readonly keyScope: 'person' | 'shared';
  /** For a backup: the stores copied into it. */
  readonly covers: readonly string[];
}
export interface ErasureManifest {
  readonly deadlineDays: number;
  readonly stores: readonly DataStore[];
}

const NAME = /^[\w$.:/-]{1,200}$/,
  HANDLER = /^[\w@./-]+#[\w$]+$/,
  MAX_DAYS = 36_500;
const find = finder('Declare a handler that erases one person, and a retention limit.');

export function parseErasureManifest(raw: unknown): { readonly value: ErasureManifest; readonly findings: readonly Finding[] } {
  const keys = ['name', 'kind', 'piiFields', 'method', 'handler', 'clears', 'retentionDays', 'keyStore', 'keyScope', 'covers'];
  const read = readConfig(raw, 'erasure/config', ['deadlineDays', 'stores'], (s, o): ErasureManifest => ({
    deadlineDays: s.int(o, 'deadlineDays', '', 1, 365, 30),
    stores: rows(s, o, 'stores', keys, (r, at): DataStore => ({
      name: s.str(r, 'name', at, NAME),
      kind: oneOf(s, r, 'kind', at, ['table', 'log', 'backup']),
      piiFields: optionalStrings(s, r, 'piiFields', at, NAME),
      method: r['method'] === undefined ? 'none' : oneOf(s, r, 'method', at, ['none', 'delete', 'tombstone', 'crypto-shred']),
      handler: s.str(r, 'handler', at, HANDLER, ''),
      clears: optionalStrings(s, r, 'clears', at, NAME),
      // Left out is not the same as "kept until erased": -1 is reported below.
      retentionDays: s.int(r, 'retentionDays', at, 0, MAX_DAYS, -1),
      keyStore: s.str(r, 'keyStore', at, NAME, ''),
      keyScope: r['keyScope'] === undefined ? 'shared' : oneOf(s, r, 'keyScope', at, ['person', 'shared']),
      covers: optionalStrings(s, r, 'covers', at, NAME),
    })),
  }));
  const names = read.value.stores.map((r) => r.name),
    twice = names.filter((n, i) => names.indexOf(n) !== i);
  const extra = twice.map((n) =>
    find('erasure/config', `stores.${n}`, `${n} is declared twice, so one entry would hide the other`, 'Keep one entry per store.'),
  );
  if (names.length === 0 && read.findings.length === 0)
    extra.push(
      find('erasure/config', 'stores', 'no store is declared, so nothing would be checked', 'List every table, log sink and backup.'),
    );
  return { value: read.value, findings: [...read.findings, ...extra] };
}

/** True when the store is emptied of old rows by itself within the deadline. */
const expiresInTime = (m: ErasureManifest, s: DataStore): boolean => s.retentionDays > 0 && s.retentionDays <= m.deadlineDays;

/** Every store holding personal data, counting a backup or key store that holds it only through another store. */
function holders(m: ErasureManifest): DataStore[] {
  const pii = new Set(m.stores.filter((s) => s.piiFields.length > 0).map((s) => s.name));
  // A backup of a backup holds the data too, so go round until nothing is added.
  for (let before = -1; before !== pii.size;) {
    before = pii.size;
    for (const s of m.stores) if (s.covers.some((c) => pii.has(c))) pii.add(s.name);
  }
  return m.stores.filter((s) => pii.has(s.name));
}

/** True when everything a backup copied was sealed with per-person keys, so destroying the key erases the copy too. */
const shredCovers = (m: ErasureManifest, backup: DataStore): boolean =>
  backup.covers.length > 0 &&
  backup.piiFields.length === 0 &&
  backup.covers.every((name) => {
    const s = m.stores.find((x) => x.name === name);
    return s !== undefined && (s.method === 'crypto-shred' || (s.piiFields.length === 0 && s.covers.length === 0));
  });

export function checkErasure(m: ErasureManifest): Finding[] {
  const out: Finding[] = [],
    byName = new Map(m.stores.map((s) => [s.name, s]));
  for (const s of m.stores) {
    for (const c of s.covers)
      if (!byName.has(c))
        out.push(find('erasure/unknown-store', `stores.${s.name}`, `it copies ${c}, which is not declared`, `Declare ${c}.`));
  }
  for (const s of holders(m)) {
    const at = `stores.${s.name}`,
      passive = s.kind !== 'table' && (expiresInTime(m, s) || shredCovers(m, s));
    if (s.method === 'none' && !passive) {
      out.push(
        s.kind !== 'table' && s.retentionDays > 0
          ? find(
              'erasure/outlives-deadline',
              at,
              `it keeps personal data ${s.retentionDays} days, past the ${m.deadlineDays}-day deadline, with no way to erase one person`,
              'Shorten its retention, add a handler, or seal what goes into it with a key per person.',
            )
          : find('erasure/orphan-store', at, `this ${s.kind} holds personal data and nothing erases it`),
      );
    }
    if (s.method !== 'none' && s.handler === '')
      out.push(find('erasure/no-handler', at, `it says ${s.method} but names no code that does it`, 'Name the handler as path#function.'));
    if (s.retentionDays === -1)
      out.push(
        find('erasure/no-retention', at, 'it has no retention limit', 'Set retentionDays, or 0 to say it is kept until it is erased.'),
      );
    if (s.method === 'tombstone') {
      const kept = s.piiFields.filter((f) => !s.clears.includes(f));
      if (kept.length > 0)
        out.push(
          find(
            'erasure/tombstone-keeps-data',
            at,
            `its tombstone leaves ${kept.join(', ')} in place`,
            'Overwrite every personal field and list it in clears.',
          ),
        );
    }
    if (s.method === 'crypto-shred') out.push(...checkShred(m, s));
  }
  return out;
}

function checkShred(m: ErasureManifest, s: DataStore): Finding[] {
  const at = `stores.${s.name}`,
    out: Finding[] = [];
  if (s.keyScope !== 'person')
    out.push(
      find(
        'erasure/shared-key',
        at,
        'its key is shared, so destroying it would erase everyone, and keeping it erases no one',
        "Seal each person's data with a key of their own.",
      ),
    );
  if (!m.stores.some((x) => x.name === s.keyStore))
    return [
      ...out,
      find('erasure/no-key-store', at, 'its key store is not declared', 'Declare the store that holds the keys and name it in keyStore.'),
    ];
  if (s.keyStore === s.name)
    out.push(
      find('erasure/key-beside-data', at, 'its keys sit in the same store as the data they seal', 'Keep the keys in a store of their own.'),
    );
  for (const b of m.stores) {
    if (b.covers.includes(s.keyStore) && !expiresInTime(m, b))
      out.push(
        find(
          'erasure/key-survives-in-backup',
          at,
          `backup ${b.name} keeps a copy of its keys past the deadline`,
          'Leave the key store out of backups, or expire them within the deadline.',
        ),
      );
  }
  return out;
}

const PII_COLUMNS =
  'email phone mobile full_name first_name last_name surname birth_date birthdate date_of_birth dob national_id passport passport_no passport_number' +
  ' ssn tax_id iban bank_account salary home_address street_address ip_address';
/** True for a personal-looking column, on its own or after a prefix: `email`, `work_email`. */
const looksPersonal = (column: string): boolean => PII_COLUMNS.split(' ').some((name) => column === name || column.endsWith(`_${name}`));
const plain = (name: string): string =>
  name
    .replaceAll('"', '')
    .toLowerCase()
    .replace(/^public\./, '');

/** Personal-looking columns by table, read from CREATE TABLE and ALTER TABLE ... ADD COLUMN. */
function piiColumns(sql: string): ReadonlyMap<string, readonly string[]> {
  const { code } = lexSql(sql),
    out = new Map<string, string[]>();
  const add = (table: string, column: string | undefined): void => {
    const c = plain(column ?? ''),
      t = plain(table);
    if (looksPersonal(c)) out.set(t, [...new Set([...(out.get(t) ?? []), c])]);
  };
  for (const m of code.matchAll(/\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?([\w."]+)\s*\(/gi)) {
    let depth = 1,
      from = m.index + m[0].length;
    for (let i = from; i < code.length && depth > 0; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')') depth--;
      if (depth === 0 || (depth === 1 && code[i] === ',')) {
        add(m[1] ?? '', /^\s*([\w"]+)\s/.exec(code.slice(from, i))?.[1]);
        from = i + 1;
      }
    }
  }
  for (const m of code.matchAll(/\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([\w."]+)([^;]*)/gi)) {
    for (const c of (m[2] ?? '').matchAll(/\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\w"]+)\s/gi)) add(m[1] ?? '', c[1]);
  }
  return out;
}

/** Compares the schema with the manifest, so a table nobody declared cannot pass by silence. */
export function checkSchema(m: ErasureManifest, sql: readonly SourceFile[]): Finding[] {
  const out: Finding[] = [];
  for (const file of sql) {
    for (const [table, columns] of piiColumns(file.text)) {
      const store = m.stores.find((s) => s.kind === 'table' && plain(s.name) === table);
      const missing = store === undefined ? columns : columns.filter((c) => !store.piiFields.map(plain).includes(c));
      if (missing.length === 0) continue;
      out.push(
        store === undefined
          ? find(
              'erasure/undeclared-table',
              `${file.path}:${table}`,
              `it holds ${missing.join(', ')} and is not in the manifest`,
              'Declare the table with its erasure handler and retention.',
            )
          : find(
              'erasure/undeclared-column',
              `${file.path}:${table}`,
              `${missing.join(', ')} is not listed in its piiFields`,
              'List the column, and make sure the handler clears it.',
            ),
      );
    }
  }
  return out;
}

/** Checks that each named handler exists and touches its store. Files are matched by the path in `handler`. */
export function checkHandlers(m: ErasureManifest, files: readonly SourceFile[]): Finding[] {
  const out: Finding[] = [];
  for (const s of holders(m)) {
    if (s.method === 'none' || s.handler === '') continue;
    const [path = '', name = ''] = s.handler.split('#'),
      at = `stores.${s.name}`,
      file = files.find((f) => f.path === path);
    if (file === undefined) {
      out.push(find('erasure/handler-not-found', at, `${path} is not among the files read`, 'Correct the path, or pass that file.'));
      continue;
    }
    const source = readSource(path, file.text);
    const declared = [...source.code.matchAll(/(?<![\w$.])(?:function\s*\*?\s*|const\s+)([\w$]+)/g)].find((d) => d[1] === name);
    const body =
      declared === undefined
        ? undefined
        : source.functions.filter((r) => r.start > declared.index).toSorted((a, b) => a.start - b.start)[0];
    if (body === undefined) {
      out.push(find('erasure/handler-not-found', at, `${path} has no function ${name}`, 'Correct the name.'));
      continue;
    }
    const text = source.text.slice(body.start, body.end),
      target = s.method === 'crypto-shred' ? s.keyStore : s.name;
    const verb = s.method === 'tombstone' ? /\bupdate\b/i : /\b(?:delete|destroy|shred|drop|truncate|purge|erase)/i;
    if (!mentions(text, target) || !verb.test(text))
      out.push(
        find(
          'erasure/handler-misses-store',
          at,
          `${s.handler} does not ${s.method === 'tombstone' ? 'update' : 'delete from'} ${target}`,
          'Make the handler erase from this store, or name the one that does.',
        ),
      );
  }
  return out;
}

export interface ErasureProbe {
  readonly store: string;
  readonly remaining: number;
}

/** Proves one finished run: every store with personal data was counted after it, and every count is zero. */
export function proveErasure(m: ErasureManifest, probes: readonly ErasureProbe[]): Finding[] {
  const out: Finding[] = [];
  for (const s of holders(m)) {
    const own = probes.filter((p) => p.store === s.name),
      at = `probes.${s.name}`;
    // A store that only expires is proven by its retention limit, and may still hold the row today.
    if (own.length === 0) {
      if (s.method !== 'none' || s.kind === 'table')
        out.push(find('erasure/not-probed', at, 'nobody counted what is left in it', "Count this person's rows after the run."));
      continue;
    }
    if (own.some((p) => !Number.isSafeInteger(p.remaining) || p.remaining < 0))
      out.push(find('erasure/bad-probe', at, 'its count is not a whole number', 'Return the number of rows left.'));
    else if (own.some((p) => p.remaining > 0) && s.method !== 'none')
      out.push(find('erasure/data-remains', at, 'rows for this person are still there', 'Fix the handler and run it again.'));
  }
  return out;
}
