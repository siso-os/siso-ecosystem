// What breaks a cached prompt prefix. A prefix is reused only while its bytes are identical, so a clock read, a random
// value or a key order that can differ between loads re-bills every token after it at the full input price.
//   volatile-time  a clock read reaching prompt text: `new Date()`, `Date.now()`, `!`date``, `$(date)`, `{{now}}`
//   entropy        a value that differs per call: `Math.random()`, `randomUUID()`, `process.pid`, `$RANDOM`, `{{uuid}}`
//   unsorted-keys  Object.keys/entries/values or readdir feeding prompt text with no sort in the same statement; for...in
//   over-budget    AGENTS.md or CLAUDE.md over 8 KB or 100 lines; SKILL.md over 120 lines
// Code is checked inside exported prompt builders (a name made of prompt, preamble or instruction words, or system
// message/text/block, boot prefix/context, cache prefix) or across a whole file passed with --prompts.
import { extent, lineOf, maskCode, maskMarkdown, statement } from './mask.ts';

export type Code = 'volatile-time' | 'entropy' | 'unsorted-keys' | 'over-budget' | 'price-drift';
export interface Finding { readonly code: Code; readonly file: string; readonly line: number; readonly message: string; readonly fix: string }

export const FIX: Readonly<Record<Code, string>> = {
  'volatile-time': 'pass the date in as a parameter, or put it in the last user turn, after the cached prefix',
  entropy: 'derive the value from stable input (a content hash), or move it after the cached prefix',
  'unsorted-keys': 'sort the keys first (Object.keys(x).toSorted(), readdirSync(d).toSorted())',
  'over-budget': 'move detail into a linked doc or a machine-read registry; keep the prompt file a map',
  'price-drift': 'compare the cache multipliers with the current provider pricing',
};

