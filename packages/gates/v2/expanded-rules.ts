// Semantic checks left after the AST and oxlint owners have run.
import { lineAt, lineStarts } from '../../scan/scan.api.ts';
import { secretFindings } from './secret-literals.ts';
export { entropyFloor, looksSecret } from './secret-literals.ts';
import type { Finding } from './types.ts';

export interface Lexed { readonly code: string; readonly literals: readonly number[]; readonly comments: readonly number[] }
export type Lexer = (src: string, jsx: boolean) => Lexed;
export interface RuleInput { readonly file: string; readonly text: string; readonly lexed: Lexed; readonly coreFile: boolean; readonly testFile: boolean }

const SEE = 'packages/gates/v2/expanded-rules.ts';
const fixes: Readonly<Record<string, string>> = {
  'async/retry-recursion': 'Use retry() with a RetryBudget, bounded attempts, jitter and a deadline.',
  'async/poll-recursion': 'Wait on one deadline-bounded promise and recheck when events arrive.',
  'async/floating-promise': 'await it, return it, or mark a deliberate fire-and-forget with void and a .catch that records the error.',
  'react/raw-use-effect': 'read data through a contract hook, derive the value during render, or move the effect into the shell; aliases and namespaces count.',
  'money/division': 'split integer minor units with allocate()/divmod and carry the remainder; dividing money creates fractions of a cent.',
  'money/decimal-literal': 'hold money as integer minor units (1999, not 19.99); load negative float-rejection test inputs from fixtures/*.json.',
  'money/float-fee': 'compute fees in integer basis points on minor units (amount * bps / 10000 with a stated rounding rule).',
  'secret/bearer-token': 'read the token from the environment at runtime; never commit an Authorization value.',
  'secret/slack-webhook': 'rotate the webhook and load the URL from a secret store.',
  'secret/joined': 'remove the secret; splitting it into halves joined with + does not hide it.',
  'secret/generic': 'remove the value and load it from the environment; rotate it if it was ever real.',
  'tests/early-return': 'remove the early return: a test that returns before asserting passes without testing.',
  'tests/no-assertion': 'assert the behaviour the test is named for.',
  'tests/swallowed-assertion': 'let the assertion error propagate; a catch around assert turns a failure into a pass.',
  'security/path-traversal': 'resolve the requested name against a fixed root and refuse any result outside it (or look it up in an allow-list).',
};
const PAIRS: Readonly<Record<string, string>> = { '(': ')', '{': '}', '[': ']' };
const MONEY_WORDS = new Set(['amount', 'amounts', 'price', 'prices', 'cost', 'costs', 'fee', 'fees', 'tip', 'tips',
  'earning', 'earnings', 'refund', 'refunds', 'balance', 'balances', 'payout', 'payouts', 'cents', 'subtotal', 'tax',
  'taxes', 'revenue', 'wage', 'wages', 'salary', 'commission', 'charge', 'charges', 'payment', 'payments', 'invoice',
  'dollars', 'usd', 'eur', 'gbp', 'money', 'gross', 'payroll', 'spend', 'budget', 'discount', 'deposit', 'withdrawal', 'credit', 'debit']);
const isMoney = (name: string): boolean => (name.split('.').at(-1) ?? name)
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[\s_$]+/)
  .some((p) => p !== '' && MONEY_WORDS.has(p.toLowerCase()));

