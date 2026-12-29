// SPDX-License-Identifier: MIT
// Personal data that lands in a log, and tables that keep people for ever.
import type { CheckResult, Finding, Repo, Source } from './source.ts';
import { closing, isShipped, parts } from './source.ts';

/** These have other meanings too (a network address, the phone a page is tried on), so in a log they count only as somebody's. */
const UNSURE = 'address|phone|passport|payroll';
const FIELD =
  'e_?mail|phone_?number|mobile_?number|ssn|social_security(?:_number)?|passport_?(?:number|no)|national_?id(?:_?number)?|dob|date_?of_?birth|birth_?date' +
  '|salary|bank_?account(?:_?(?:number|no))?|iban|id_?card(?:_?(?:number|no))?|tax_?id';
const COLUMN = new RegExp(String.raw`^(?:[a-z]+_)*(?:${FIELD}|${UNSURE}|e_?mail_address|address_line_?\d?)$`, 'i');
const NOT_COLUMN =
  /(?:^|_)(?:ip|mac|wallet|contract|remote|peer|from|to|reply_to|sender|support|noreply)_\w*$|_(?:id|hash|verified|count|enc|encrypted|token)$/i;
const PERSON =
  'users?|customers?|clients?|person|people|employees?|staff|members?|patients?|guests?|contacts?|leads?' +
  '|profiles?|payees?|accounts?|recipients?|applicants?|candidates?|tenants?|owners?|buyers?|drivers?';
