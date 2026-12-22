// Mistakes we have already paid for, found in any repo's JavaScript, TypeScript and Postgres migrations. Nothing to install:
// the kit's own rules need its toolchain, and most repos do not carry the kit. Asked beforehand, agents did not look these
// up, and all of them made the same three (S19-038). So the code is read instead.
import { lexJs, lineAt, lineStarts } from '../scan/scan.api.ts';
import { lintMigration, statements } from './gates/migrations-forward.ts';

export interface Mistake {
  readonly rule: 'no-time-limit' | 'no-bound' | 'locks-the-table'; readonly file: string;
  /** First and last line of the call or statement, so a caller can keep to the lines a change touched. */
  readonly line: number; readonly end: number;
  readonly message: string; readonly fix: string;
}

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST = /(?:^|\/)(?:tests?|__tests__|fixtures|vendor|dist|node_modules)\/|\.(?:test|spec)\.[^/]+$|\.min\.js$/;
/** A line this long was written by a bundler, and nobody can fix it there. */
const BUNDLED = /[^\n]{2000}/;
const MIGRATION = /(?:^|\/)migrations\/(?:.*\/)?[^/]+\.sql$/;

/** The arguments of the call whose `(` is at `open`, split at the commas between them, and where its `)` is. */
function args(code: string, open: number): { readonly list: readonly string[]; readonly close: number } {
  const list: string[] = [];
  let depth = 0, from = open + 1;
  for (let i = open; i < code.length; i++) {
    const c = code[i] ?? '';
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if (depth === 0 || (depth === 1 && c === ',')) { list.push(code.slice(from, i).trim()); from = i + 1; }
    if (depth === 0) return { list: list.filter((a) => a !== ''), close: i };
  }
  return { list: [], close: code.length };
}

/** `fetch(url)`, or `fetch(url, { ... })` with no `signal` in it. An options variable or a spread may hold one, so it is left alone. */
function unlimited([, options, more]: readonly string[]): boolean {
  if (more !== undefined || options === undefined) return more === undefined;
  return options.startsWith('{') && !args(options, 0).list.some((one) => /^(?:signal\b|\.\.\.|\[)/.test(one));
}

/** `list.map(...)` where nothing says how long the list may be. Written out item by item, or cut to a number, it has a length. */
function unbounded(argument: string): boolean {
  const list = /^([^]*?)(?:\?\.|\.)\s*map\s*(?:<[^>()]*>)?\s*\(/.exec(argument)?.[1]?.trim();
  if (list === undefined || !/\b(?:fetch|request|axios|got|http\w*)\b\s*[.(]/.test(argument)) return false;
  return !(/^\[[^]*\]$/.test(list) && !list.includes('...')) && !/\.slice\(\s*0\s*,\s*\d+\s*\)$/.test(list);
}

function inCode(file: string, text: string): Mistake[] {
  const { code } = lexJs(text, file.endsWith('x')), starts = lineStarts(text), found: Mistake[] = [];
  const add = (rule: Mistake['rule'], from: number, to: number, message: string, fix: string): void => {
    found.push({ rule, file, line: lineAt(starts, from), end: lineAt(starts, to), message, fix });
  };
  for (const m of code.matchAll(/(?<![\w$.]|function\s+)(?:globalThis\.)?fetch\s*\(/g)) {
    const { list, close } = args(code, m.index + m[0].length - 1);
    const handler = /^\s*(?::\s*[\w.]+(?:<[^;{]*>)?\s*)?\{/.test(code.slice(close + 1, close + 200)); // `fetch(request): Response {` makes one
    if (list.length === 0 || handler || !unlimited(list)) continue;
    add('no-time-limit', m.index, close, 'this request has no time limit: when the other side goes silent, the caller waits for ever',
      'Pass `signal: AbortSignal.timeout(5_000)`, or a time that suits the caller, and handle the error it throws.');
  }
  for (const m of code.matchAll(/\bPromise\.(?:all|allSettled)\s*(?:<[^>()]*>)?\s*\(/g)) {
    const { list, close } = args(code, m.index + m[0].length - 1);
    if (!list[0] || !unbounded(list[0])) continue;
    add('no-bound', m.index, close, 'this sends one request for every item at the same time, however many there are',
      'Work through the list with a fixed number at once, such as 10.');
  }
  return found;
}

const LOCKS: Readonly<Record<string, string>> = {
  'set-not-null': 'SET NOT NULL reads the whole table while nobody can read or write it',
  'constraint-not-valid': 'adding this constraint reads the whole table while nobody can write to it',
  'alter-column-type': 'changing the type can rewrite the whole table while nobody can read or write it',
};
const LINT = { priorFunctions: null, allowMarker: 'migration-allow', contractMarker: 'contract:', reasonMin: 10, runnerSetsTimeouts: true };

/**
 * NOT VALID and VALIDATE side by side. Many runners send a file as one transaction, and the lock of the first lasts until it ends.
 * On 8 million rows in Postgres 16 a reader waited 1,304 ms that way, and 64 ms with the two in files of their own.
 */
function provedAtOnce(file: string, text: string): Mistake[] {
  const added = new Set<string>(), found: Mistake[] = [];
  for (const { sql, line } of statements(text)) {
    const name = /\b(add|validate)\s+constraint\s+(?:if\s+not\s+exists\s+)?("[^"]+"|\w+)/i.exec(sql);
    if (/^\s*commit\b/i.test(sql)) added.clear();
    else if (name?.[2] && /^add$/i.test(name[1] ?? '') && /\bnot\s+valid\b/i.test(sql)) added.add(name[2]);
    else if (name?.[2] && /^validate$/i.test(name[1] ?? '') && added.has(name[2])) {
      found.push({ rule: 'locks-the-table', file, line, end: line,
        message: 'run as one transaction, this file keeps the table locked while VALIDATE CONSTRAINT reads all of it',
        fix: 'Move VALIDATE CONSTRAINT to a migration file of its own, after this one.' });
    }
  }
  return found;
}

function inMigration(file: string, text: string): Mistake[] {
  const locks = lintMigration(text, LINT).flatMap(({ rule, line }): Mistake[] => {
    const message = LOCKS[rule], before = text.split('\n').slice(0, line).join('\n');
    if (!message || (rule === 'set-not-null' && /\bvalidate\s+constraint\b/i.test(before))) return [];
    const fix = rule === 'alter-column-type' ? 'Add a new column, fill it in steps, switch the readers, then drop the old one.'
      : 'Set a lock_timeout, add it as `CHECK (...) NOT VALID` (or the constraint with NOT VALID), and run VALIDATE CONSTRAINT in the next migration file.';
    return [{ rule: 'locks-the-table', file, line, end: line, message, fix }];
  });
  return [...locks, ...provedAtOnce(file, text)].toSorted((a, b) => a.line - b.line);
}

/** What one file holds of the mistakes above, in the order they appear. Tests and generated files are left alone. */
export function knownMistakes(file: string, text: string): Mistake[] {
  if (MIGRATION.test(file)) return inMigration(file, text);
  return CODE.test(file) && !TEST.test(file) && !BUNDLED.test(text) ? inCode(file, text).toSorted((a, b) => a.line - b.line) : [];
}
