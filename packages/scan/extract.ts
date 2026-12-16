// Reads every fact a gate needs out of one file, in one pass over one lexed text. The rule vocabularies (money words,
// role names, retired claims, real-creator hashes) arrive as data in the ScanSpec, so the same extractor serves any repo.
import { createHash } from 'node:crypto';
import type { Fact, FileFacts, FileKind, ImportRef, LinkRef, ScanSpec } from './facts.ts';
import { globMatcher } from './glob.ts';
import { requiredRuns } from './literals.ts';
import { blank, lexJs, lexSql, lineAt, lineStarts } from './lex.ts';
import type { Spans } from './lex.ts';

export type Extract = (path: string, kind: FileKind, text: string) => FileFacts;

const NONE: readonly never[] = Object.freeze([]);

/** Splits an identifier into lowercase words: `payoutCents` -> payout, cents; `NET_TOTAL` -> net, total. */
export function wordsOf(id: string): string[] {
  return id
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const snippet = (s: string): string => s.trim().replace(/\s+/g, ' ').slice(0, 100);

// ---- imports and exports -------------------------------------------------------------------------------------------
const IMPORT_FROM = /\b(import|export)(\s+type)?\s+([\w$*{}\s,]*?)\s*\bfrom\s*(['"])/g;
const IMPORT_BARE = /\bimport\s*(['"])/g;
const IMPORT_DYNAMIC = /\bimport\s*\(\s*(['"`])/g;
const REQUIRE = /\brequire\s*\(\s*(['"`])/g;
const EXPORT_DECL = /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|const|let|var|type|interface|enum|namespace)\s+([\w$]+)/g;
const EXPORT_DEFAULT = /\bexport\s+default\b/g;
const EXPORT_LIST = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g;
const EXPORT_STAR = /\bexport\s+\*\s*(?:as\s+([\w$]+)\s*)?from\b/g;

// ---- suppressions ----------------------------------------------------------------------------------------------------
const DIRECTIVE = /@ts-(ignore|nocheck|expect-error)\b|\b(?:eslint|oxlint)-disable\b|\bbiome-ignore\b/g;
const NAMED_DEBT = /\bTicket:\s*\S|\bBug #\w+/;
const AS_ANY = /\bas\s+any\b/g;
const TEST_ESCAPES: readonly (readonly [string, RegExp])[] = [
  ['suppress/focused-test', /\.only\s*\(|\bf(?:it|describe)\s*\(|\bonly\s*:\s*true\b/g],
  ['suppress/skipped-test', /\.skip\s*\(|\bx(?:it|describe|test)\s*\(|\bskip\s*:\s*(?:true\b|['"`])/g],
  ['suppress/todo-test', /\.todo\s*\(|\btodo\s*:\s*(?:true\b|['"`])/g],
];

// ---- flaky tests -----------------------------------------------------------------------------------------------------
const RETRY = /\bretry\s*:|\bretries\s*:|\bretryTimes\s*\(|\.retries\s*\(/g;
/** `retry: false`, `retries: 0`: an option that turns retrying OFF is the opposite of a flake mask. */
const RETRY_OFF = /^\s*(?:false|0|null|undefined)\b/;
/** A runtime skip on the test context (`t.skip(...)`) under a condition is the documented, allowed form. */
const CONTEXT_SKIP = /(?:^|[^\w$.])(?:t|ctx|context)\s*\.\s*skip\s*\($/;
const CONDITION_BEFORE = /\bif\s*\(|&&\s*$|\|\|\s*$|\?\s*$/;
/** True when the `.skip(` at `at` is `t.skip(` inside an if, or after && / || / ?, within its own statement. */
function conditionalContextSkip(code: string, at: number, len: number): boolean {
  if (!CONTEXT_SKIP.test(code.slice(Math.max(0, at - 12), at + len))) return false;
  const before = code.slice(Math.max(0, at - 400), at).replace(/(?:t|ctx|context)\s*$/, '');
  const cut = Math.max(before.lastIndexOf(';'), before.lastIndexOf('}'));
  return CONDITION_BEFORE.test(before.slice(cut + 1));
}
const NAMED_WAIT = /\b(?:sleep|delay|waitForTimeout)\s*\(\s*(\d[\d_]*(?:\s*\*\s*\d[\d_]*)*)\s*\)/g;
const SET_TIMEOUT = /\bsetTimeout\s*\(/g;
const NUMBER_EXPR = /^\s*(\d[\d_]*(?:\s*\*\s*\d[\d_]*)*)\s*$/;

// ---- purity ----------------------------------------------------------------------------------------------------------
const AMBIENT = /\bDate\.now\s*\(|\bnew\s+Date\s*\(\s*\)|\bMath\.random\s*\(|\bperformance\.now\s*\(|\bprocess\.(?:env|argv|exit|cwd|hrtime)\b|\bcrypto\.randomUUID\s*\(|\bset(?:Timeout|Interval|Immediate)\s*\(/g;

// ---- money -----------------------------------------------------------------------------------------------------------
const OP = String.raw`(?:\*\*|[*/+\-%])`;
const IDENT = String.raw`[A-Za-z_$][\w$]*(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*)*`;
const FLOAT = /(?<![\w.$])(?:\d+\.\d+|\.\d+)(?:[eE][+-]?\d+)?(?![\w.])/g;
const LEFT_OP = new RegExp(`(${IDENT})\\s*${OP}=?\\s*$`);
const LEFT_ASSIGN = new RegExp(`(${IDENT})\\s*[:=]\\s*-?$`);
const RIGHT_OP = new RegExp(`^\\s*${OP}\\s*(${IDENT})`);
const PARSE_FLOAT = new RegExp(`\\bparseFloat\\s*\\(\\s*(${IDENT})`, 'g');
const TO_FIXED = new RegExp(`(${IDENT})\\s*\\.\\s*toFixed\\s*\\(`, 'g');
const ZOD_NUMBER = /\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*z\s*\.\s*number\(\)((?:\s*\.\s*\w+\([^()]*\))*)/g;
const IDENT_G = new RegExp(IDENT, 'g');
const MONEY_HINT = /\d\.\d|\.\d|parseFloat|toFixed|number\(\)/;
const FLOAT_SQL = '(real|float[48]?|double\\s+precision|numeric|decimal|money)\\b';
const SQL_COLUMN = new RegExp(`(?:^|[,(;]|\\badd\\s+column\\s+(?:if\\s+not\\s+exists\\s+)?)\\s*"?([a-z_][a-z0-9_]*)"?\\s+${FLOAT_SQL}`, 'gim');
const SQL_ALTER = new RegExp(`alter\\s+column\\s+"?([a-z_][a-z0-9_]*)"?\\s+(?:set\\s+data\\s+)?type\\s+${FLOAT_SQL}`, 'gi');
const SQL_WORDS = new Set(['add', 'alter', 'column', 'constraint', 'check', 'primary', 'unique', 'foreign', 'create', 'select', 'returns']);

// ---- roles -----------------------------------------------------------------------------------------------------------
const COMPARE_OP = /[!=]==?/g;
const COLLECTION = /(?:\?\.|\.)\s*(?:includes|some|every|has|indexOf|find)\s*\(/g;
const SWITCH = /\bswitch\s*\(\s*([\w$.?]+)\s*\)/g;
const IDENT_CHAR = /[\w$.?]/;
const NON_AUTH_ROLE_PREFIXES = new Set([
  'worker', 'node', 'replica', 'cluster', 'host', 'pod', 'relay', 'aria',
  'slot', 'html', 'dom', 'element', 'button', 'input', 'server', 'broker', 'peer',
]);

/** The member chain (`a.b?.role`) that ends just before `end`, skipping spaces. */
function identBefore(code: string, end: number): string {
  let k = end - 1;
  while (k >= 0 && (code[k] === ' ' || code[k] === '\t')) k--;
  const stop = k + 1;
  while (k >= 0 && IDENT_CHAR.test(code[k] ?? '')) k--;
  return code.slice(k + 1, stop);
}
/** The member chain that starts at or after `start`, skipping spaces. */
function identAfter(code: string, start: number): string {
  let k = start;
  while (code[k] === ' ' || code[k] === '\t') k++;
  const from = k;
  while (k < code.length && IDENT_CHAR.test(code[k] ?? '')) k++;
  return code.slice(from, k);
}
const QUOTES = new Set(["'", '"', '`']);
/** The value of a string literal that starts at or after `start` on the same line, read from the raw text. */
function quoteAfter(code: string, raw: string, start: number): string | null {
  let k = start;
  while (code[k] === ' ' || code[k] === '\t') k++;
  const q = code[k] ?? '';
  if (!QUOTES.has(q)) return null;
  const close = code.indexOf(q, k + 1);
  const nl = code.indexOf('\n', k + 1);
  if (close < 0 || (nl >= 0 && nl < close)) return null;
  return raw.slice(k + 1, close);
}
/** The value of a string literal that ends just before `end` on the same line. */
function quoteBefore(code: string, raw: string, end: number): string | null {
  let k = end - 1;
  while (k >= 0 && (code[k] === ' ' || code[k] === '\t')) k--;
  const q = code[k] ?? '';
  if (!QUOTES.has(q)) return null;
  const open = code.lastIndexOf(q, k - 1);
  const nl = code.lastIndexOf('\n', k - 1);
  if (open < 0 || nl > open) return null;
  return raw.slice(open + 1, k);
}

// ---- secrets ---------------------------------------------------------------------------------------------------------
const SECRET_RULES: readonly (readonly [string, RegExp])[] = [
  ['private-key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g],
  ['aws-access-key', /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/g],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['stripe-live-key', /\b[rs]k_live_[A-Za-z0-9]{20,}/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ['openai-key', /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['url-credentials', /:\/\/[^\s/:@'"`]+:([^\s/:@'"`]{6,})@([^\s/'"`:?#]+)/g],
  ['generic-secret', /[:=][ \t]*["']([A-Za-z0-9/+_=.-]{24,})["']/g],
];
const TOKEN = /[a-z0-9]+/g;
const SECRET_KEY = /(?:api[_-]?key|secret|token|passw(?:or)?d|private[_-]?key)["']?[ \t]*$/i;
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w.-]*\.(?:test|example|invalid|local)|(?:[\w-]+\.)*example\.(?:com|org|net)|db|postgres|pg|host)$/i;
const PLACEHOLDER = /^(?:x+|\*+|\.+|password|passw0rd|postgres|secret|changeme|test|dummy|fake|example|placeholder|redacted)$|\$\{|<|your[_-]|example|dummy|fake|placeholder|redacted|xxxx/i;

/** Shannon entropy in bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

// ---- markdown --------------------------------------------------------------------------------------------------------
const MD_LINK = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const MD_REF = /^\s*\[[^\]]+\]:\s*<?(\S+?)>?(?:\s|$)/gm;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function inSpans(spans: Spans, offset: number): boolean {
  let lo = 0;
  let hi = spans.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = spans[mid * 2] ?? 0;
    const e = spans[mid * 2 + 1] ?? 0;
    if (offset < s) hi = mid - 1;
    else if (offset >= e) lo = mid + 1;
    else return true;
  }
  return false;
}

function evalMs(expr: string | undefined): number | null {
  const m = NUMBER_EXPR.exec(expr ?? '');
  if (!m || m[1] === undefined) return null;
  return m[1].split('*').reduce((acc, part) => acc * Number(part.trim().replace(/_/g, '')), 1);
}

/** Top-level argument texts of the call whose `(` ends right before `start`. */
function callArgs(code: string, start: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let from = start;
  for (let j = start; j < code.length && j < start + 2000; j++) {
    const c = code[j];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) { args.push(code.slice(from, j)); break; }
      depth--;
    } else if (c === ',' && depth === 0) { args.push(code.slice(from, j)); from = j + 1; }
  }
  while (args.length && !(args[args.length - 1] ?? '').trim()) args.pop();
  return args;
}

const countLines = (text: string, starts: readonly number[]): number => (text === '' ? 0 : starts.length - (text.endsWith('\n') ? 1 : 0));
const CODE_LINE = /^[ \t\r\f\v]*\S/gm;
const countCodeLines = (code: string): number => code.match(CODE_LINE)?.length ?? 0;

const empty = (path: string, kind: FileKind, bytes: number, isTest: boolean, loc: number): FileFacts => ({
  path, kind, bytes, loc, codeLoc: 0, isTest,
  imports: NONE, exports: NONE, suppressions: NONE, flakyCalls: NONE, moneySuspects: NONE, roleChecks: NONE,
  secretsSuspects: NONE, ambient: NONE, claimHits: NONE, links: NONE,
});

export function createExtractor(spec: ScanSpec): Extract {
  const testRe = new RegExp(spec.testPattern);
  const isPure = globMatcher(spec.pureGlobs);
  const keepText = new Set(spec.keepTextKinds);
  const claimSkip = globMatcher(spec.claimSkip, true); // claims.skip is globs (`corpus/**`), the claims file an exact path
  // Each claim's alternatives as runs, longest first: the longest is searched in one combined pass, the rest are
  // checked with includes only once it is found.
  const claims = spec.claims.map((c) => ({ id: c.id, re: new RegExp(c.wrong, 'gi'), alts: requiredRuns(c.wrong) }));
  const allNeedles = [...new Set(claims.flatMap((c) => (c.alts ?? []).map((a) => a[0] ?? '')))].filter(Boolean);
  const needleRes = new Map<string, RegExp | null>();
  const needleReFor = (found: Set<string>): RegExp | null => {
    const left = allNeedles.filter((n) => !found.has(n));
    const key = left.join('\0');
    let re = needleRes.get(key);
    if (re === undefined) {
      re = left.length ? new RegExp(left.map(escapeRe).join('|'), 'g') : null;
      needleRes.set(key, re);
    }
    return re;
  };
  const money = new Set(spec.money.words);
  const notAmount = new Set(spec.money.notAmountWords);
  const moneyExempt = spec.money.exemptMarker;
  const roleWords = new Set(spec.roles.identifierWords.map((w) => w.toLowerCase()));
  const roleNames = new Set(spec.roles.names.map((n) => n.toLowerCase()));
  const roleIs = spec.roles.names.map((n) => `is${n.replace(/[^A-Za-z0-9]/g, '')}`).filter((n) => n.length > 2);
  const roleCallRe = spec.roles.calls.length || roleIs.length
    ? new RegExp(`(?<![\\w$])(?:(${spec.roles.calls.map(escapeRe).join('|') || '(?!)'})\\s*\\(|(${roleIs.map(escapeRe).join('|') || '(?!)'})\\b)`, 'g')
    : null;
  const roleHintWords = [...spec.roles.identifierWords, ...spec.roles.calls, ...roleIs]
    .flatMap((w) => [w, w.charAt(0).toUpperCase() + w.slice(1), w.toUpperCase()]);
  const roleHintRe = roleHintWords.length ? new RegExp([...new Set(roleHintWords)].map(escapeRe).join('|')) : null;
  const fakeClock = spec.flaky.fakeClockMarkers;
  const creatorHashes = new Set(spec.secrets.realCreators?.hashes ?? []);
  const creatorSalt = spec.secrets.realCreators?.salt ?? '';
  const tokenMemo = new Map<string, boolean>();
  const secretAllow = spec.secrets.allowMarker;

  const isMoney = (id: string): boolean => {
    const last = (id.split(/\?\.|\./).pop() ?? '').trim();
    const words = wordsOf(last);
    return words.some((w) => money.has(w)) && !words.some((w) => notAmount.has(w));
  };
  const roleWordList = [...roleWords];
  const isRoleIdent = (id: string): boolean => {
    const parts = id.split(/\?\.|\./).map((s) => s.trim()).filter(Boolean);
    const last = parts.at(-1) ?? '';
    return roleWordList.some((w) => last.toLowerCase().includes(w))
      && wordsOf(last).some((w) => roleWords.has(w))
      && !parts.flatMap(wordsOf).some((w) => NON_AUTH_ROLE_PREFIXES.has(w));
  };
  const roleCallNames = [...spec.roles.calls, ...roleIs];

  function secrets(text: string, starts: number[], isTest: boolean, out: Fact[]): void {
    for (const [rule, re] of SECRET_RULES) {
      re.lastIndex = 0;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (rule === 'url-credentials') {
          const pass = m[1] ?? '';
          if (LOCAL_HOST.test(m[2] ?? '') || PLACEHOLDER.test(pass) || !/[A-Za-z]/.test(pass)) continue;
        } else if (rule === 'generic-secret') {
          const value = m[1] ?? '';
          if (!SECRET_KEY.test(text.slice(Math.max(0, m.index - 40), m.index)) || PLACEHOLDER.test(value) || /^[a-z_./-]+$/i.test(value) || entropy(value) < 3.5) continue;
        }
        const line = lineAt(starts, m.index);
        if (secretAllow && text.slice(starts[line - 1] ?? 0, (starts[line] ?? text.length + 1) - 1).includes(secretAllow)) continue;
        out.push({ rule, line, detail: `${rule}: ${m[0].length} characters (value not shown)` });
      }
    }
    if ((isTest || spec.secrets.realCreators?.allFiles === true) && creatorHashes.size) realCreators(text, out);
  }

  function realCreators(text: string, out: Fact[]): void {
    const lower = text.toLowerCase();
    const tokens = lower.match(TOKEN);
    if (!tokens) return;
    let hit = false;
    for (const t of tokens) {
      let known = tokenMemo.get(t);
      if (known === undefined) {
        known = creatorHashes.has(createHash('sha256').update(creatorSalt + t).digest('hex'));
        tokenMemo.set(t, known);
      }
      if (known) { hit = true; break; }
    }
    if (!hit) return;
    const lines = lower.split('\n');
    for (let k = 0; k < lines.length; k++) {
      for (const t of (lines[k] ?? '').match(TOKEN) ?? []) {
        if (tokenMemo.get(t)) out.push({ rule: 'real-creator', line: k + 1, detail: 'a real creator token in a test or fixture (name not shown)' });
      }
    }
  }

  /**
   * Which claim needles a lowercased text holds, overlaps included. Once a needle is found it leaves the search
   * regex, so a common word costs one hit per file, not one per occurrence.
   */
  function needlesIn(lower: string): Set<string> {
    const found = new Set<string>();
    let at = 0;
    for (let re = needleReFor(found); re; ) {
      re.lastIndex = at;
      const m = re.exec(lower);
      if (!m) break;
      const before = found.size;
      for (const n of allNeedles) if (!found.has(n) && lower.startsWith(n, m.index)) found.add(n);
      at = m.index + 1;
      if (found.size !== before) re = needleReFor(found);
    }
    return found;
  }

  function claimsIn(path: string, text: string, starts: number[]): Fact[] {
    if (!claims.length || claimSkip(path)) return [];
    const lower = text.toLowerCase();
    const found = needlesIn(lower);
    const out: Fact[] = [];
    for (const c of claims) {
      if (c.alts && !c.alts.some((a) => found.has(a[0] ?? '') && a.every((r) => lower.includes(r)))) continue;
      c.re.lastIndex = 0;
      const lines = new Set<number>();
      for (const m of text.matchAll(c.re)) {
        lines.add(lineAt(starts, m.index));
        if (m[0].length === 0) c.re.lastIndex++;
      }
      for (const line of lines) out.push({ rule: c.id, line, detail: `says retired claim ${c.id} again` });
    }
    return out;
  }

  function imports(code: string, raw: string, starts: number[]): ImportRef[] {
    const out: ImportRef[] = [];
    const specAt = (quoteAt: number, q: string): string | null => {
      const close = code.indexOf(q, quoteAt + 1);
      if (close < 0 || close - quoteAt > 400) return null;
      return raw.slice(quoteAt + 1, close);
    };
    for (const m of code.matchAll(IMPORT_FROM)) {
      const q = m[4] ?? "'";
      const quoteAt = m.index + m[0].length - 1;
      const target = specAt(quoteAt, q);
      if (target === null) continue;
      const names = m[3] ?? '';
      const allTypes = names.includes('{') && !/^\s*[\w$]+\s*,/.test(names) &&
        names.replace(/[{}]/g, '').split(',').map((s) => s.trim()).filter(Boolean).every((s) => s.startsWith('type '));
      out.push({ spec: target, line: lineAt(starts, m.index), typeOnly: Boolean(m[2]) || allTypes, kind: m[1] === 'export' ? 'export' : 'import' });
    }
    for (const [re, kind] of [[IMPORT_BARE, 'import'], [IMPORT_DYNAMIC, 'dynamic'], [REQUIRE, 'require']] as const) {
      for (const m of code.matchAll(re)) {
        const q = m[1] ?? "'";
        const target = specAt(m.index + m[0].length - 1, q);
        if (target === null || target.includes('${')) continue;
        out.push({ spec: target, line: lineAt(starts, m.index), typeOnly: false, kind });
      }
    }
    return out;
  }

  function exportsOf(code: string): string[] {
    const names: string[] = [];
    for (const m of code.matchAll(EXPORT_DECL)) names.push(m[1] ?? '?');
    for (const m of code.matchAll(EXPORT_DEFAULT)) {
      const rest = code.slice(m.index + m[0].length, m.index + m[0].length + 40);
      if (!/^\s+(?:async\s+)?(?:function|class|abstract)\s+[\w$]/.test(rest)) names.push('default');
    }
    for (const m of code.matchAll(EXPORT_LIST)) {
      for (const part of (m[1] ?? '').split(',')) {
        const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim();
        if (name) names.push(name);
      }
    }
    for (const m of code.matchAll(EXPORT_STAR)) names.push(m[1] ?? '*');
    return names;
  }

  function suppressions(raw: string, code: string, comments: Spans, starts: number[], isTs: boolean, isTest: boolean): Fact[] {
    const out: Fact[] = [];
    if (comments.length && (raw.includes('@ts-') || raw.includes('-disable') || raw.includes('biome-ignore'))) {
      for (const m of raw.matchAll(DIRECTIVE)) {
        if (!inSpans(comments, m.index)) continue;
        const line = lineAt(starts, m.index);
        const lineText = raw.slice(starts[line - 1] ?? 0, (starts[line] ?? raw.length + 1) - 1);
        const kind = m[1];
        if (kind === 'expect-error') {
          if (!NAMED_DEBT.test(lineText)) out.push({ rule: 'suppress/ts-expect-error-bare', line, detail: `expect-error with no Ticket: or Bug #: ${snippet(lineText)}` });
        } else if (kind === 'ignore') out.push({ rule: 'suppress/ts-ignore', line, detail: snippet(lineText) });
        else if (kind === 'nocheck') out.push({ rule: 'suppress/ts-nocheck', line, detail: snippet(lineText) });
        else out.push({ rule: 'suppress/lint-disable', line, detail: snippet(lineText) });
      }
    }
    if (isTs && code.includes(' any')) for (const m of code.matchAll(AS_ANY)) out.push({ rule: 'suppress/as-any', line: lineAt(starts, m.index), detail: 'type escape: as any' });
    if (isTest) {
      for (const [rule, re] of TEST_ESCAPES) {
        for (const m of code.matchAll(re)) {
          if (rule === 'suppress/skipped-test' && conditionalContextSkip(code, m.index, m[0].length)) continue;
          out.push({ rule, line: lineAt(starts, m.index), detail: `test escape: ${snippet(m[0])}` });
        }
      }
    }
    return out;
  }

  function flaky(code: string, starts: number[]): Fact[] {
    const out: Fact[] = [];
    for (const m of code.matchAll(RETRY)) {
      if (m[0].endsWith(':') && RETRY_OFF.test(code.slice(m.index + m[0].length, m.index + m[0].length + 12))) continue;
      out.push({ rule: 'flaky/retry', line: lineAt(starts, m.index), detail: `retry hides flakes: ${snippet(m[0])}` });
    }
    if (fakeClock.some((marker) => code.includes(marker))) return out;
    for (const m of code.matchAll(SET_TIMEOUT)) {
      const args = callArgs(code, m.index + m[0].length);
      const first = evalMs(args[0]);
      const ms = args.length === 1 || first !== null ? first : evalMs(args[1]);
      if (ms !== null && ms >= spec.flaky.sleepMinMs) out.push({ rule: 'flaky/fixed-sleep', line: lineAt(starts, m.index), detail: `setTimeout waits a fixed ${ms} ms (limit ${spec.flaky.sleepMinMs} ms)` });
    }
    for (const m of code.matchAll(NAMED_WAIT)) {
      const ms = evalMs(m[1]);
      if (ms !== null && ms >= spec.flaky.sleepMinMs) out.push({ rule: 'flaky/fixed-sleep', line: lineAt(starts, m.index), detail: `${m[0].split('(')[0]?.trim()} waits a fixed ${ms} ms (limit ${spec.flaky.sleepMinMs} ms)` });
    }
    return out;
  }

  function moneyInCode(code: string, raw: string, starts: number[]): Fact[] {
    if (!MONEY_HINT.test(code)) return [];
    const out: Fact[] = [];
    const lines = code.split('\n');
    for (let k = 0; k < lines.length; k++) {
      const text = lines[k] ?? '';
      if (!MONEY_HINT.test(text)) continue;
      const rawLine = raw.slice(starts[k] ?? 0, (starts[k + 1] ?? raw.length + 1) - 1);
      if (moneyExempt && rawLine.includes(moneyExempt)) continue;
      const hit = moneyLine(text);
      if (hit) out.push({ rule: hit.rule, line: k + 1, detail: hit.detail });
    }
    return out;
  }

  function moneyLine(text: string): { rule: string; detail: string } | null {
    for (const m of text.matchAll(ZOD_NUMBER)) {
      if (isMoney(m[1] ?? '') && !/\.\s*int\(\)/.test(m[2] ?? '')) return { rule: 'money/zod-float', detail: `${m[1]} is z.number() without .int()` };
    }
    for (const m of text.matchAll(PARSE_FLOAT)) if (isMoney(m[1] ?? '')) return { rule: 'money/parse-float', detail: `${m[1]} goes through parseFloat` };
    for (const m of text.matchAll(TO_FIXED)) if (isMoney(m[1] ?? '')) return { rule: 'money/to-fixed', detail: `${m[1]} goes through toFixed` };
    for (const m of text.matchAll(FLOAT)) {
      const before = text.slice(0, m.index);
      const after = text.slice(m.index + m[0].length);
      let culprit = before.match(LEFT_OP)?.[1] ?? before.match(LEFT_ASSIGN)?.[1] ?? after.match(RIGHT_OP)?.[1] ?? null;
      if (!culprit && /\)\s*(?:\*\*|[*/+\-%])\s*$/.test(before)) {
        const close = before.lastIndexOf(')');
        let depth = 0;
        let open = -1;
        for (let j = close; j >= 0; j--) {
          if (before[j] === ')') depth++;
          else if (before[j] === '(' && --depth === 0) { open = j; break; }
        }
        if (open >= 0) culprit = (before.slice(open + 1, close).match(IDENT_G) ?? []).find(isMoney) ?? null;
      }
      if (culprit && isMoney(culprit)) return { rule: 'money/float-arith', detail: `${culprit} meets decimal literal ${m[0]}` };
    }
    return null;
  }

  function moneyInSql(code: string, raw: string, starts: number[]): Fact[] {
    const out: Fact[] = [];
    const seen = new Set<number>();
    for (const re of [SQL_COLUMN, SQL_ALTER]) {
      for (const m of code.matchAll(re)) {
        const col = m[1] ?? '';
        if (SQL_WORDS.has(col.toLowerCase()) || !isMoney(col)) continue;
        const line = lineAt(starts, m.index + m[0].length - 1);
        const rawLine = raw.slice(starts[line - 1] ?? 0, (starts[line] ?? raw.length + 1) - 1);
        if (seen.has(line) || (moneyExempt && rawLine.includes(moneyExempt))) continue;
        seen.add(line);
        out.push({ rule: 'money/sql-float-column', line, detail: `column ${col} is ${(m[2] ?? '').replace(/\s+/g, ' ').toLowerCase()}` });
      }
    }
    return out;
  }

  function roles(code: string, raw: string, starts: number[]): Fact[] {
    if (!roleHintRe || !roleHintRe.test(code)) return [];
    const out: Fact[] = [];
    const seen = new Set<number>();
    const flag = (index: number, detail: string): void => {
      const line = lineAt(starts, index);
      if (seen.has(line)) return;
      const rawLine = raw.slice(starts[line - 1] ?? 0, (starts[line] ?? raw.length + 1) - 1);
      if (spec.roles.exemptMarker && rawLine.includes(spec.roles.exemptMarker)) return;
      seen.add(line);
      out.push({ rule: 'role-check', line, detail });
    };
    for (const m of code.matchAll(COMPARE_OP)) {
      const end = m.index + m[0].length;
      const right = quoteAfter(code, raw, end);
      const left = right === null ? quoteBefore(code, raw, m.index) : null;
      if (right === null && left === null) continue;
      const id = right !== null ? identBefore(code, m.index) : identAfter(code, end);
      const lit = (right ?? left ?? '').toLowerCase();
      if (isRoleIdent(id) || (roleNames.has(lit) && /\b(?:role|kind|type|group|title)\b/i.test(wordsOf(id).join(' ')))) flag(m.index, `${id} compared to a role literal`);
    }
    for (const m of code.matchAll(COLLECTION)) {
      const id = identBefore(code, m.index);
      const lit = (quoteAfter(code, raw, m.index + m[0].length) ?? '').toLowerCase();
      if (isRoleIdent(id) || (lit && roleNames.has(lit))) flag(m.index, `${id} searched for a role name`);
    }
    for (const m of code.matchAll(SWITCH)) if (isRoleIdent(m[1] ?? '')) flag(m.index, `switch on ${m[1]}`);
    if (roleCallRe && roleCallNames.some((n) => code.includes(n))) for (const m of code.matchAll(roleCallRe)) flag(m.index, `${m[1] ?? m[2]}`);
    return out;
  }

  function links(raw: string, starts: number[]): LinkRef[] {
    const lines = raw.split('\n');
    let fenced = false;
    for (let k = 0; k < lines.length; k++) {
      const l = lines[k] ?? '';
      if (/^\s*(?:```|~~~)/.test(l)) { fenced = !fenced; lines[k] = ''; continue; }
      lines[k] = fenced ? blank(l) : l.replace(/`[^`\n]*`/g, (s) => blank(s));
    }
    const text = lines.join('\n');
    const out: LinkRef[] = [];
    for (const re of [MD_LINK, MD_REF]) {
      for (const m of text.matchAll(re)) {
        const target = m[1] ?? '';
        if (!target || target.startsWith('#') || SCHEME.test(target) || target.startsWith('//') || target.includes('{{')) continue;
        out.push({ target, line: lineAt(starts, m.index) });
      }
    }
    return out;
  }

  return function extract(path: string, kind: FileKind, text: string): FileFacts {
    const bytes = text.length;
    const isTest = testRe.test(path);
    const starts = lineStarts(text);
    const loc = countLines(text, starts);
    const kept = keepText.has(kind) ? { text } : {};
    const secretsSuspects: Fact[] = [];
    secrets(text, starts, isTest, secretsSuspects);
    if (kind === 'source' && (bytes > spec.bundleBytes || bytes / Math.max(1, loc) > 400)) {
      return { ...empty(path, 'bundle', bytes, isTest, loc), secretsSuspects, ...kept };
    }
    if (kind === 'source') {
      const jsx = path.endsWith('x');
      const { code, comments } = lexJs(text, jsx);
      const isTs = /\.[cm]?tsx?$/.test(path);
      return {
        path, kind, bytes, loc, codeLoc: countCodeLines(code), isTest,
        imports: imports(code, text, starts),
        exports: exportsOf(code),
        suppressions: suppressions(text, code, comments, starts, isTs, isTest),
        flakyCalls: isTest ? flaky(code, starts) : NONE,
        moneySuspects: moneyInCode(code, text, starts),
        roleChecks: roles(code, text, starts),
        secretsSuspects,
        ambient: isPure(path) ? [...code.matchAll(AMBIENT)].map((m) => ({ rule: 'ambient', line: lineAt(starts, m.index), detail: snippet(m[0]) })) : NONE,
        claimHits: claimsIn(path, text, starts),
        links: NONE,
        ...kept,
      };
    }
    if (kind === 'sql') {
      const { code } = lexSql(text);
      return {
        ...empty(path, kind, bytes, isTest, loc),
        codeLoc: countCodeLines(code),
        moneySuspects: moneyInSql(code, text, starts),
        secretsSuspects,
        claimHits: claimsIn(path, text, starts),
        ...kept,
      };
    }
    return {
      ...empty(path, kind, bytes, isTest, loc),
      secretsSuspects,
      claimHits: claimsIn(path, text, starts),
      links: kind === 'markdown' ? links(text, starts) : NONE,
      ...kept,
    };
  };
}
