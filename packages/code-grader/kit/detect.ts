// Detectors behind the five hard ceilings. Each is shared with the signal that reports it, so the cap and the
// signal can never disagree about what was found.
import { posix } from 'node:path';
import { lineOf } from './lines.ts';
import { hitsIn, scan } from './measure.ts';
import type { Facts, Hit, SourceFile } from './types.ts';

const SQL_SHAPE = /\b(?:SELECT\b[\s\S]*?\bFROM|INSERT\s+INTO|UPDATE\s+[\w."]+\s+SET|DELETE\s+FROM)\b/;
/** A tag that receives the values apart from the text (sql``, db.sql``, Prisma.sql``) parameterises them. */
const SAFE_TAG = /(?:^|\.)(?:sql|SQL|Sql|raw?Sql|query|Query)$/;
/** A const at the start of a line whose whole value is one tagged template: nothing is added after the closing tick. */
const FIXED_TEMPLATE = /(?:^|\n)(?:export\s+)?const\s+(?<name>[\w$]+)\s*(?::[^=;]+)?=\s*(?<tag>[\w$.]+)`[^`]*`(?=\s*(?:;|\n\w|$))/g;
const SAFE_INTERP = /sql|ident|placeholder|param|cols?\b|columns|clause|fragment|where|order|limit|offset|table|schema|join\(|\.length|\bi\b|\bn\b|idx/i;
/** `.skip(` / `.todo(` calls and the x-prefixed aliases: always a skipped test. */
const SKIP_CALL = /\b(?:it|test|describe|suite)\.(?:skip|todo)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(/g;
/**
 * `{ skip: ... }` / `{ todo: ... }` only as the options object of a test call: `test('name', { skip: true }, fn)`.
 * Data literals in a test body (`sum({ todo: 1 })`, `{ todo: 0 }` in an assertion) are not options and never match.
 */
const SKIP_OPTION = new RegExp(String.raw`\b(?:it|test|describe|suite)(?:\.only)?\s*\(\s*(?:'[^'\n]*'|"[^"\n]*"|\x60[^\x60]*\x60|[\w$.]+)\s*,`
  + String.raw`\s*\{[^{}]*?\b(?:skip|todo)\s*:\s*(?!false\b|undefined\b|null\b|0\b|!)[^,}\s]`, 'g');
const ONLY_CALL = /\b(?:it|test|describe)\.only\s*\(|\{\s*only\s*:\s*true\b/g;
const KNOWN_SECRETS: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g, /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, /\b[sr]k_live_[A-Za-z0-9]{10,}\b/g, /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/g,
];
/** The cloud vendor's own documented placeholder access key (ends in EXAMPLE) is published, not a secret. */
const DOC_KEY = /^AKIA[0-9A-Z]{9}EXAMPLE$/;
const BIN_STUB = /\bNOT_WIRED\b|\bclosedSites\b|\bNO_[A-Z]+(?:_[A-Z]+)*_(?:PORT|ADAPTER|SITES?|STUB|IMPL|WIRED?|BACKEND|DRIVER)\b/g;

/** Production `bin/` files that ship a stub port (`NOT_WIRED`, `closedSites`, `NO_*_PORT`/`_ADAPTER`/...). */
export function prodBinStubs(f: Facts): Hit[] {
  return scan(f.prod.filter((x) => /(?:^|\/)bin\//.test(x.rel)), BIN_STUB, 'noComments');
}

/** Skipped or todo tests (`.skip(`, `.todo(`, `xit(`, a `{ skip/todo: ... }` test option); `skip: false` passes. */
export function skippedTests(f: Facts): Hit[] {
  return [...scan(f.tests, SKIP_CALL, 'code'), ...scan(f.tests, SKIP_OPTION, 'code')];
}

export function focusedTests(f: Facts): Hit[] {
  return scan(f.tests, ONLY_CALL, 'code');
}

/**
 * True when `name` is a module-level const set from a safe-tag template, so it is a fixed piece of SQL. Any other mention
 * of the name except `${name}` could be a parameter or local that hides the const, so the name then stays unsafe.
 */
function isFixedSql(x: SourceFile, name: string): boolean {
  const decl = [...x.code.matchAll(FIXED_TEMPLATE)].find((m) => m.groups?.['name'] === name);
  if (decl === undefined || !SAFE_TAG.test(decl.groups?.['tag'] ?? '')) return false;
  const before = x.code.slice(0, decl.index);
  const mentions = x.code.match(/\$\{\s*[\w$]+\s*\}|[\w$]+/g) ?? [];
  return before.split('{').length === before.split('}').length && mentions.filter((t) => t === name).length === 1;
}

function templateSqlConcat(x: SourceFile): Hit[] {
  const out: Hit[] = [];
  for (const m of x.noComments.matchAll(/(?<tag>[\w$.]*)`([^`]*)`/g)) {
    const body = m[2] ?? '';
    if (SAFE_TAG.test(m.groups?.['tag'] ?? '') || !body.includes('${') || !SQL_SHAPE.test(body)) continue;
    for (const s of body.matchAll(/(?<!\$)\$\{([^}]*)\}/g)) {
      const expr = (s[1] ?? '').trim();
      if (/^[\w$.]+$/.test(expr) && !/^[A-Z][A-Z0-9_]*$/.test(expr) && !SAFE_INTERP.test(expr) && !isFixedSql(x, expr)) {
        out.push({ file: x.rel, line: lineOf(x, m.index + (s.index ?? 0)) });
        break;
      }
    }
  }
  return out;
}

/** Values spliced into SQL text: a template with SQL shape interpolating a bare value, or `'SELECT ...' + value`. */
export function sqlConcat(f: Facts): Hit[] {
  const plus = /['"]\s*(?:SELECT\b[^'"]*\bFROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b[^'"]*['"]\s*\+\s*(?!['"`])[\w$]/g;
  return f.prod.flatMap((x) => [...templateSqlConcat(x), ...hitsIn(x, plus, 'noComments')]);
}

/** A shell string built from values: exec/execSync with a template interpolation or `+` concatenation. */
export function commandInjection(f: Facts): Hit[] {
  const re = /(?:(?<![\w$.])|\b(?:cp|child_process|childProcess)\.)(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|['"][^'"]*['"]\s*\+)/g;
  const shell = /\bspawn(?:Sync)?\s*\(\s*`[^`]*\$\{[^`]*`[^)]*shell\s*:\s*true/g;
  return f.prod.flatMap((x) => [...hitsIn(x, re, 'noComments'), ...hitsIn(x, shell, 'noComments')]);
}

/** Known-format secrets (cloud keys, tokens, private keys, webhooks) in any non-test, non-fixture text file. */
export function plaintextSecrets(
  f: Facts, files: readonly SourceFile[] = f.files.filter((x) => x.kind === 'prod' || x.kind === 'other'),
): Hit[] {
  return files.flatMap((x) => KNOWN_SECRETS.flatMap((re) => [...x.text.matchAll(re)]
    .filter((m) => !DOC_KEY.test(m[0])).map((m) => ({ file: x.rel, line: lineOf(x, m.index) }))));
}

/** A line with every known-format secret replaced by `<redacted>`, so a snippet never re-publishes a key. */
export function redactSecrets(line: string): string {
  return KNOWN_SECRETS.reduce((s, re) => s.replace(re, (m) => (DOC_KEY.test(m) ? m : '<redacted>')), line);
}

/** Imports from a `specs/` file that reach into a `pillars` or `apps` folder (resolved, or by spec text). */
export function specsBoundary(f: Facts): Hit[] {
  const out: Hit[] = [];
  for (const e of f.graph().edges) {
    if (!/(?:^|\/)specs\//.test(e.from)) continue;
    const target = e.to ?? posix.normalize(posix.join(posix.dirname(e.from), e.spec));
    if (/(?:^|\/)(?:pillars|apps)\//.test(target) || /^(?:pillars|apps)\//.test(e.spec)) out.push({ file: e.from, line: e.line });
  }
  return out;
}

/** Missing (no lock at all, or a specs/ folder with none) or broken LOCK.sha256 entries. */
export function lockProblems(f: Facts): Hit[] {
  const s = f.lock();
  const missing = s.locks.length === 0 ? [{ file: 'LOCK.sha256', line: 0 }] : [];
  return [...missing, ...s.specsWithoutLock.map((d) => ({ file: `${d}/LOCK.sha256`, line: 0 })), ...s.bad];
}