const CLOCK: readonly (readonly [RegExp, string])[] = [
  [/\bnew\s+Date\s*\(\s*\)/g, 'new Date()'], [/(?<!\bnew\s+)(?<!\.)\bDate\s*\(\s*\)/g, 'Date()'],
  [/\bDate\.now\s*\(/g, 'Date.now()'], [/\bperformance\.now\s*\(/g, 'performance.now()'],
  [/\bTemporal\.Now\b/g, 'Temporal.Now'], [/\bprocess\.(?:hrtime|uptime)\b/g, 'process.hrtime/uptime'],
];
const RANDOM: readonly (readonly [RegExp, string])[] = [
  [/\bMath\.random\s*\(/g, 'Math.random()'], [/\brandomUUID\s*\(/g, 'randomUUID()'], [/\bgetRandomValues\s*\(/g, 'getRandomValues()'],
  [/\brandom(?:Bytes|Int)\s*\(/g, 'randomBytes()/randomInt()'], [/\bnanoid\s*\(/g, 'nanoid()'], [/\bprocess\.pid\b/g, 'process.pid'],
];
const KEYS = /\bObject\.(?:keys|entries|values)\s*\(|\breaddir(?:Sync)?\s*\(/g;
const FOR_IN = /\bfor\s*\(\s*(?:const|let|var)\s+[\w$]+\s+in\b/g;
const SORTED = /\b(?:sort|toSorted|sorted|sortBy)\s*\(/;
const DECL = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+|var\s+)([A-Za-z_$][\w$]*)/gm;
const CANDIDATE = /prompt|preamble|instruction|system|boot|cache|messages/i;
const VALUE = /\b([\w$]*(?:prompt|instructions|system|messages)[\w$]*)["']?\s*(?::\s*string\s*)?(?:=(?![=>])|:)\s*/gi;
const PY_CLOCK = new RegExp(
  '\\b(?:(?:datetime\\.)?(?:datetime\\.(?:utc)?now|date\\.today|datetime\\.today)|time\\.(?:time|gmtime|localtime))\\s*\\('
  + '|\\btime\\.strftime\\s*\\([^,)]*\\)',
  'g',
);
const PY_RANDOM = /\b(?:(?:uuid\.)?uuid[14]|random\.\w+|secrets\.token_\w+|os\.urandom)\s*\(/g;
const PROMPT_WORDS: ReadonlySet<string> = new Set(['prompt', 'prompts', 'preamble', 'instruction', 'instructions']);
const PAIRS: readonly (readonly [string, string])[] = [
  ['system', 'message'], ['system', 'text'], ['system', 'block'], ['boot', 'prefix'], ['boot', 'context'], ['cache', 'prefix'],
];

const words = (name: string): string[] =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
export const isPromptName = (name: string): boolean => {
  const w = words(name);
  return w.some((x) => PROMPT_WORDS.has(x)) || PAIRS.some(([a, b]) => w.includes(a) && w.includes(b));
};

function dedupe(fs: readonly Finding[]): Finding[] {
  const seen = new Map<string, Finding>();
  for (const f of fs) {
    const key = `${f.code} ${f.line}`;
    if (!seen.has(key)) seen.set(key, f);
  }
  return [...seen.values()].toSorted((a, b) => a.line - b.line || a.code.localeCompare(b.code));
}

function arrayObjects(code: string, from: number, to: number): { from: number; to: number }[] {
  const start = code.indexOf('[', from);
  if (start < 0 || start >= to) return [];
  const items: { from: number; to: number }[] = [];
  let depth = 0, objStart = -1;
  for (let i = start; i < to; i++) {
    const c = code[i] ?? '';
    if (c === '[' || c === '(') depth++;
    else if (c === ']' || c === ')') {
      depth--;
      if (depth === 0) break;
    } else if (c === '{') {
      if (depth === 1) objStart = i;
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 1 && objStart >= 0) {
        items.push({ from: objStart, to: i + 1 });
        objStart = -1;
      }
    }
  }
  return items;
}

function messagesCachedSpans(code: string, src: string, from: number, to: number): { name: string; from: number; to: number }[] {
  const items = arrayObjects(code, from, to);
  if (!items.length) return [{ name: 'messages', from, to }];
  const kept: { name: string; from: number; to: number }[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    const raw = src.slice(item.from, item.to);
    const isLast = i === items.length - 1;
    const isUser = /["']?\brole["']?\s*[:=]\s*["']user["']/i.test(raw);
    const hasCache = /["']?\bcache_control["']?\s*[:=]/.test(raw);
    if (isLast && isUser && !hasCache) continue;
    kept.push({ name: 'messages', from: item.from, to: item.to });
  }
  return kept;
}

// Only scan the value of a prompt field. A sibling request id or a trailing uncached user turn can vary freely.
function promptSpans(code: string, python: boolean, src: string) {
  const spans = [...code.matchAll(DECL)].filter((m) => isPromptName(m[1] ?? ''))
    .map((m) => ({ name: m[1] ?? '', from: m.index, to: extent(code, m.index) }));
  for (const m of code.matchAll(VALUE)) {
    const name = m[1] ?? '';
    if (!isPromptName(name) && !/^(system|messages)$/i.test(name)) continue;
    if (!python && /:\s*$/.test(code.slice(Math.max(0, m.index - 12), m.index))) continue;
    const from = m.index + m[0].length;
    const to = extent(code, from, true);
    if (spans.some((s) => s.from <= from && from < s.to)) continue;
    if (/^messages$/i.test(name)) {
      if (!/\b(?:role|content)\b/.test(src.slice(from, to))) continue;
      spans.push(...messagesCachedSpans(code, src, from, to));
    } else {
      spans.push({ name, from, to });
    }
  }
  if (python) for (const m of code.matchAll(/^([ \t]*)(?:async +)?def +(\w+)\s*\(/gm)) {
    const name = m[2] ?? '';
    if (!isPromptName(name)) continue;
    const next = new RegExp(`\\n[ \\t]{0,${m[1]?.length ?? 0}}\\S`).exec(code.slice(m.index));
    spans.push({ name, from: m.index, to: next ? m.index + next.index : code.length });
  }
  return spans;
}

interface Taint { readonly code: 'volatile-time' | 'entropy'; readonly what: string; readonly at: number }

function taintedVars(code: string, python: boolean): Map<string, Taint> {
  const vars = new Map<string, Taint>();
  const assign = python
    ? /^[ \t]*([A-Za-z_]\w*)\s*(?::[^=\n]+)?=\s*([^\n]+)/gm
    : /(?:^|[;\n{])\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*([^;\n]+)/gm;
  for (const m of code.matchAll(assign)) {
    const id = m[1] ?? '', rhs = m[2] ?? '';
    if (!id || isPromptName(id) || /^(?:system|messages)$/i.test(id)) continue;
    if (python) {
      const clk = PY_CLOCK.exec(rhs); PY_CLOCK.lastIndex = 0;
      if (clk) { vars.set(id, { code: 'volatile-time', what: clk[0].endsWith(')') ? clk[0] : `${clk[0]})`, at: m.index }); continue; }
      const rnd = PY_RANDOM.exec(rhs); PY_RANDOM.lastIndex = 0;
      if (rnd) vars.set(id, { code: 'entropy', what: `${rnd[0]})`, at: m.index });
    } else {
      const clk = CLOCK.find(([rx]) => { const ok = rx.test(rhs); rx.lastIndex = 0; return ok; });
      if (clk) { vars.set(id, { code: 'volatile-time', what: clk[1], at: m.index }); continue; }
      const rnd = RANDOM.find(([rx]) => { const ok = rx.test(rhs); rx.lastIndex = 0; return ok; });
      if (rnd) vars.set(id, { code: 'entropy', what: rnd[1], at: m.index });
    }
  }
  return vars;
}

function shadowedParams(body: string): ReadonlySet<string> {
  const header = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s*\*?\s*[\w$]*|def\s+\w+)\s*\(([^)]*)\)/.exec(body)?.[1];
  if (!header) return new Set();
  return new Set([...header.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)].map((m) => m[1] ?? ''));
}

export function lintCode(file: string, src: string, whole: boolean): Finding[] {
  const python = file.endsWith('.py');
  const promptFile = python && /(?:^|\/)prompts?(?:\/|\.py$)/i.test(file);
  if (!whole && !promptFile && !CANDIDATE.test(src)) return [];
  const code = maskCode(src, python);
  const spans = whole || promptFile ? [{ name: file, from: 0, to: code.length }] : promptSpans(code, python, src);
  const tainted = whole || promptFile ? new Map<string, Taint>() : taintedVars(code, python);
  const out: Finding[] = [];
  const at = (c: Code, i: number, message: string): void => { out.push({ code: c, file, line: lineOf(src, i), message, fix: FIX[c] }); };
  for (const { name, from, to } of spans) {
    const body = code.slice(from, to);
    const params = shadowedParams(body);
    for (const [id, info] of tainted) {
      if (params.has(id) || (info.at >= from && info.at < to)) continue;
      const ref = new RegExp(`(?<!\\.)\\b${id}\\b(?!\\s*:)`, 'g');
      for (const m of body.matchAll(ref)) {
        at(info.code, from + m.index, `${id} (from ${info.what}) in prompt builder ${name}: the prefix changes on every call`);
      }
    }
    if (python) {
      for (const m of body.matchAll(PY_CLOCK)) {
        const what = m[0].endsWith(')') ? m[0] : `${m[0]})`;
        at('volatile-time', from + m.index, `${what} in prompt builder ${name}`);
      }
      for (const m of body.matchAll(PY_RANDOM)) at('entropy', from + m.index, `${m[0]}) in prompt builder ${name}`);
      continue;
    }
    for (const [rx, what] of CLOCK) {
      for (const m of body.matchAll(rx)) at('volatile-time', from + m.index, `${what} in prompt builder ${name}: the prefix changes on every call`);
    }
    for (const [rx, what] of RANDOM) {
      for (const m of body.matchAll(rx)) at('entropy', from + m.index, `${what} in prompt builder ${name}: the prefix changes on every call`);
    }
    for (const m of body.matchAll(KEYS)) {
      const fn = m[0].replace(/\s*\($/, '');
      if (!SORTED.test(statement(code, from + m.index))) {
        at('unsorted-keys', from + m.index, `${fn}() feeds prompt builder ${name} unsorted: the order can differ between loads`);
      }
    }
    for (const m of body.matchAll(FOR_IN)) at('unsorted-keys', from + m.index, `for...in in prompt builder ${name} walks keys unsorted`);
  }
  return dedupe(out);
}

const INJECT = /!`([^`\n]+)`/g;
const CLOCK_CMD = /(?:^|[\s;|&(`])g?date\b|\$EPOCH(?:SECONDS|REALTIME)\b|\$SECONDS\b/;
const RANDOM_CMD = /(?:^|[\s;|&(`])(?:uuidgen|mktemp)\b|\$RANDOM\b|\/dev\/u?random|openssl\s+rand\b/;
const MD_CLOCK: readonly (readonly [RegExp, string])[] = [
  [/\$\(\s*g?date\b/g, '$(date)'], [/\{\{\s*(?:date|now|today|time|timestamp|datetime|current_?date)\b[^}]*\}\}/gi, 'a {{date}} template'],
  [/\$\{[^}]*(?:new\s+Date\s*\(\s*\)|Date\.now\s*\()[^}]*\}/g, 'a ${new Date()} interpolation'],
];
const MD_RANDOM: readonly (readonly [RegExp, string])[] = [
  [/\$\(\s*(?:uuidgen|mktemp)\b/g, '$(uuidgen)'], [/\$RANDOM\b/g, '$RANDOM'], [/\{\{\s*(?:uuid|random|nonce)\b[^}]*\}\}/gi, 'a {{uuid}} template'],
  [/\$\{[^}]*(?:Math\.random|randomUUID)\s*\([^}]*\}/g, 'a ${Math.random()} interpolation'],
];

/** Markdown findings: a `!`cmd`` injection reading the clock or entropy (anywhere, fences too: the loader runs it), and
 * templates or substitutions outside code (code spans and fenced blocks only quote them). */
export function lintMarkdown(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const at = (c: Code, i: number, message: string): void => { out.push({ code: c, file, line: lineOf(text, i), message, fix: FIX[c] }); };
  for (const m of text.matchAll(INJECT)) {
    const cmd = m[1] ?? '';
    if (CLOCK_CMD.test(cmd)) at('volatile-time', m.index, `!\`${cmd}\` injects the clock into the prompt at load`);
    else if (RANDOM_CMD.test(cmd)) at('entropy', m.index, `!\`${cmd}\` injects a fresh random value into the prompt at load`);
  }
  const masked = maskMarkdown(text);
  for (const [rx, what] of MD_CLOCK) for (const m of masked.matchAll(rx)) at('volatile-time', m.index, `${what} puts the clock in the prompt`);
  for (const [rx, what] of MD_RANDOM) for (const m of masked.matchAll(rx)) at('entropy', m.index, `${what} puts a random value in the prompt`);
  return dedupe(out);
}

export const MEMORY_BYTES = 8192;
export const MEMORY_LINES = 100;
export const SKILL_LINES = 120;

export function budget(file: string, text: string): Finding[] {
  const memory = /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(file);
  const cap = memory ? MEMORY_LINES : /(?:^|\/)SKILL\.md$/.test(file) ? SKILL_LINES : null;
  if (cap === null) return [];
  const lines = text.replace(/\n$/, '').split('\n').length;
  const bytes = Buffer.byteLength(text);
  const out: Finding[] = [];
  if (lines > cap) out.push({ code: 'over-budget', file, line: cap + 1, message: `${lines} lines over the ${cap}-line budget`, fix: FIX['over-budget'] });
  if (memory && bytes > MEMORY_BYTES) {
    const line = lineOf(text, Buffer.from(text).subarray(0, MEMORY_BYTES).toString('utf8').length);
    out.push({ code: 'over-budget', file, line, message: `${bytes} bytes over the ${MEMORY_BYTES}-byte budget (8 KB)`, fix: FIX['over-budget'] });
  }
  return out;
}
