// Layer 2 · AST, complexity & lint hygiene (15 signals). Size and shape limits a reviewer can hold in their head,
// plus the specific runtime traps (mutating sorts, swallowed errors, unbounded fan-out) top labs lint for.
import { byCount, byDensity, byParts, byRatio, filesWith, firstHit, lineOf, matchClose, na, passRatio, receiptsFor, scan } from '../kit/index.ts';
import type { Hit, Signal, SourceFile } from '../kit/index.ts';
import { SHELL_PATH, def } from './def.ts';

function fetchWithoutSignal(files: readonly SourceFile[]): { readonly total: number; readonly bad: Hit[] } {
  let total = 0;
  const bad: Hit[] = [];
  for (const f of files) {
    for (const m of f.code.matchAll(/(?<![\w$.])fetch\s*\(/g)) {
      const close = matchClose(f.code, m.index + m[0].length - 1);
      total += 1;
      if (close < 0 || !/\bsignal\b/.test(f.code.slice(m.index, close))) bad.push({ file: f.rel, line: lineOf(f, m.index) });
    }
  }
  return { total, bad };
}

function effectFetches(files: readonly SourceFile[]): Hit[] {
  const out: Hit[] = [];
  for (const f of files) {
    for (const m of f.code.matchAll(/\buseEffect\s*\(/g)) {
      const close = matchClose(f.code, m.index + m[0].length - 1);
      if (close > 0 && /(?<![\w$.])fetch\s*\(|\baxios\b|\.(?:get|post)\s*\(\s*['"`]\//.test(f.code.slice(m.index, close))) out.push({ file: f.rel,
        line: lineOf(f, m.index) });
    }
  }
  return out;
}

export const LAYER2: readonly Signal[] = [
  def(2, 1, 'file-size-250', 'Production files <= 250 LOC', '100% (0 at 50%)',
    'Split files over 250 lines along their seams (one concept per file).', (f) => {
      const big = f.prod.filter((x) => x.loc > 250);
      return byRatio(f.prod.length - big.length, f.prod.length, 'files <= 250 LOC', big.map((x) => ({ file: x.rel, line: x.loc })), 0.5);
    }),
  def(2, 2, 'function-length-60', 'Functions <= 60 lines', '100% (0 at 80%)',
    'Extract named steps from functions longer than 60 lines.', (f) => {
      const fns = f.functions();
      const long = fns.filter((x) => x.length > 60);
      return byRatio(fns.length - long.length, fns.length, 'functions <= 60 lines', long, 0.8);
    }),
  def(2, 3, 'nesting-depth-4', 'Control-flow nesting depth <= 4', '100% (0 at 90%)',
    'Return early and extract inner loops so no block nests deeper than 4.', (f) => {
      const fns = f.functions();
      const deep = fns.filter((x) => x.depth > 4);
      return byRatio(fns.length - deep.length, fns.length, 'functions nest <= 4', deep, 0.9);
    }),
  def(2, 4, 'cyclomatic-10', 'Cyclomatic complexity proxy <= 10 per function', '100% (0 at 85%)',
    'Split decision-heavy functions; replace branch ladders with lookup tables.', (f) => {
      const fns = f.functions();
      const hard = fns.filter((x) => x.complexity > 10);
      return byRatio(fns.length - hard.length, fns.length, 'functions <= 10 branches', hard, 0.85);
    }),
  def(2, 5, 'import-cycles', 'Import cycles between production modules', '0',
    'Break each cycle by moving the shared type or function to a module both sides import.', (f) => {
      const cyc = f.graph().cycles;
      return byCount(cyc.map((c) => ({ file: c[0] ?? '', line: c.length })), 5, 'import cycles');
    }),
  def(2, 6, 'mutating-sort', 'Mutating `.sort()` / `.reverse()`', '0 (0 score at 2/kLOC)',
    'Use `.toSorted()` / `.toReversed()`; a mutating sort on a shared array is a spooky-action bug.', (f) =>
      byDensity(scan(f.prod, /\.(?:sort|reverse)\s*\(/g), f.prodLoc, 2, 'mutating sorts')),
  def(2, 7, 'console-log-prod', '`console.log` / `console.debug` in library code', '0 outside bin/scripts',
    'Log through the structured logger; CLIs under bin/ may print.', (f) =>
      byDensity(scan(f.prod.filter((x) => !SHELL_PATH.test(x.rel)), /\bconsole\.(?:log|debug)\s*\(/g), f.prodLoc, 1, 'console.log calls')),
  def(2, 8, 'swallowed-catch', 'Empty or swallowed `catch` blocks', '0',
    'Handle, translate or rethrow the error; an empty catch hides the failure.', (f) =>
      byCount(scan(f.prod, /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\.catch\s*\(\s*(?:\([^)]*\)|[\w$]+)?\s*=>\s*(?:\{\s*\}|undefined|null|void 0)\s*\)/g), 10,
        'swallowed catches')),
  def(2, 9, 'dynamic-regexp', 'Dynamic `new RegExp(variable)` (ReDoS / injection; UPPER_CASE constants pass)', '0',
    'Use a literal regex, or escape the input and bound its length before compiling.', (f) =>
      byCount(f.prod.flatMap((x) => [...x.code.matchAll(/\bnew\s+RegExp\s*\(\s*(?!['"`/]|[A-Z][A-Z0-9_]*\s*[,)]|String\.raw\s*`)[\w$]/g)].filter((m) => {
        const close = matchClose(x.code, x.code.indexOf('(', m.index));
        return !/escape|quote|sanitize/i.test(x.code.slice(m.index, close < 0 ? m.index + 120 : close));
      }).map((m) => ({ file: x.rel, line: lineOf(x, m.index) }))), 5, 'dynamic regexps')),
  def(2, 10, 'raw-effect-fetch', 'Raw `useEffect` + fetch in UI', '0',
    'Load data through a query/contract hook; effects that fetch race and leak.', (f) => {
      if (f.ui.length === 0) return na('no UI (.tsx) files');
      return byCount(effectFetches(f.ui), 3, 'effect fetches');
    }),
  def(2, 11, 'unbounded-promise-all', 'Unbounded `Promise.all(list.map(...))`', '0',
    'Run computed lists through a bounded pool (mapBounded(items, limit, fn)).', (f) =>
      byCount(scan(f.prod, /\bPromise\.(?:all|allSettled)\s*\(\s*[\w$.]+\.map\s*\(/g), 5, 'unbounded fan-outs')),
  def(2, 12, 'fetch-timeout', '`fetch` calls with an AbortSignal', '100%',
    'Pass `signal: AbortSignal.timeout(ms)` at every fetch call.', (f) => {
      const r = fetchWithoutSignal(f.prod);
      return byRatio(r.total - r.bad.length, r.total, 'fetches bounded', r.bad);
    }),
  def(2, 13, 'number-minus-number', '`Number(a) - Number(b)` aggregate precision loss', '0',
    'Subtract integer minor units (or BigInt) parsed once at the boundary.', (f) =>
      byCount(scan(f.prod, /\bNumber\s*\([^()]*\)\s*[-+]\s*Number\s*\(/g), 3, 'Number() arithmetic')),
  def(2, 14, 'main-guard-realpath', 'Main-guards that survive symlinks (realpathSync / import.meta.main)', '100%',
    'Compare realpathSync(process.argv[1]) with fileURLToPath(import.meta.url), or use import.meta.main.', (f) => {
      const guards = filesWith(f.prod, /process\.argv\[1\][\s\S]{0,200}import\.meta|import\.meta\.(?:url|filename)[\s\S]{0,200}process\.argv\[1\]/);
      const bad = guards.filter((x) => !/realpathSync|import\.meta\.main/.test(x.code + x.noComments));
      return byRatio(guards.length - bad.length, guards.length, 'main-guards symlink-safe', bad.map((x) => firstHit(x, /process\.argv\[1\]/)));
    }),
  def(2, 15, 'lint-receipts', 'ast-grep + oxlint configured, with a clean lint receipt', 'all 3',
    'Add sgconfig.yml and an oxlint config, and commit the latest clean lint receipt.', (f) => {
      const sg = f.files.some((x) => x.kind !== 'fixture' && (x.base === 'sgconfig.yml' || x.base === 'sgconfig.yaml'));
      const ox = f.files.some((x) => x.kind !== 'fixture' && /^(?:\.?oxlintrc|oxlint)[\w.-]*\.json$/i.test(x.base));
      const rec = receiptsFor(f.receipts(), /lint|ast-?grep|oxlint/);
      const clean = rec.length > 0 && rec.every((r) => (passRatio(r.data) ?? 0) >= 1);
      return byParts([sg, ox, clean], 'lint checks present');
    }),
];
