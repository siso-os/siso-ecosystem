// Worker-thread parallelizer for per-file gates-v2 JS analysis (prevents main-thread event-loop starvation).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { mapBounded } from '../../contract/contract.api.ts';
import { lexJs, lintText } from '../../scan/scan.api.ts';
import { CONFIG_FILE } from './config-v2.ts';
import { scanExemptions, type Exemption } from './exemptions.ts';
import { expandedRules, type Lexer } from './expanded-rules.ts';
import { extractFileGraph, isTestFile, layerOf, type FileGraphFacts, type Layers } from './layer-order.ts';
import { globTest } from './source.ts';
import type { Finding } from './types.ts';
export interface JsFileAnalysis {
  readonly file: string; readonly sha: string; readonly jsFindings: readonly Finding[]; readonly exemptions: readonly Exemption[];
  readonly exemptionFindings: readonly Finding[]; readonly graph: FileGraphFacts | null; readonly lexJsLine: number;
}
export interface WorkerInput {
  readonly repo: string; readonly files: readonly string[]; readonly today: string;
  readonly liveHosts: readonly string[]; readonly layers: Layers | null;
}
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const LIVE_SCAN = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|ya?ml|sh|bash|html|toml|env|ini|conf)$/;
const LIVE_SKIP = new Set([CONFIG_FILE, 'siso.project.json', 'kit.lock', 'corpus/RETIRED-CLAIMS.json']);
const CORE = ['**/core/**', '**/*-core.ts', '**/*.core.ts', 'packages/contract/**'].map(globTest);
const LEX_DEF = /^\s*export\s+(?:async\s+)?function\s+lexJs\b/m;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lexer: Lexer = (src, jsx) => { const r = lexJs(src, jsx); return { code: r.code, literals: r.literals, comments: r.comments }; };
function commentsOnly(text: string, spans: readonly number[]): string {
  const out = text.replace(/[^\n]/g, ' ').split('');
  for (let i = 0; i + 1 < spans.length; i += 2) for (let k = spans[i] ?? 0; k < (spans[i + 1] ?? 0); k++) out[k] = text[k] ?? ' ';
  return out.join('');
}
function analyzeSlice(inp: WorkerInput): JsFileAnalysis[] {
  const live = inp.liveHosts.map((h) => ({ host: h, re: new RegExp(`(^|[^a-z0-9.-])${escapeRe(h)}($|[^a-z0-9-])`, 'i') }));
  const out: JsFileAnalysis[] = [];
  for (const f of inp.files) {
    const full = join(inp.repo, f);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, 'utf8'), sha = createHash('sha256').update(text).digest('hex').slice(0, 16);
    const jsFindings: Finding[] = [], exemptions: Exemption[] = [], exemptionFindings: Finding[] = [];
    let graph: FileGraphFacts | null = null, lexJsLine = 0;
    if (CODE.test(f)) {
      const l = lexer(text, /\.(tsx|jsx)$/.test(f));
      const core = !CORE.some((t) => t(f)) && inp.layers !== null && layerOf(f, inp.layers) === inp.layers.order[0];
      jsFindings.push(...expandedRules({ file: f, text, lexed: l, coreFile: core, testFile: isTestFile(f) }));
      const ex = scanExemptions(f, commentsOnly(text, l.comments), inp.today);
      exemptions.push(...ex.valid); exemptionFindings.push(...ex.findings);
      graph = extractFileGraph(text, l.code);
      if (LEX_DEF.test(text)) { const m = text.indexOf('lexJs'); lexJsLine = m < 0 ? 1 : text.slice(0, m).split('\n').length; }
    }
    if (live.length && LIVE_SCAN.test(f) && !LIVE_SKIP.has(f)) {
      for (const [i, line] of text.split('\n').entries()) {
        const hit = live.find((h) => h.re.test(line));
        if (hit) jsFindings.push({ gate: 'v2/live', rule: 'live/host-literal', file: f, line: i + 1, severity: 'error', kind: 'safety',
          see: 'packages/gates/v2/engine.ts', message: `the LIVE host ${hit.host} is written into ${f}; one run of this code reaches production.`,
          fix: 'point code and tests at DEV or a local fake; LIVE hosts live only in gates.config.json liveHosts or $SISO_LIVE_HOSTS.' });
      }
    }
    if (f.endsWith('.md')) for (const d of lintText(text, f, [])) jsFindings.push({ gate: 'v2/docs', rule: 'docs/unsourced-number', file: f,
      line: d.line, severity: 'error', kind: 'rewrite', see: 'packages/scan/unsourced.ts', message: `${d.message} ("${d.claim}")`,
      fix: 'grade the claim with its source ([MEASURED: receipt], [CITED: url]) or remove the number.' });
    out.push({ file: f, sha, jsFindings, exemptions, exemptionFindings, graph, lexJsLine });
  }
  return out;
}
if (!isMainThread && parentPort) {
  const port = parentPort;
  port.once('message', (inp: WorkerInput) => { port.postMessage(analyzeSlice(inp)); port.close(); });
}
export async function analyzeFilesParallel(inp: WorkerInput): Promise<JsFileAnalysis[]> {
  if (inp.files.length < 128) return analyzeSlice(inp);
  const count = Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)), Math.ceil(inp.files.length / 64));
  const script = fileURLToPath(import.meta.url), chunks: string[][] = Array.from({ length: count }, () => []);
  for (let i = 0; i < inp.files.length; i++) { const f = inp.files[i]; if (f) chunks[i % count]?.push(f); }
  const parts = await mapBounded(chunks.filter((c) => c.length > 0), count, (files) => new Promise<JsFileAnalysis[]>((res, rej) => {
    const w = new Worker(script, { execArgv: [] }); w.postMessage({ ...inp, files }, []);
    let out: JsFileAnalysis[] = [];
    w.on('message', (m: JsFileAnalysis[]) => { out = m; }); w.on('error', rej);
    w.on('exit', (code) => (code === 0 ? res(out) : rej(new Error(`js-worker exited ${code}`))));
  }));
  return parts.flat();
}
