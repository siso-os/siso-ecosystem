// Everything gates v2 wants to know about one file, from the same run of the engine that answers the v1 scan (packages/scan/pass.ts).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lexJs, lintText, NO_WORDS, pass, type Ask, type Hit, type Said } from '../../scan/scan.api.ts';
import type { Reader } from '../../scan/index.ts';
import { CONFIG_FILE } from './config-v2.ts';
import { scanExemptions, type Exemption } from './exemptions.ts';
import { FIXES } from './expanded-rules.ts';
import type { Scan } from './kept-scan.ts';
import { hookImports, layerOf, type FileGraphFacts, type Layers, type RawImport } from './layer-order.ts';
import { ruleFolder } from './rule-folder.ts';
import { globTest } from './source.ts';
import type { Finding } from './types.ts';
export interface FileAnalysis {
  readonly file: string; readonly jsFindings: readonly Finding[]; readonly exemptions: readonly Exemption[];
  readonly exemptionFindings: readonly Finding[]; readonly graph: FileGraphFacts | null; readonly lexJsLine: number;
}
export interface FilePassInput {
  readonly repo: string; readonly files: readonly string[]; readonly today: string;
  readonly liveHosts: readonly string[]; readonly layers: Layers | null;
  /** The folders of ast-grep rules that the engine has to know before it may leave a file out. */ readonly ruleDirs: readonly string[];
  /** The v1 scan's questions, for the same run. */ readonly also?: Scan | null;
  readonly say?: (line: string) => void;
}
export interface FilePass {
  readonly said: ReadonlyMap<string, Said>; readonly files: readonly FileAnalysis[];
  /** Code files these tools still have to read: what the engine could not, and for oxlint all it has a finding in. */
  readonly astGrep: readonly string[]; readonly oxlint: readonly string[];
  /** What the engine said in ast-grep's place. */ readonly worded: readonly { readonly path: string; readonly hits: readonly Hit[] }[];
}
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const LIVE_SCAN = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|ya?ml|sh|bash|html|toml|env|ini|conf)$/;
const LIVE_SKIP = new Set([CONFIG_FILE, 'siso.project.json', 'kit.lock', 'corpus/RETIRED-CLAIMS.json']);
const CORE = ['**/core/**', '**/*-core.ts', '**/*.core.ts', 'packages/contract/**'].map(globTest);
const RULES_AT = 'packages/engine/blood/gate_rules.blood';
const NON_MONEY_RATIO_SUFFIX = /(?:Ratio|Percent|Pct|Fraction|Multiplier|Factor|Share)$|(?:_ratio|_percent|_pct|_fraction|_multiplier|_factor|_share)$/i;
const NON_MONEY_BUDGET_PREFIX = /^error_?budget/i;

function isNonMoneyRatioHit(rule: string, detail: string): boolean {
  if (rule !== 'money/decimal-literal') return false;
  const ident = /^([A-Za-z0-9_$.]+)\s+holds money as a decimal\b/.exec(detail)?.[1];
  if (!ident) return false;
  const leaf = ident.slice(ident.lastIndexOf('.') + 1);
  return NON_MONEY_RATIO_SUFFIX.test(leaf) || NON_MONEY_BUDGET_PREFIX.test(leaf);
}

