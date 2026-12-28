// T4-REALITY Anti-Fake Gates (5 Lauren Tan Reality Checks, generalized MIT zero-dep module):
//   1. no-prod-stubs             refuses closed*/NO_*/stub*/fake*/NOT_WIRED/503 stubs in prod entrypoints (0 files = FAIL)
//   2. conformance-immutability  verifies SHA-256 lock on external specs/conformance/ so rewrite lanes cannot edit their oracle
//   3. real-io-ratio             classifies test suites into Tier A (real metal), Tier B (loopback twin), Tier C (in-memory)
//   4. non-vacuous-parity        rejects double-failure `a === b` false passes (null, [], {}, error, ok:false, status >= 400)
//   5. cross-binary-shadow-diff  enforces distinct pid, distinct binaryPath, and distinct baseUrl between primary and shadow
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isRecord } from '../contract/contract.api.ts';

export interface RealityFinding {
  readonly gate: 'no-prod-stubs' | 'conformance-lock' | 'real-io-ratio' | 'non-vacuous-parity' | 'cross-binary-shadow';
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

const NOT_WIRED_MARK = ['NOT', 'WIRED'].join('_');
const STUB_IDENT_RE = new RegExp(
  '\\b(NO_[A-Z][A-Z0-9_]*|closed[A-Z][A-Za-z0-9]*|' + NOT_WIRED_MARK + '|'
  + '(?:stub|fake|noop)(?:Client|Adapter|Port|Driver|Service|Relay|Mail|Vault|Store|Db|Handler|Provider|Api|Server|Backend)[A-Za-z0-9]*)\\b',
  'g',
);
const STUB_IDENT_TEST_RE = new RegExp(STUB_IDENT_RE.source);
const STUB_BODY_SIGNALS: readonly (readonly [RegExp, string])[] = [
  [/\bconfigured\s*:\s*false\b/, 'configured: false'],
  [/\blive\s*:\s*false\b/, 'live: false'],
  [/\bunavailable\s*\(/, '503 unavailable() factory'],
  [/new\s+ApiError\s*\(\s*(?:501|503)\b/, 'ApiError(501/503) factory'],
  [/['"`][^'"`]*\b(?:not (?:configured|connected|wired)|not_implemented)\b/i, 'not-wired refusal text'],
];
const TRANSITIVE_STUB_SIGNALS: readonly (readonly [RegExp, string])[] = [
  ...STUB_BODY_SIGNALS,
  [/\bstatus(?:Code)?\s*[:=]\s*(?:501|503)\b/, 'HTTP 501/503 stub status'],
  [/\.status\s*\(\s*(?:501|503)\s*\)/, 'HTTP 501/503 stub status'],
  [/\bwriteHead\s*\(\s*(?:501|503)\b/, 'HTTP 501/503 stub response'],
  [/new\s+Response\s*\([\s\S]{0,160}\bstatus\s*:\s*(?:501|503)\b/, 'HTTP 501/503 Response factory'],
  [new RegExp(`\\b${NOT_WIRED_MARK}\\b`), `${NOT_WIRED_MARK} marker`],
  [/\bfailure\s*\(\s*['"]permanent['"]/, "failure('permanent') stub"],
  [/\bverify\s*:\s*(?:async\s*)?\([^)]*\)\s*=>\s*(?:Promise\.resolve\s*\(\s*false\s*\)|false)\b/, 'verify always false'],
];
const REGEX_BEFORE = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '']);
const JS_KEYWORDS = new Set([
  'async', 'await', 'boolean', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else',
  'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'interface', 'let',
  'new', 'null', 'number', 'object', 'of', 'readonly', 'return', 'static', 'string', 'super', 'switch', 'this', 'throw',
  'true', 'try', 'type', 'typeof', 'undefined', 'unknown', 'var', 'void', 'while', 'yield',
]);

interface LexedSource { readonly path: string; readonly text: string; readonly code: string; readonly bare: string }
interface ImportBinding { readonly local: string; readonly imported: string; readonly from: string; readonly line: number }
interface SymbolDef { readonly name: string; readonly path: string; readonly line: number; readonly initBare: string; readonly initCode: string }
interface StubVerdict { readonly stub: boolean; readonly why: readonly string[]; readonly at: string }

function lexSource(text: string): { readonly code: string; readonly bare: string } {
  const code: string[] = [];
  const bare: string[] = [];
  const keep = (ch: string, mask: boolean): void => { bare.push(ch); code.push(mask && ch !== '\n' ? ' ' : ch); };
  const blank = (ch: string): void => { const b = ch === '\n' ? '\n' : ' '; bare.push(b); code.push(b); };
  const braces: number[] = [];
  let i = 0;
  let last = '';
  while (i < text.length) {
    const ch = text.charAt(i);
    const nx = text.charAt(i + 1);
    if (ch === '/' && nx === '/') {
      while (i < text.length && text.charAt(i) !== '\n') { blank(text.charAt(i)); i++; }
      continue;
    }
    if (ch === '/' && nx === '*') {
      blank(ch); blank(nx); i += 2;
      while (i < text.length && !(text.charAt(i) === '*' && text.charAt(i + 1) === '/')) { blank(text.charAt(i)); i++; }
      if (i < text.length) { blank('*'); blank('/'); i += 2; }
      continue;
    }
    if (ch === '/' && REGEX_BEFORE.has(last)) {
      keep(ch, false); i++;
      let inClass = false;
      while (i < text.length && text.charAt(i) !== '\n') {
        const c = text.charAt(i);
        if (c === '\\') { keep(c, true); if (i + 1 < text.length) keep(text.charAt(i + 1), true); i += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        keep(c, true); i++;
      }
      if (i < text.length && text.charAt(i) === '/') { keep('/', false); i++; }
      last = 'a';
      continue;
    }
    if (ch === "'" || ch === '"') {
      keep(ch, false); i++;
      while (i < text.length && text.charAt(i) !== ch && text.charAt(i) !== '\n') {
        if (text.charAt(i) === '\\') { keep('\\', true); i++; }
        if (i < text.length) { keep(text.charAt(i), true); i++; }
      }
      if (i < text.length) { keep(text.charAt(i), false); i++; }
      last = 'a';
      continue;
    }
    if (ch === '`' || (ch === '}' && braces.length > 0 && braces[braces.length - 1] === 0)) {
      if (ch === '}') braces.pop();
      keep(ch, false); i++;
      while (i < text.length && text.charAt(i) !== '`') {
        if (text.charAt(i) === '\\') { keep('\\', true); if (i + 1 < text.length) keep(text.charAt(i + 1), true); i += 2; continue; }
        if (text.charAt(i) === '$' && text.charAt(i + 1) === '{') { keep('$', false); keep('{', false); i += 2; braces.push(0); break; }
        keep(text.charAt(i), true); i++;
      }
      if (i < text.length && text.charAt(i) === '`') { keep('`', false); i++; last = 'a'; }
      continue;
    }
    if (braces.length > 0) {
      const top = braces.length - 1;
      if (ch === '{') braces[top] = (braces[top] ?? 0) + 1;
      else if (ch === '}') braces[top] = (braces[top] ?? 0) - 1;
    }
    keep(ch, false);
    if (!/\s/.test(ch)) last = /[A-Za-z0-9_$)\].]/.test(ch) ? 'a' : ch;
    i++;
  }
  return { code: code.join(''), bare: bare.join('') };
}

function readLexed(absPath: string, cache: Map<string, LexedSource>): LexedSource {
  const hit = cache.get(absPath);
  if (hit) return hit;
  const text = readFileSync(absPath, 'utf8');
  const src: LexedSource = { path: absPath, text, ...lexSource(text) };
  cache.set(absPath, src);
  return src;
}

function lineNumberAt(src: string, index: number): number {
  return src.slice(0, index).split('\n').length;
}

function quotedSpec(src: LexedSource, start: number, quote: string): string {
  const end = src.text.indexOf(quote, start);
  return end < 0 ? '' : src.text.slice(start, end);
}

function parseImports(src: LexedSource): readonly ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const m of src.code.matchAll(/\bimport\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])/g)) {
    if (m[1]) continue;
    const from = quotedSpec(src, m.index + m[0].length, m[3] ?? "'");
    const line = lineNumberAt(src.code, m.index);
    for (const part of (m[2] ?? '').split(',')) {
      const p = part.trim();
      if (!p || p.startsWith('type ')) continue;
      const [imported = '', local = imported] = p.split(/\s+as\s+/).map((s) => s.trim());
      if (imported && local) out.push({ local, imported, from, line });
    }
  }
  for (const m of src.code.matchAll(/\bimport\s+(type\s+)?\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])/g)) {
    if (m[1]) continue;
    const local = m[2] ?? '';
    const from = quotedSpec(src, m.index + m[0].length, m[3] ?? "'");
    if (local && from) out.push({ local, imported: '*', from, line: lineNumberAt(src.code, m.index) });
  }
  for (const m of src.code.matchAll(/\bimport\s+(?!type\s)([A-Za-z_$][\w$]*)\s+from\s*(['"])/g)) {
    const local = m[1] ?? '';
    const from = quotedSpec(src, m.index + m[0].length, m[2] ?? "'");
    if (local && from) out.push({ local, imported: 'default', from, line: lineNumberAt(src.code, m.index) });
  }
  return out;
}

function resolveModuleFile(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const base = resolve(dirname(fromFile), spec);
  const swapTs = /\.[cm]?js$/.test(base) ? [base.replace(/\.([cm]?)js$/, '.$1ts')] : [];
  const candidates = [
    base, ...swapTs,
    `${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`,
    join(base, 'index.ts'), join(base, 'index.mts'), join(base, 'index.js'), join(base, 'index.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

function scanBalancedEnd(code: string, start: number): number {
  let depth = 0;
  for (let i = start; i < code.length; i++) {
    const c = code.charAt(i);
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ';' && depth <= 0) return i;
    else if (c === '\n' && depth <= 0 && /^\n\s*(?:export|const|let|var|function|import|class|interface|type|async)\b/.test(code.slice(i, i + 40))) {
      return i;
    }
  }
  return code.length;
}

function scanBlockEnd(code: string, start: number): number {
  let depth = 0;
  let seenBrace = false;
  for (let i = start; i < code.length; i++) {
    const c = code.charAt(i);
    if (c === '{') { depth++; seenBrace = true; }
    else if (c === '}') {
      depth--;
      if (seenBrace && depth <= 0) return i + 1;
    }
  }
  return code.length;
}

function findAssignEq(code: string, start: number): number {
  let depth = 0;
  let angle = 0;
  for (let i = start; i < code.length; i++) {
    const c = code.charAt(i);
    const nx = code.charAt(i + 1);
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth = Math.max(0, depth - 1);
    else if (c === '<' && depth === 0) angle++;
    else if (c === '>' && angle > 0 && code.charAt(i - 1) !== '=') angle--;
    else if (c === '=' && depth === 0 && angle === 0 && nx !== '>' && nx !== '=') return i;
    else if (c === ';' && depth === 0) return -1;
  }
  return -1;
}

function findDefinition(src: LexedSource, name: string): SymbolDef | null {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (name === 'default') {
    const defRe = /(?:^|\n)\s*export\s+default\s+/g;
    const dm = defRe.exec(src.code);
    if (dm) {
      const start = dm.index + dm[0].length;
      const tail = src.code.slice(start);
      const end = /^(?:async\s+)?function\b/.test(tail) ? scanBlockEnd(src.code, start) : scanBalancedEnd(src.code, start);
      return {
        name, path: src.path, line: lineNumberAt(src.code, dm.index + dm[0].search(/\S/)),
        initBare: src.bare.slice(start, end), initCode: src.code.slice(start, end),
      };
    }
  }
  const varRe = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\b`, 'g');
  const vm = varRe.exec(src.code);
  if (vm) {
    const eq = findAssignEq(src.code, vm.index + vm[0].length);
    if (eq >= 0) {
      const start = eq + 1;
      const end = scanBalancedEnd(src.code, start);
      return {
        name, path: src.path, line: lineNumberAt(src.code, vm.index + vm[0].search(/\S/)),
        initBare: src.bare.slice(start, end), initCode: src.code.slice(start, end),
      };
    }
  }
  const fnRe = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s+${esc}\\s*\\(`, 'g');
  const fm = fnRe.exec(src.code);
  if (fm) {
    const start = fm.index + fm[0].search(/\S/);
    const end = scanBlockEnd(src.code, fm.index + fm[0].length);
    return {
      name, path: src.path, line: lineNumberAt(src.code, start),
      initBare: src.bare.slice(start, end), initCode: src.code.slice(start, end),
    };
  }
  return null;
}

function resolveExport(
  absPath: string | null,
  name: string,
  visited: Set<string>,
  cache: Map<string, LexedSource>,
  depth = 0,
): SymbolDef | null {
  if (!absPath || depth > 24) return null;
  const key = `${absPath}#${name}`;
  if (visited.has(key)) return null;
  visited.add(key);
  const src = readLexed(absPath, cache);
  const own = findDefinition(src, name);
  if (own) return own;
  for (const m of src.code.matchAll(/\bexport\s+(type\s+)?\{([^}]*)\}(?:\s*from\s*(['"]))?/g)) {
    if (m[1]) continue;
    const fromQuote = m[3];
    const spec = fromQuote ? quotedSpec(src, m.index + m[0].length, fromQuote) : '';
    for (const part of (m[2] ?? '').split(',')) {
      const p = part.trim();
      if (!p || p.startsWith('type ')) continue;
      const [orig = '', alias = orig] = p.split(/\s+as\s+/).map((s) => s.trim());
      if (alias !== name) continue;
      const nextFile = fromQuote ? resolveModuleFile(absPath, spec) : absPath;
      const found = resolveExport(nextFile, orig, visited, cache, depth + 1);
      if (found) return found;
    }
  }
  for (const m of src.code.matchAll(/\bexport\s+\*\s+from\s*(['"])/g)) {
    const spec = quotedSpec(src, m.index + m[0].length, m[1] ?? "'");
    const found = resolveExport(resolveModuleFile(absPath, spec), name, visited, cache, depth + 1);
    if (found) return found;
  }
  return null;
}

function codeIdentifiers(code: string): readonly string[] {
  const seen = new Set<string>();
  for (const m of code.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) {
    const id = m[0];
    if (!JS_KEYWORDS.has(id)) seen.add(id);
  }
  return [...seen];
}

function judgeDefinition(
  def: SymbolDef,
  repoRoot: string,
  seen: Set<string>,
  cache: Map<string, LexedSource>,
): StubVerdict {
  const at = `${relative(repoRoot, def.path)}:${def.line}`;
  const key = `${def.path}#${def.name}`;
  if (seen.has(key) || seen.size > 64) return { stub: false, why: [], at };
  seen.add(key);
  const why: string[] = [];
  if (STUB_IDENT_TEST_RE.test(def.name)) why.push(`stub symbol "${def.name}"`);
  for (const [re, label] of TRANSITIVE_STUB_SIGNALS) {
    if (re.test(def.initBare)) why.push(label);
  }
  const src = readLexed(def.path, cache);
  const bindings = parseImports(src);
  const byLocal = new Map(bindings.map((b) => [b.local, b]));
  for (const id of codeIdentifiers(def.initCode)) {
    if (id === def.name) continue;
    const localDef = findDefinition(src, id);
    const imp = byLocal.get(id);
    if (localDef) {
      const v = judgeDefinition(localDef, repoRoot, seen, cache);
      if (v.stub) why.push(`built from ${id} (${v.at}: ${v.why.join(', ')})`);
      continue;
    }
    if (!imp) continue;
    if (imp.imported === '*') {
      const nsRe = new RegExp(`\\b${id.replace(/\$/g, '\\$')}\\.([A-Za-z_$][\\w$]*)`, 'g');
      for (const nm of def.initCode.matchAll(nsRe)) {
        const prop = nm[1] ?? '';
        const target = resolveExport(resolveModuleFile(def.path, imp.from), prop, new Set(), cache);
        if (!target) continue;
        const v = judgeDefinition(target, repoRoot, seen, cache);
        if (v.stub) why.push(`built from ${id}.${prop} (${v.at}: ${v.why.join(', ')})`);
      }
      continue;
    }
    const target = resolveExport(resolveModuleFile(def.path, imp.from), imp.imported, new Set(), cache);
    if (target) {
      const v = judgeDefinition(target, repoRoot, seen, cache);
      if (v.stub) why.push(`built from ${id} (${v.at}: ${v.why.join(', ')})`);
    } else if (STUB_IDENT_TEST_RE.test(imp.imported)) {
      why.push(`built from stub import ${imp.imported}`);
    }
  }
  return { stub: why.length > 0, why: [...new Set(why)], at };
}

function firstUsageLine(code: string, name: string, declLine: number): number {
  const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
  for (const m of code.matchAll(re)) {
    const ln = lineNumberAt(code, m.index);
    if (ln !== declLine) return ln;
  }
  return declLine;
}

/** Gate 1: Refuse stubs wired into declared production entrypoints, following transitive re-exports and composite ports. */
export function scanProdStubs(
  repoRoot: string,
  entrypointRelPaths: readonly string[],
  allow: readonly { readonly file: string; readonly symbol: string; readonly why: string }[] = [],
): readonly RealityFinding[] {
  const findings: RealityFinding[] = [];
  if (entrypointRelPaths.length === 0) {
    return [{
      gate: 'no-prod-stubs', file: '<config>', line: 1, code: 'NO_ENTRYPOINTS',
      message: 'No prod entrypoints declared; a gate scanning 0 files never passes.',
    }];
  }
  const cache = new Map<string, LexedSource>();
  const isAllowed = (rel: string, sym: string): boolean => allow.some((a) => a.file === rel && a.symbol === sym && a.why.trim().length >= 10);
  for (const rel of entrypointRelPaths) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) {
      findings.push({ gate: 'no-prod-stubs', file: rel, line: 1, code: 'MISSING_ENTRYPOINT', message: `Declared prod entrypoint missing: ${rel}` });
      continue;
    }
    const src = readLexed(abs, cache);
    for (const m of src.code.matchAll(STUB_IDENT_RE)) {
      const sym = m[1] ?? '';
      if (isAllowed(rel, sym)) continue;
      findings.push({
        gate: 'no-prod-stubs', file: rel, line: lineNumberAt(src.code, m.index),
        code: 'PROD_STUB_SYMBOL', message: `Prod entrypoint references stub symbol "${sym}". Wire real I/O or document an allow exception.`,
      });
    }
    for (const [re, label] of STUB_BODY_SIGNALS) {
      const hit = re.exec(src.bare);
      if (hit) {
        findings.push({
          gate: 'no-prod-stubs', file: rel, line: lineNumberAt(src.bare, hit.index),
          code: 'PROD_STUB_SIGNAL', message: `Prod entrypoint contains stub signal (${label}).`,
        });
      }
    }
    const reportedTransitive = new Set<string>();
    const reportTransitive = (sym: string, line: number, verdict: StubVerdict): void => {
      if (isAllowed(rel, sym) || reportedTransitive.has(sym)) return;
      reportedTransitive.add(sym);
      findings.push({
        gate: 'no-prod-stubs', file: rel, line, code: 'PROD_TRANSITIVE_STUB',
        message: `Prod entrypoint wires transitive stub "${sym}" (${verdict.at}: ${verdict.why.join('; ')}).`,
      });
    };
    for (const b of parseImports(src)) {
      if (isAllowed(rel, b.local) || isAllowed(rel, b.imported)) continue;
      if (b.imported === '*') {
        const nsRe = new RegExp(`\\b${b.local.replace(/\$/g, '\\$')}\\.([A-Za-z_$][\\w$]*)`, 'g');
        for (const nm of src.code.matchAll(nsRe)) {
          const prop = nm[1] ?? '';
          const def = resolveExport(resolveModuleFile(abs, b.from), prop, new Set(), cache);
          if (!def) continue;
          const v = judgeDefinition(def, repoRoot, new Set(), cache);
          if (v.stub) reportTransitive(`${b.local}.${prop}`, lineNumberAt(src.code, nm.index), v);
        }
        continue;
      }
      const def = resolveExport(resolveModuleFile(abs, b.from), b.imported, new Set(), cache);
      const line = firstUsageLine(src.code, b.local, b.line);
      if (def) {
        const v = judgeDefinition(def, repoRoot, new Set(), cache);
        if (v.stub) reportTransitive(b.local, line, v);
      } else if (STUB_IDENT_TEST_RE.test(b.imported) && !STUB_IDENT_TEST_RE.test(b.local)) {
        reportTransitive(b.local, line, { stub: true, why: [`aliased stub import "${b.imported}"`], at: b.from });
      }
    }
    for (const m of src.code.matchAll(/\bexport\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])/g)) {
      if (m[1]) continue;
      const spec = quotedSpec(src, m.index + m[0].length, m[3] ?? "'");
      const line = lineNumberAt(src.code, m.index);
      for (const part of (m[2] ?? '').split(',')) {
        const p = part.trim();
        if (!p || p.startsWith('type ')) continue;
        const [orig = '', alias = orig] = p.split(/\s+as\s+/).map((s) => s.trim());
        if (isAllowed(rel, alias) || isAllowed(rel, orig)) continue;
        const def = resolveExport(resolveModuleFile(abs, spec), orig, new Set(), cache);
        if (!def) continue;
        const v = judgeDefinition(def, repoRoot, new Set(), cache);
        if (v.stub) reportTransitive(alias, line, v);
      }
    }
  }
  return findings;
}

/** Gate 2: Verify SHA-256 immutability lock on external conformance specs so rewrite lanes cannot edit their oracle. */
export function verifyConformanceLock(
  repoRoot: string,
  lock: Readonly<Record<string, string>>,
): readonly RealityFinding[] {
  const entries = Object.entries(lock);
  if (entries.length === 0) {
    return [{ gate: 'conformance-lock', file: 'specs/conformance', line: 1, code: 'EMPTY_CONFORMANCE_LOCK', message: 'Conformance lock has 0 files.' }];
  }
  const findings: RealityFinding[] = [];
  for (const [rel, expectedSha] of entries) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) {
      findings.push({ gate: 'conformance-lock', file: rel, line: 1, code: 'CONFORMANCE_MISSING', message: `Locked conformance file missing: ${rel}` });
      continue;
    }
    const gotSha = createHash('sha256').update(readFileSync(abs)).digest('hex');
    if (gotSha !== expectedSha) {
      findings.push({
        gate: 'conformance-lock', file: rel, line: 1, code: 'CONFORMANCE_TAMPERED',
        message: `Locked conformance file modified (expected ${expectedSha.slice(0, 12)}, got ${gotSha.slice(0, 12)}).`,
      });
    }
  }
  return findings;
}

export type TestTier = 'A-real-metal' | 'B-loopback-twin' | 'C-in-memory';
export interface TestTierReport {
  readonly total: number;
  readonly tierA: number;
  readonly tierB: number;
  readonly tierC: number;
  readonly realIoRatio: number;
  readonly files: readonly { readonly file: string; readonly tier: TestTier }[];
  readonly findings: readonly RealityFinding[];
}

const TIER_A_RE = /\b(initdb|postgres|pg_ctl|psql|chromium|playwright|cdp|ffmpeg|127\.0\.0\.1|localhost:\d+|spawnSync|execFileSync)\b/i;
const TIER_B_RE = /\b(createServer|http\.request|fetch\(|loopback|twin|wireDiff|shadow)\b/i;
const SUPERUSER_PG_RE = /postgres:\/\/postgres[:@]|-U\s+postgres\b|user:\s*['"]postgres['"]/;
const RESTRICTED_ROLE_RE = /\b(SET\s+ROLE|CREATE\s+ROLE|app_user|restricted_role|GRANT\s+)/i;

/** Gate 3: Classify test files into Tier A / B / C so mock-only suites cannot masquerade as production reality. */
export function classifyTestTiers(
  repoRoot: string,
  testRelPaths: readonly string[],
  opts: { readonly minTierA?: number } = {},
): TestTierReport {
  const minTierA = opts.minTierA ?? 1;
  const files: Array<{ file: string; tier: TestTier }> = [];
  const findings: RealityFinding[] = [];
  let tierA = 0;
  let tierB = 0;
  let tierC = 0;
  for (const rel of testRelPaths) {
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const src = readFileSync(abs, 'utf8');
    let tier: TestTier = 'C-in-memory';
    if (TIER_A_RE.test(src)) { tier = 'A-real-metal'; tierA++; }
    else if (TIER_B_RE.test(src)) { tier = 'B-loopback-twin'; tierB++; }
    else { tierC++; }
    files.push({ file: rel, tier });
    if (SUPERUSER_PG_RE.test(src) && !RESTRICTED_ROLE_RE.test(src)) {
      findings.push({
        gate: 'real-io-ratio', file: rel, line: 1, code: 'PG_SUPERUSER_ONLY',
        message: 'DB test connects as postgres superuser without verifying a restricted app role (hides missing GRANTs/RLS).',
      });
    }
  }
  const total = files.length;
  if (tierA < minTierA) {
    findings.push({
      gate: 'real-io-ratio', file: '<tests>', line: 1, code: 'INSUFFICIENT_TIER_A',
      message: `Only ${tierA} Tier-A real-metal test file(s) found (minimum ${minTierA} required for T4-REALITY).`,
    });
  }
  return {
    total, tierA, tierB, tierC,
    realIoRatio: total === 0 ? 0 : Number(((tierA + tierB) / total).toFixed(3)),
    files, findings,
  };
}

/** Gate 4: Detect vacuous answers (null, empty, false, error envelope, 4xx/5xx) so double-failure parity never passes. */
export function isVacuous(v: unknown): boolean {
  if (v === null || v === undefined || v === '' || v === false || (typeof v === 'number' && Number.isNaN(v))) return true;
  if (Array.isArray(v)) return v.every(isVacuous);
  if (!isRecord(v)) return false;
  if (v['ok'] === false || 'error' in v || (typeof v['status'] === 'number' && v['status'] >= 400)) return true;
  if ('data' in v && Object.keys(v).length <= 2) return isVacuous(v['data']);
  return Object.values(v).every(isVacuous);
}

export type ParityVerdict = 'PASS' | 'DIFF' | 'VACUOUS';

export function nonVacuousMatch(a: unknown, b: unknown): { readonly verdict: ParityVerdict; readonly why: string } {
  if (JSON.stringify(a) !== JSON.stringify(b)) return { verdict: 'DIFF', why: 'primary and shadow outputs differ' };
  if (isVacuous(a) || isVacuous(b)) return { verdict: 'VACUOUS', why: 'both sides returned vacuous/failed output; equal because both did nothing' };
  return { verdict: 'PASS', why: 'equal and non-vacuous' };
}

export function assertNonVacuousMatch(a: unknown, b: unknown, label = 'parity'): void {
  const res = nonVacuousMatch(a, b);
  if (res.verdict !== 'PASS') throw new Error(`${label}: ${res.verdict}: ${res.why}`);
}

export interface ShadowTarget {
  readonly label: string;
  readonly pid: number;
  readonly binaryPath: string;
  readonly baseUrl: string;
}

/** Gate 5: Refuse self-comparing shadow diffs by requiring distinct PID, distinct binaryPath, and distinct baseUrl. */
export function assertDistinctShadowBinaries(primary: ShadowTarget, shadow: ShadowTarget): readonly RealityFinding[] {
  const findings: RealityFinding[] = [];
  if (!Number.isInteger(primary.pid) || !Number.isInteger(shadow.pid) || primary.pid <= 0 || shadow.pid <= 0) {
    findings.push({
      gate: 'cross-binary-shadow', file: '<shadow>', line: 1, code: 'INVALID_PID',
      message: 'Both primary and shadow must report positive OS PIDs.',
    });
  } else if (primary.pid === shadow.pid) {
    findings.push({
      gate: 'cross-binary-shadow', file: '<shadow>', line: 1, code: 'SAME_PID',
      message: `Self-comparison blocked: primary and shadow share PID ${primary.pid}.`,
    });
  }
  if (resolve(primary.binaryPath) === resolve(shadow.binaryPath)) {
    findings.push({
      gate: 'cross-binary-shadow', file: primary.binaryPath, line: 1, code: 'SAME_BINARY',
      message: `Self-comparison blocked: primary and shadow share binaryPath ${primary.binaryPath}.`,
    });
  }
  if (primary.baseUrl.replace(/\/+$/, '') === shadow.baseUrl.replace(/\/+$/, '')) {
    findings.push({
      gate: 'cross-binary-shadow', file: '<shadow>', line: 1, code: 'SAME_BASE_URL',
      message: `Self-comparison blocked: primary and shadow share baseUrl ${primary.baseUrl}.`,
    });
  }
  return findings;
}

/** Hash helper for generating specs/conformance/ SHA-256 lock manifests. */
export function buildConformanceLock(repoRoot: string, relPaths: readonly string[]): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of relPaths.toSorted()) {
    out[rel] = createHash('sha256').update(readFileSync(join(repoRoot, rel))).digest('hex');
  }
  return out;
}