const LOGS = /(?<![\w$])(?:console|(?:[\w$]+\.)*(?:logger|log|pino|winston))\s*\.\s*(?:log|trace|debug|info|warn|error|fatal|http|verbose)\s*\(/g;
const IN_LOG = new RegExp(
  String.raw`(?:(?<=[\w$\])]\s*\??\.\s*)(${FIELD})|(?<=\b(?:${PERSON}|shipping|billing|home)\s*\??\.\s*)(${UNSURE})` +
    String.raw`|(?<![\w$.])(${FIELD}))(?![\w$]|\s*[:(]|\s*\??\.\s*length)`,
  'gi',
);
const HIDDEN = new RegExp(
  String.raw`(?:mask|redact|hash|scrub|anonymi[sz]e|obfuscate|pseudonymi[sz]e|hmac|digest|truncate|fingerprint|Boolean` +
    String.raw`|typeof|last4|hide)\w*\s*\(\s*(?:[\w$]+\s*\??\.\s*)*$|!\s*(?:[\w$]+\s*\??\.\s*)*$` +
    String.raw`|\btypeof\s+(?:[\w$]+\s*\??\.\s*)*$`,
  'i',
);
const ASKED_ONLY = /^\s*(?:\?(?![.?])|&&|[!=]==?)/;

function logged(src: Source, add: (rule: string, at: number, message: string, fix: string) => void): number {
  let seen = 0;
  for (const m of src.code.matchAll(LOGS)) {
    const open = m.index + m[0].length - 1,
      close = closing(src.code, open),
      code = src.code.slice(open + 1, close);
    seen++;
    for (const f of code.matchAll(IN_LOG)) {
      const before = code.slice(0, f.index),
        after = code.slice(f.index + f[0].length);
      if (HIDDEN.test(before) || ASKED_ONLY.test(after)) continue;
      add(
        'pii-in-log',
        open + 1 + f.index,
        `\`${f[0]}\` goes into the log as it is, and logs are copied, kept and read by many`,
        'Log the number of the person, or a masked or hashed value.',
      );
      break;
    }
  }
  return seen;
}

interface Table {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly pii: string[];
  kept: boolean;
  readonly parents: string[];
}

const KEEPS = /\b(?:erased_?at|erasure_\w+|anonymi[sz]ed_?at|retention_?\w+|retain_until|purge_?(?:at|after)|delete_?after|expires_?at|expiresAt)\b/i;
const SAYS_KEEPS = /security-os:\s*(?:retention|erasure)\s+\S+/i;
const bare = (name: string): string =>
  name
    .replaceAll(/["'`[\]]/g, '')
    .split('.')
    .at(-1)
    ?.toLowerCase() ?? '';
const snake = (name: string): string => name.replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/** A table by its columns, whatever wrote it down. `body` is all that stands between its brackets. */
function table(file: string, line: number, name: string, columns: readonly string[], body: string): Table {
  const parents = [...body.matchAll(/\breferences\s+([\w."`]+)[^,;]*?\bon\s+delete\s+cascade/gi)]
    .map((m) => bare(m[1] ?? ''))
    .concat(
      [...body.matchAll(/\.references\(\s*\(\)\s*(?::\s*\w+\s*)?=>\s*(\w+)\.[^{}]*\{[^{}]*onDelete:\s*['"]cascade['"]/g)].map((m) =>
        snake(m[1] ?? ''),
      ),
    )
    .concat([...body.matchAll(/^\s*\w+\s+(\w+)\??\s+@relation\([^\n]*onDelete:\s*Cascade/gm)].map((m) => snake(m[1] ?? '')));
  return {
    name,
    file,
    line,
    pii: columns.map(snake).filter((c) => COLUMN.test(c) && !NOT_COLUMN.test(c)),
    kept: KEEPS.test(body) || SAYS_KEEPS.test(body),
    parents,
  };
}

const lineAt = (text: string, at: number): number => text.slice(0, at).split('\n').length;
/** Comments keep their place, except that what they say about retention is wanted. */
const sqlCode = (text: string): string =>
  text.replaceAll(/--[^\n]*|\/\*[^]*?\*\//g, (c) => (SAYS_KEEPS.test(c) ? c.replaceAll(/[(),;]/g, ' ') : c.replaceAll(/[^\n]/g, ' ')));

function inSql(file: string, text: string, tables: Map<string, Table>): void {
  const code = sqlCode(text);
  for (const m of code.matchAll(
    new RegExp(
      String.raw`\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?([\w."\x60[\]]+)\s*\(` +
        String.raw`|\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([\w."\x60[\]]+)\s+([^;]*)` +
        String.raw`|\bdrop\s+table\s+(?:if\s+exists\s+)?([\w."\x60[\]]+)` +
        String.raw`|\bcomment\s+on\s+table\s+([\w."\x60[\]]+)\s+is\s+([^;]*)`,
      'gi',
    ),
  )) {
    if (m[1] !== undefined) {
      const open = m.index + m[0].length - 1,
        { list, close } = parts(code, open),
        name = bare(m[1]);
      const columns = list.map((one) => bare(/^\S+/.exec(code.slice(one.from, one.to))?.[0] ?? ''));
      tables.set(name, table(file, lineAt(text, m.index), name, columns, code.slice(Math.max(0, code.lastIndexOf(';', m.index)), close)));
    } else if (m[2] !== undefined) {
      const name = bare(m[2]),
        known = tables.get(name),
        added = [...(m[3] ?? '').matchAll(/\badd\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?(["'`\w]+)/gi)].map((a) => bare(a[1] ?? ''));
      const more = table(file, lineAt(text, m.index), name, added, m[3] ?? '');
      tables.set(
        name,
        known ? { ...known, pii: [...known.pii, ...more.pii], kept: known.kept || more.kept, parents: [...known.parents, ...more.parents] } : more,
      );
    } else if (m[4] !== undefined) tables.delete(bare(m[4]));
    else if (/retention|erasure|erased/i.test(m[6] ?? '')) {
      const known = tables.get(bare(m[5] ?? ''));
      if (known) known.kept = true;
    }
  }
}

function inPrisma(file: string, text: string, tables: Map<string, Table>): void {
  for (const m of text.matchAll(/^\s*model\s+(\w+)\s*\{([^}]*)\}/gm)) {
    const body = m[2] ?? '',
      name = bare(/@@map\(\s*"([^"]+)"/.exec(body)?.[1] ?? snake(m[1] ?? ''));
    const columns = [...body.matchAll(/^\s*(\w+)\s+(?:String|Int|Decimal|DateTime|Json|BigInt|Float)\b/gm)].map((c) => c[1] ?? '');
    tables.set(name, table(file, lineAt(text, m.index), name, columns, body));
  }
}

/** Drizzle: `pgTable('users', { email: text('email') })`. SQL inside a program is read as SQL. */
function inCode(src: Source, tables: Map<string, Table>): void {
  for (const m of src.code.matchAll(/(?<![\w$])(?:pg|mysql|sqlite|sqliteCore|singlestore)Table\s*\(/g)) {
    const { list, close } = parts(src.code, m.index + m[0].length - 1),
      [first, columns] = list;
    if (!first || !columns || src.code[columns.from] !== '{') continue;
    const names = parts(src.code, columns.from).list.map((one) => /^['"]?([\w$]+)/.exec(src.said.slice(one.from, one.to))?.[1] ?? '');
    const name = bare(src.said.slice(first.from, first.to));
    tables.set(name, table(src.path, src.lineOf(m.index), name, names, src.text.slice(m.index, close)));
  }
}

const ERASES = new RegExp(
  String.raw`(?<![\w$])((?:\w*_)?(?:erase|erasure|anonymi[sz]e|forget|purge|scrub|gdpr)\w*|\w*(?:Erase|Erasure` +
    String.raw`|Anonymi[sz]e|Forget|Purge|Gdpr)\w*|delete(?:Personal|Subject|Customer` +
    String.raw`|User)Data\w*)\s*(?:[:=]\s*(?:async\s*)?(?:function\b)?\s*)?(?:<[^>(]*>)?\(`,
  'g',
);

const DB_ERASE = /\b(?:delete\s+from|update\s+[\w."]+\s+set|truncate\s+table)\b|\.(?:deleteMany|delete|destroy|update|updateMany|exec|execute|run|query)\s*\(/i;

/** The code that forgets somebody, all of it as one text: which tables it names decides which tables it covers. */
function erasers(all: Repo): string {
  const out: string[] = [];
  for (const src of all.sources(/eras|anonymi|forget|purge|scrub|gdpr|delete\w*Data/i)) {
    for (const m of src.code.matchAll(ERASES)) {
      const open = m.index + m[0].length - 1,
        close = closing(src.code, open),
        brace = /^[^;{]*(?:\{|=>)/.exec(src.code.slice(close + 1, close + 300));
      if (
        !brace ||
        !/\bfunction\b[^(]*\($|[:=]\s*(?:async\s*)?(?:function\b)?\s*(?:<[^>(]*>)?\($|^\w+\s*\($/.test(
          src.code.slice(Math.max(0, m.index - 30), open + 1).trimStart(),
        )
      )
        continue;
      const start = close + brace[0].length,
        end = src.code[start] === '{' ? closing(src.code, start) : src.code.indexOf('\n', start);
      const body = src.said.slice(start, end < 0 ? undefined : end);
      // Require an actual DB delete/anonymize mutation rather than in-memory cache.delete(customers.length).
      if (DB_ERASE.test(body) && !/\bcache\s*\.\s*delete\s*\(/i.test(body)) out.push(body);
    }
  }
  for (const file of all.files.filter((f) => f.endsWith('.sql') && isShipped(f))) {
    for (const m of sqlCode(all.text(file)).matchAll(
      /\bcreate\s+(?:or\s+replace\s+)?(?:function|procedure)\s+[\w.]*(?:erase|anonymi[sz]e|forget|purge|gdpr)\w*[^]*?(\$\w*\$)([^]*?)\1/gi,
    ))
      out.push(m[2] ?? '');
  }
  return out.join('\n');
}

export function checkPiiErasure(all: Repo): CheckResult {
  const findings: Finding[] = [],
    tables = new Map<string, Table>();
  let seen = 0;
  for (const file of all.files.filter(isShipped)) {
    if (file.endsWith('.sql')) inSql(file, all.text(file), tables);
    else if (file.endsWith('.prisma')) inPrisma(file, all.text(file), tables);
  }
  for (const src of all.sources(/(?:pg|mysql|sqlite|sqliteCore|singlestore)Table\s*\(/)) inCode(src, tables);
  for (const src of all.sources(new RegExp(`(?:${FIELD}|${UNSURE})`, 'i'))) {
    if (/\b(?:console|\w*log(?:ger)?|pino|winston)\s*\./i.test(src.code))
      seen += logged(src, (rule, at, message, fix) => {
        findings.push({ rule, file: src.path, line: src.lineOf(at), message, fix });
      });
  }
  const holding = [...tables.values()].filter((t) => t.pii.length > 0);
  if (holding.length > 0) {
    const forgets = erasers(all).toLowerCase(),
      done = new Set([...tables.values()].filter((t) => t.kept).map((t) => t.name));
    const names = (name: string): boolean => new RegExp(`(?<![a-z0-9])${name.replaceAll('_', '_?')}(?![a-z0-9])`).test(forgets);
    for (const t of tables.values()) if (names(t.name)) done.add(t.name);
    for (let before = -1; before !== done.size;) {
      // what hangs on a row that is erased goes with it
      before = done.size;
      for (const t of tables.values()) if (t.parents.some((p) => done.has(p) || done.has(`${p}s`))) done.add(t.name);
    }
    for (const t of holding) {
      seen++;
      if (done.has(t.name)) continue;
      findings.push({
        rule: 'pii-no-erasure',
        file: t.file,
        line: t.line,
        message: `the table \`${t.name}\` keeps ${[...new Set(t.pii)].join(', ')}, and nothing here ever erases it`,
        fix:
          'Give it an `expires_at` or `retention_until` that a job acts on, or write the function that forgets one' +
          ' person (`erasePerson`) and name this table in it.',
      });
    }
  }
  return { check: 'pii-erasure-wall', seen, findings };
}