function asksOf({ files, layers, liveHosts, also }: FilePassInput): Ask[] {
  const asks = new Map((also?.asks ?? []).map((a) => [a.path, a]));
  for (const path of files) {
    const code = CODE.test(path), prose = path.endsWith('.md');
    const core = code && layers !== null && !CORE.some((t) => t(path)) && layerOf(path, layers) === layers.order[0];
    const live = liveHosts.length > 0 && LIVE_SCAN.test(path) && !LIVE_SKIP.has(path);
    const has = `${code ? '2o' : prose ? '2' : ''}${core ? 'k' : ''}${live ? 'l' : ''}`;
    if (has !== '') asks.set(path, { path, kind: code ? 'source' : prose ? 'markdown' : 'text', ...asks.get(path), has: `${asks.get(path)?.has ?? ''}${has}` });
  }
  return [...asks.values()];
}
function graphOf(text: () => string, file: string, s: Said): FileGraphFacts {
  const imports: RawImport[] = (s.takes ?? []).map(([spec, line, names, star, typeOnly]) => ({ spec, line, names, star, typeOnly }));
  if (s.hooks) imports.push(...hookImports(text(), lexJs(text(), file.endsWith('x')).code));
  return { imports, exports: s.gives ?? [] };
}
function analysisOf(inp: FilePassInput, file: string, s: Said): FileAnalysis {
  const text = (): string => readFileSync(join(inp.repo, file), 'utf8');
  const jsFindings: Finding[] = (s.rules ?? [])
    .filter(({ rule, detail }) => !isNonMoneyRatioHit(rule, detail))
    .map(({ rule, line, detail }) => ({ gate: `v2/${rule.split('/', 1)[0] ?? ''}`, rule, file, line,
      severity: 'error', kind: 'safety', see: RULES_AT, message: detail, fix: FIXES[rule] ?? detail }));
  for (const [line, host] of s.live ?? []) jsFindings.push({ gate: 'v2/live', rule: 'live/host-literal', file, line, severity: 'error', kind: 'safety',
    see: 'packages/gates/v2/file-pass.ts',
    message: `the LIVE host ${inp.liveHosts[host] ?? ''} is written into ${file}; one run of this code reaches production.`,
    fix: 'point code and tests at DEV or a local fake; LIVE hosts live only in gates.config.json liveHosts or $SISO_LIVE_HOSTS.' });
  if (s.numbers) for (const d of lintText(text(), file, [])) jsFindings.push({ gate: 'v2/docs', rule: 'docs/unsourced-number', file, line: d.line,
    severity: 'error', kind: 'rewrite', see: 'packages/scan/unsourced.ts', message: `${d.message} ("${d.claim}")`,
    fix: 'grade the claim with its source ([MEASURED: receipt], [CITED: url]) or remove the number.' });
  const lines: string[] = []; // the waivers on their own lines, and nothing between them
  for (const [n, line] of s.waivers ?? []) lines[n - 1] = line;
  const ex = scanExemptions(file, Array.from(lines, (l) => l ?? '').join('\n'), inp.today);
  return { file, jsFindings, exemptions: ex.valid, exemptionFindings: ex.findings,
    graph: CODE.test(file) ? graphOf(text, file, s) : null, lexJsLine: s.lexer ?? 0 };
}

/** Joins the v1 scan, which gets `read`, to the pass over the files of v2: that waits for the questions and gives the answers. */
export interface Together {
  /** Every file that is not ignored, or null to look for them. */ readonly listed: Promise<readonly string[] | null>;
  readonly list: (files: readonly string[] | null) => void;
  readonly read: Reader; readonly asked: Promise<Scan | null>; readonly give: (said: Promise<ReadonlyMap<string, Said>>) => void;
  /** To be called when the v1 gates end, for they may never have got as far as their scan. */ readonly none: () => void;
}
export function together(): Together {
  let ask: (scan: Scan | null) => void = () => undefined, give: Together['give'] = () => undefined, list: Together['list'] = () => undefined;
  const listed = new Promise<readonly string[] | null>((res) => { list = res; });
  const asked = new Promise<Scan | null>((res) => { ask = res; }), said = new Promise<ReadonlyMap<string, Said>>((res) => { give = res; });
  return { listed, list, asked, give, none: () => { ask(null); }, read: (asks, spec) => { ask({ asks, spec }); return said; } };
}

const tell = (line: string): void => { process.stderr.write(`${line}\n`); };
/** One run for all of them. Rules it may not know all of are left to ast-grep, for every file, and a line says so. */
async function answers(inp: FilePassInput, asks: readonly Ask[]): Promise<ReadonlyMap<string, Said>> {
  if (asks.length === 0) return new Map();
  const base = { root: inp.repo, asks, spec: inp.also?.spec ?? NO_WORDS, hosts: inp.liveHosts }, folder = ruleFolder(inp.ruleDirs);
  const without = async (why: string): Promise<ReadonlyMap<string, Said>> => {
    const said = await pass(base);
    (inp.say ?? tell)(`gates: ast-grep reads every file, because the engine does not know its rules: ${why}`);
    return said;
  };
  if ('why' in folder) return without(folder.why);
  try { return await pass({ ...base, rules: folder.dir }); }
  catch (e) { return await without(e instanceof Error ? e.message : String(e)); }
  finally { folder.done(); }
}
export async function passFiles(inp: FilePassInput): Promise<FilePass> {
  const said = await answers(inp, asksOf(inp)), files: FileAnalysis[] = [];
  for (const f of inp.files) {
    const s = said.get(f) ?? { path: f };
    if (s.error && existsSync(join(inp.repo, f))) throw new Error(`${f} could not be read`);
    if (!s.error) files.push(analysisOf(inp, f, s));
  }
  const code = files.map((a) => a.file).filter((f) => CODE.test(f));
  const worded = code.flatMap((path) => { const hits = said.get(path)?.hits; return hits ? [{ path, hits }] : []; });
  return { said, files, worded, astGrep: code.filter((f) => !said.get(f)?.sg), oxlint: code.filter((f) => !said.get(f)?.ox) };
}
