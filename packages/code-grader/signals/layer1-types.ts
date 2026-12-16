// Layer 1 · Type & data-shape discipline (14 signals). The compiler is the cheapest proof a codebase has: these
// measure how much of it is switched on, and how often the code tells the compiler to stop checking.
import { posix } from 'node:path';
import { byCount, byDensity, byParts, byRatio, hitsIn, isRecord, lineOf, matchClose, na, out, scan } from '../kit/index.ts';
import type { Facts, Hit, Signal, SourceFile } from '../kit/index.ts';
import { CORE_PATH, MONEY_FIELD, MONEY_WORD, def } from './def.ts';

const STRICT_FLAGS = ['strict', 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'noImplicitOverride', 'useUnknownInCatchVariables'];

function compilerOptions(f: Facts, rel: string, depth = 0): Record<string, unknown> {
  const cfg = f.json(rel);
  if (!isRecord(cfg) || depth > 4) return {};
  const own = isRecord(cfg['compilerOptions']) ? cfg['compilerOptions'] : {};
  const ext = cfg['extends'];
  const parentRel = typeof ext === 'string' && ext.startsWith('.') ? posix.normalize(posix.join(posix.dirname(rel), ext.endsWith('.json') ? ext :
    `${ext}.json`)) : '';
  return { ...(parentRel === '' ? {} : compilerOptions(f, parentRel, depth + 1)), ...own };
}

/** The code view with `import ... from` / `export ... from` clauses blanked, so `{ a as b }` is not a cast. */
function withoutModuleClauses(f: SourceFile): string {
  return f.code.replace(/(?:^|\n)[ \t]*(?:import|export)\b[^;]*?\bfrom\b/g, (m) => m.replace(/[^\n]/g, ' '));
}

const CAST = /(?<=[\w$)\]}>'"`])\s+as\s+(?!const\b)[\w$({[]/g;
/** In .tsx, JSX text ("signed in as {name}") is not blanked, so a cast there must name a type. */
const JSX_SAFE_CAST = new RegExp([
  /(?<=[\w$)\]}>'"`])\s+as\s+(?!const\b)/.source,
  /(?:[A-Z]|(?:unknown|string|number|boolean|bigint|typeof|keyof|readonly|any|never|Record|Array)\b|\[)/.source,
].join(''), 'g');

function castHits(f: SourceFile): Hit[] {
  const text = withoutModuleClauses(f);
  const re = f.ui ? JSX_SAFE_CAST : CAST;
  return [...text.matchAll(re)].map((m) => ({ file: f.rel, line: lineOf(f, m.index) }));
}