// Hoisted static RegExps: compiled once per process instead of per file.
const RE_TS_SUP = /^[/* \t]*(@ts-(?:ignore|nocheck)|@ts-expect-error(?![ \t]*[-:]?[ \t]*\S{3,}))/gm;
const RE_FN_DECL = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/g;
const RE_ARROW_DECL = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*(?:async\s*)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/g;
const RE_CATCH = /(?<![\w$.])catch\s*(?:\([^)]*\))?\s*\{|\.\s*catch\s*\(/g;
const RE_TIMER = /\b(?:setTimeout|setImmediate|sleep|delay|pause)\s*\(/;
const RE_ASYNC_FN = /\basync\s+function\s*\*?\s*([A-Za-z_$][\w$]*)/g;
const RE_ASYNC_VAR = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*async\b/g;
const RE_REACT_IMP = /\bimport\s*(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"](react|preact\/hooks|preact\/compat)['"]/g;
const RE_REACT_DESTR = /\{[^}]*\b(useEffect|useLayoutEffect)\s*:\s*([\w$]+)[^}]*\}\s*=\s*[\w$]+/g;
const RE_REACT_PROP = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*[\w$]+\s*\.\s*(?:useEffect|useLayoutEffect)\b(?!\s*\()/g;
const RE_AMBIENT = /\b(?:Date\.now|performance\.now|Math\.random|process\.(?:uptime|hrtime)|crypto\.(?:randomUUID|getRandomValues))\s*\(|\bnew Date\(\s*\)/g;
const RE_DIV = /([A-Za-z_$][\w$.]*)\s*\/(?![/*=])\s*([A-Za-z_$][\w$.]*|\d[\d_.]*)/g;
const RE_DEC = /([A-Za-z_$][\w$]*)\s*(?::\s*number\s*)?[=:]\s*-?\d+\.\d+\b/g;
const RE_MATH = /\bMath\s*\.\s*(?:round|floor|ceil|trunc)\s*\(/g;
const RE_TEST_CALL = /(?<![\w$.])(test|it)\s*(?:\.\s*(?:only|concurrent))?\s*\(/g;
const RE_TRY = /\btry\s*\{/g;
const RE_ASSERT = new RegExp('\\b(assert|expect|throws|rejects|doesNotThrow|doesNotReject|ok|equal|strictEqual|deepEqual|deepStrictEqual'
  + '|notEqual|match|fail|snapshot|forAll)\\b');
const RE_PATH_TRAV = new RegExp(String.raw`\b(?:readFile(?:Sync)?|writeFile(?:Sync)?|create(?:Read|Write)Stream|sendFile|download|unlink(?:Sync)?|rm(?:Sync)?`
  + String.raw`|open(?:Sync)?|stat(?:Sync)?|readdir(?:Sync)?|join|resolve)\s*\([^;\n]*?(?:\b(?:req|request|ctx\.request)\s*\.\s*(?:params|query|body)\b`
  + String.raw`|\bsearchParams\s*\.\s*get\s*\()`, 'g');

function closeOf(code: string, open: number): number {
  const o = code[open] ?? '', c = PAIRS[o];
  if (c === undefined) return -1;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (ch === o) depth++;
    else if (ch === c && --depth === 0) return i;
  }
  return -1;
}
function splitArgs(code: string, from: number, to: number): Array<{ start: number; end: number; text: string }> {
  const out: Array<{ start: number; end: number; text: string }> = [];
  let depth = 0, start = from;
  for (let i = from; i < to; i++) {
    const ch = code[i] ?? '';
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) { out.push({ start, end: i, text: code.slice(start, i).trim() }); start = i + 1; }
  }
  if (code.slice(start, to).trim() !== '' || out.length) out.push({ start, end: to, text: code.slice(start, to).trim() });
  return out.filter((a) => a.text !== '');
}
function bodyAfter(code: string, from: number, limit = 400): { open: number; close: number } | null {
  for (let i = from; i < Math.min(code.length, from + limit); i++) {
    if (code[i] === '{') { const close = closeOf(code, i); return close < 0 ? null : { open: i, close }; }
    if (code[i] === ';') return null;
  }
  return null;
}

export function expandedRules(input: RuleInput): Finding[] {
  const { file, text, lexed, testFile } = input;
  const { code } = lexed;
  const starts = lineStarts(text);
  const out: Finding[] = [];
  const add = (rule: string, at: number, message: string): void => {
    out.push({ gate: 'v2/' + rule.split('/')[0], file, rule, line: lineAt(starts, at), message, see: SEE,
      severity: 'error', kind: 'safety', fix: fixes[rule] ?? message });
  };
  for (let i = 0; i < lexed.comments.length; i += 2) {
    const start = lexed.comments[i] ?? 0;
    const comment = text.slice(start, lexed.comments[i + 1]);
    if (comment.includes('@ts-')) for (const m of comment.matchAll(RE_TS_SUP))
      add('types/ts-suppression', start + m.index, 'Remove the directive and fix the type error.');
  }
  const fns: Array<{ name: string; body: { open: number; close: number } }> = [];
  if (code.includes('function')) for (const m of code.matchAll(RE_FN_DECL)) {
    const p = code.indexOf('(', m.index + m[0].length - 1), pc = closeOf(code, p), body = pc < 0 ? null : bodyAfter(code, pc + 1);
    if (body && m[1]) fns.push({ name: m[1], body });
  }
  if (code.includes('=>')) for (const m of code.matchAll(RE_ARROW_DECL)) {
    const arrow = code.indexOf('=>', m.index), body = arrow < 0 ? null : bodyAfter(code, arrow + 2, 8);
    if (body && m[1]) fns.push({ name: m[1], body });
  }
  for (const f of fns) {
    const fnBody = code.slice(f.body.open, f.body.close);
    if (!fnBody.includes(f.name) || (/\bmaxAttempts\b/.test(fnBody) && /\bbudget\s*\.\s*acquire\s*\(/.test(fnBody))) continue;
    const esc = f.name.replace(/\$/g, '\\$');
    const self = new RegExp(`(?<![\\w$.])${esc}\\s*\\(`);
    const handlers: Array<[number, number]> = [];
    if (fnBody.includes('catch')) for (const m of fnBody.matchAll(RE_CATCH)) {
      const open = f.body.open + m.index + m[0].length - 1, close = closeOf(code, open);
      if (close < 0) continue;
      handlers.push([open, close]);
      if (self.test(code.slice(open, close))) add('async/retry-recursion', open, f.name + ' retries inside its own error handler.');
    }
    if (RE_TIMER.test(fnBody)) {
      for (const m of fnBody.matchAll(new RegExp(`\\b(?:await|return)\\s+${esc}\\s*\\(`, 'g'))) {
        const at = f.body.open + m.index;
        if (!handlers.some(([o, c]) => at > o && at < c)) add('async/poll-recursion', at, f.name + ' waits on a timer and calls itself.');
      }
    }
  }
  if (code.includes('async')) {
    const asyncNames = new Set<string>();
    for (const m of code.matchAll(RE_ASYNC_FN)) if (m[1]) asyncNames.add(m[1]);
    for (const m of code.matchAll(RE_ASYNC_VAR)) if (m[1]) asyncNames.add(m[1]);
    for (const name of asyncNames) {
      for (const m of code.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\(`, 'g'))) {
        const prefix = code.slice(0, m.index).trimEnd();
        if (prefix && !/[;{}]$/.test(prefix)) continue;
        const close = closeOf(code, m.index + m[0].length - 1);
        if (close < 0) continue;
        const after = code.slice(close + 1).trimStart();
        if (!after.startsWith('.') && !after.startsWith('{') && !after.startsWith(':')) {
          add('async/floating-promise', m.index, `${name}() returns a promise nobody awaits: its failure is unhandled.`);
        }
      }
    }
  }
  if (!testFile && (text.includes('useEffect') || text.includes('useLayoutEffect'))
    && !/(?:^|\/)(?:use-mount-effect|useMountEffect)\.[cm]?[jt]sx?$/.test(file)) {
    const aliases = new Set<string>();
    for (const m of text.matchAll(RE_REACT_IMP))
      for (const a of (m[1] ?? '').matchAll(/\b(useEffect|useLayoutEffect)\s+as\s+([\w$]+)/g)) if (a[2]) aliases.add(a[2]);
    for (const m of code.matchAll(RE_REACT_DESTR)) if (m[2]) aliases.add(m[2]);
    for (const m of code.matchAll(RE_REACT_PROP)) if (m[1]) aliases.add(m[1]);
    for (const a of aliases) for (const m of code.matchAll(new RegExp(`(?<![\\w$.])${a.replace(/\$/g, '\\$')}\\s*\\(`, 'g'))) {
      add('react/raw-use-effect', m.index, a + ' is an aliased effect.');
    }
  }
  if (input.coreFile && !testFile) for (const m of code.matchAll(RE_AMBIENT))
    add('determinism/ambient-clock', m.index, 'Inject time and randomness into the configured core layer.');
  if (code.includes('/')) for (const m of code.matchAll(RE_DIV)) {
    const lhs = m[1] ?? '', rhs = m[2] ?? '';
    if (isMoney(lhs) || isMoney(rhs)) add('money/division', m.index, `${lhs} / ${rhs} divides money and leaves fractions of a cent.`);
  }
  if (code.includes('.')) for (const m of code.matchAll(RE_DEC)) {
    if (isMoney(m[1] ?? '')) add('money/decimal-literal', m.index, `${m[1] ?? ''} holds money as a decimal (${m[0].split(/[=:]/).at(-1)?.trim() ?? ''}).`);
  }
  if (code.includes('Math')) for (const m of code.matchAll(RE_MATH)) {
    const open = m.index + m[0].length - 1, close = closeOf(code, open), inner = close < 0 ? '' : code.slice(open + 1, close);
    if ((/\d*\.\d+/.test(inner) && [...inner.matchAll(/[A-Za-z_$][\w$.]*/g)].some((x) => isMoney(x[0])))
      || /[\w$.)\]]\s*\*\s*0?\.\d+\s*\+\s*\d*\.\d+/.test(inner)) {
      add('money/float-fee', m.index, 'A fee is rounded after floating-point arithmetic.');
    }
  }
  secretFindings(text, lexed, add);
  if (testFile) {
    const assertingHelpers = fns.filter((f) => /\b(assert|expect)\b/.test(code.slice(f.body.open, f.body.close))).map((f) => f.name);
    for (const m of code.matchAll(RE_TEST_CALL)) {
      const open = m.index + m[0].length - 1, close = closeOf(code, open);
      if (close < 0) continue;
      const cb = splitArgs(code, open + 1, close).at(-1);
      if (!cb || !/^(async\s*)?(\([^)]*\)|[\w$]+)\s*=>\s*\{|^(async\s+)?function\b/.test(cb.text)) continue;
      const arrow = code.indexOf('=>', cb.start), bOpen = code.indexOf('{', arrow >= 0 && arrow < cb.end ? arrow + 2 : cb.start);
      const bClose = bOpen < 0 ? -1 : closeOf(code, bOpen);
      if (bClose < 0) continue;
      const body = code.slice(bOpen + 1, bClose);
      for (let i = 0, depth = 0; i < body.length; i++) {
        const ch = body[i];
        if (ch === '{' || ch === '(' || ch === '[') depth++;
        else if (ch === '}' || ch === ')' || ch === ']') depth--;
        else if (depth === 0 && body.startsWith('return', i) && !/[\w$]/.test(body[i - 1] ?? '') && !/[\w$]/.test(body[i + 6] ?? '')) {
          add('tests/early-return', bOpen + 1 + i, 'the test returns early, so it can pass without asserting.'); break;
        }
      }
      if (!RE_ASSERT.test(body) && !assertingHelpers.some((h) => new RegExp(`(?<![\\w$.])${h.replace(/\$/g, '\\$')}\\s*\\(`).test(body))) {
        add('tests/no-assertion', m.index, 'the test asserts nothing.');
      }
    }
    if (code.includes('try')) for (const m of code.matchAll(RE_TRY)) {
      const open = m.index + m[0].length - 1, close = closeOf(code, open);
      if (close < 0 || !/\bassert|\bexpect\s*\(/.test(code.slice(open, close))) continue;
      const c = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(code.slice(close + 1));
      if (!c) continue;
      const cOpen = close + 1 + c[0].length - 1, cClose = closeOf(code, cOpen);
      if (cClose > 0 && !/\bthrow\b|\bassert\b|\bfail\b/.test(code.slice(cOpen, cClose)))
        add('tests/swallowed-assertion', m.index, 'The catch swallows an assertion failure.');
    }
  }
  if (code.includes('req') || code.includes('searchParams')) {
    for (const m of code.matchAll(RE_PATH_TRAV)) add('security/path-traversal', m.index, 'Request data flows into a file path.');
  }
  return out;
}