function switchHits(files: readonly SourceFile[]): { readonly total: number; readonly bad: Hit[] } {
  let total = 0;
  const bad: Hit[] = [];
  for (const f of files) {
    for (const m of f.code.matchAll(/\bswitch\s*\(/g)) {
      const close = matchClose(f.code, m.index + m[0].length - 1);
      const open = close < 0 ? -1 : f.code.indexOf('{', close);
      const end = open < 0 ? -1 : matchClose(f.code, open);
      if (end < 0) continue;
      total += 1;
      if (!/\bdefault\s*:/.test(f.code.slice(open, end))) bad.push({ file: f.rel, line: lineOf(f, m.index) });
    }
  }
  return { total, bad };
}

function exportedReturnTypes(files: readonly SourceFile[]): { readonly total: number; readonly bad: Hit[] } {
  let total = 0;
  const bad: Hit[] = [];
  const re = /\bexport\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*[\w$]*\s*(?:<[^>]*>)?\s*\(|\bexport\s+const\s+[\w$]+\s*=\s*(?:async\s*)?\(/g;
  for (const f of files) {
    for (const m of f.code.matchAll(re)) {
      const close = matchClose(f.code, m.index + m[0].length - 1);
      if (close < 0) continue;
      const after = f.code.slice(close + 1, close + 40).trimStart();
      if (!m[0].includes('function') && !/^(?::|=>)/.test(after)) continue;
      total += 1;
      if (!after.startsWith(':')) bad.push({ file: f.rel, line: lineOf(f, m.index) });
    }
  }
  return { total, bad };
}

export const LAYER1: readonly Signal[] = [
  def(1, 1, 'tsconfig-strict-flags', 'Strict tsconfig flags',
    'all 5 of strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes, noImplicitOverride, useUnknownInCatchVariables',
    'Turn the missing flags on in the root tsconfig.json and fix what the compiler finds.', (f) => {
      if (f.code.length === 0) return na('no TypeScript');
      if (!f.byRel.has('tsconfig.json')) return out(0, 'no root tsconfig.json', [{ file: 'tsconfig.json', line: 0 }], 5);
      const o = compilerOptions(f, 'tsconfig.json');
      const on = (k: string): boolean => o[k] === true || (k === 'useUnknownInCatchVariables' && o['strict'] === true && o[k] !== false);
      return byParts(STRICT_FLAGS.map(on), 'strict flags on', STRICT_FLAGS.filter((k) => !on(k)).map(() => ({ file: 'tsconfig.json', line: 1 })));
    }),
  def(1, 2, 'any-density', '`any` density in production code', '< 0.2 per kLOC (0 at 2/kLOC)',
    'Replace `any` with `unknown` and narrow, or name the precise type.', (f) =>
      byDensity(scan(f.prod, /(?:[:<,|&(]|\bas)\s*any\b(?![\w$])|\bany\[\]/g), f.prodLoc, 2, '`any`')),
  def(1, 3, 'as-cast-density', '`as` cast density (excluding `as const`)', '< 1 per kLOC (0 at 10/kLOC)',
    'Narrow with a type guard or `satisfies`; a cast tells the compiler to stop checking.', (f) =>
      byDensity(f.prod.flatMap(castHits), f.prodLoc, 10, 'casts')),
  def(1, 4, 'non-null-density', 'Non-null `!` assertion density', '0 (0 score at 3/kLOC)',
    'Check for null/undefined and handle it; `!` asserts what nothing proved.', (f) =>
      byDensity(scan(f.prod, /[\w$)\]]!(?=[.[(;,)}:]|\s*[;,)\n])/g), f.prodLoc, 3, 'non-null assertions')),
  def(1, 5, 'ts-suppressions', '`@ts-ignore` / `@ts-expect-error` / `@ts-nocheck` count', '0 (0 score at 1/kLOC)',
    'Fix the type error instead of silencing the checker.', (f) =>
      byDensity(scan(f.code, /@ts-(?:ignore|expect-error|nocheck)\b/g, 'noStrings'), f.prodLoc + f.testLoc, 1, 'suppressions')),
  def(1, 6, 'branded-ids-minor-money', 'Branded ID / minor-unit money coverage', '100% of id and money fields typed as brands or *Minor/*Cents',
    'Type ids as branded types (UserId) and money as integer minor units (amountMinor).', (f) => {
      const good = scan(f.prod, /\b\w*Id\s*\??:\s*(?:[A-Z]\w*Id\b|Brand(?:ed)?<)|\b\w*(?:Minor|Cents)\s*\??:\s*(?:number|bigint|[A-Z]\w*)/g).length;
      const raw = scan(f.prod, new RegExp(`\\b\\w+Id\\s*\\??:\\s*string\\b|\\b${MONEY_FIELD}\\s*\\??:\\s*number\\b`, 'gi'));
      return byRatio(good, good + raw.length, 'id/money fields branded', raw);
    }),
  def(1, 7, 'optional-safety-caps', 'Optional safety caps (`memoryMb?:`, `timeoutMs?:`, `limit?:`)', '0',
    'Make every resource cap required with a stated default at the boundary.', (f) =>
      byCount(scan(f.prod, /\b(?:memoryMb|memoryMB|timeoutMs|maxBytes|maxRows|maxRetries|deadlineMs|maxMs|limit|maxItems|maxConcurrency)\?\s*:/g), 10,
        'optional caps')),
  def(1, 8, 'exhaustive-switch', 'Switch statements with a `default` (assertNever) arm', '100%',
    'Add `default: assertNever(x)` so a new case fails the build.', (f) => {
      const s = switchHits(f.prod);
      return byRatio(s.total - s.bad.length, s.total, 'switches exhaustive', s.bad);
    }),
  def(1, 9, 'satisfies-over-casts', '`satisfies` over literal casts (`{...} as T`)', '100% satisfies',
    'Write `const x = {...} satisfies T` so the literal is checked, not asserted.', (f) => {
      const casts = scan(f.prod, /\}\s*as\s+(?!const\b)[\w$]/g);
      const sat = scan(f.prod, /\bsatisfies\s+[\w${[]/g).length;
      return byRatio(sat, sat + casts.length, 'literal checks via satisfies', casts);
    }),
  def(1, 10, 'enum-ban', '`enum` declarations', '0',
    'Use a union of string literals or an `as const` object; enums emit runtime code and break erasable syntax.', (f) =>
      byCount(scan(f.prod, /\b(?:const\s+)?enum\s+[A-Za-z_$][\w$]*\s*\{/g), 5, 'enums')),
  def(1, 11, 'json-parse-validated', 'JSON.parse results validated before use', '100%',
    'Parse into `unknown` and narrow with a guard or schema.', (f) => {
      const total = scan(f.prod, /\bJSON\.parse\s*\(/g).length;
      const bad = scan(f.prod,
        new RegExp([
          /\bJSON\.parse\s*\([^;]*?\)\s*as\s+(?!\s|unknown\b)/.source,
          /(?:const|let|var)\s+[\w$]+\s*:\s*(?!\s|unknown\b)[^=;]+=\s*JSON\.parse\s*\(|<[A-Z]\w*>\s*JSON\.parse/.source,
        ].join('|'), 'g'));
      return byRatio(total - bad.length, total, 'JSON.parse calls validated', bad);
    }),
  def(1, 12, 'exported-return-types', 'Exported functions with an explicit return type', '>= 90%',
    'Annotate the return type of every exported function: the public contract should not be inferred.', (f) => {
      const r = exportedReturnTypes(f.prod);
      return byRatio(r.total - r.bad.length, r.total, 'exported functions typed', r.bad, 0.5);
    }),
  def(1, 13, 'core-ambient-clock', 'Ambient `Date.now`/`Math.random` in pure cores', '0',
    'Pass time and randomness in from the shell (a clock and a seeded RNG argument).', (f) => {
      const core = f.prod.filter((x) => CORE_PATH.test(x.rel));
      if (core.length === 0) return na('no core/domain/kernel/pure folders');
      return byCount(scan(core, /\bDate\.now\s*\(|\bnew\s+Date\s*\(\s*\)|\bMath\.random\s*\(|\bperformance\.now\s*\(|\bcrypto\.randomUUID\s*\(/g), 5,
        'ambient clock/random reads in core');
    }),
  def(1, 14, 'float-money', 'Float arithmetic on money', '0',
    'Hold money as integer minor units; multiply by integer basis points with a stated rounding rule.', (f) => {
      const w = `[\\w$.]*${MONEY_WORD}[\\w$]*`;
      const re = new RegExp(`\\b${w}\\s*[*/]\\s*\\d+\\.\\d+|\\d+\\.\\d+\\s*\\*\\s*${w}|\\bparseFloat\\s*\\(\\s*${w}|\\b${w}\\s*\\)?\\.toFixed\\s*\\(`, 'gi');
      return byCount(f.prod.flatMap((x) => hitsIn(x, re)), 5, 'float money operations');
    }),
];
