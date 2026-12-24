// The module graph of a checkout, from the one-pass program: every import, export-from, import() and `new URL('./x.ts', import.meta.url)`
// of every .ts, .tsx and .mts file, and the file it means. A running `onepass live serve` answers from memory; without one the
// program works it out, the same answer later. Rules about the graph (who may import whom, what production starts) are the caller's.
import { spawnSync } from 'node:child_process';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { onePass, wake, type Ways } from './index.ts';

const KINDS = ['static', 'type', 'reexport', 'reexport-type', 'dynamic', 'url'] as const;
/** `idle`: a static import of names of which the file uses none, or that are all types. */
export interface ModuleEdge {
  readonly from: string; readonly to: string; readonly kind: (typeof KINDS)[number]; readonly spec: string; readonly line: number; readonly idle: boolean;
}
export interface ModuleSpot { readonly from: string; readonly spec: string; readonly line: number }
/** `broken`: imports that mean no file. `opaque`: import() of something that is not a plain string. `sizes`: lines that hold code, by file. */
export interface ModuleGraph {
  readonly files: readonly string[]; readonly edges: readonly ModuleEdge[]; readonly broken: readonly ModuleSpot[]; readonly opaque: readonly ModuleSpot[];
  readonly sizes: ReadonlyMap<string, number>;
}
/** Folder names left out wherever they are (.git and node_modules always are), and those whose package.json files name no package. */
export interface GraphWords { readonly skip?: readonly string[]; readonly unnamed?: readonly string[] }

const isText = (v: unknown): v is string => typeof v === 'string', isWhole = (v: unknown): v is number => Number.isSafeInteger(v);
const all = <T>(v: unknown, is: (x: unknown) => x is T): readonly T[] => {
  if (Array.isArray(v) && v.every(is)) return v;
  throw new Error('the program gave no module graph');
};

export function readGraph(text: string): ModuleGraph {
  const v = parseJson(text);
  if (!isRecord(v)) throw new Error('the program gave no module graph');
  const nodes = all(v['nodes'], isText), names = [...nodes, ...all(v['others'], isText)], specs = all(v['specs'], isText);
  const name = (i: number | undefined): string => names[i ?? -1] ?? '', spec = (i: number | undefined): string => specs[i ?? -1] ?? '';
  const e = all(v['edges'], isWhole), b = all(v['broken'], isWhole), o = all(v['opaque'], isWhole);
  const lines = all(v['sizes'], isWhole);
  if (lines.length !== nodes.length) throw new Error('the program gave no module graph');
  const edges: ModuleEdge[] = [], broken: ModuleSpot[] = [], opaque: ModuleSpot[] = [];
  for (let i = 0; i < e.length; i += 5) {
    const kind = e[i + 2] ?? 0;
    edges.push({ from: name(e[i]), to: name(e[i + 1]), kind: KINDS[kind % 8] ?? 'static', idle: kind > 7, line: e[i + 3] ?? 0, spec: spec(e[i + 4]) });
  }
  for (let i = 0; i < b.length; i += 3) broken.push({ from: name(b[i]), spec: spec(b[i + 1]), line: b[i + 2] ?? 0 });
  for (let i = 0; i < o.length; i += 2) opaque.push({ from: name(o[i]), spec: '<non-literal import()>', line: o[i + 1] ?? 0 });
  return { files: nodes, edges, broken, opaque, sizes: new Map(nodes.map((f, i) => [f, lines[i] ?? 0])) };
}

/** Inside a test the program reads the files itself: a pass may be kept by the files its programs were seen to open, and what comes out
 *  of the server's memory opens none. SISO_LIVE=1 says nobody watches here. */
const own = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  env['NODE_TEST_CONTEXT'] === undefined || env['SISO_LIVE'] === '1' ? env : { ...env, SISO_LIVE_OFF: '1' };

function graphText(bin: string, root: string, words: GraphWords, env: NodeJS.ProcessEnv, more: readonly string[]): string {
  const said = Object.entries({ skip: words.skip ?? [], unnamed: words.unnamed ?? [] }).filter(([, l]) => l.length > 0);
  const args = ['live', 'graph', root, ...said.map(([k, l]) => `--${k}=${l.join(',')}`), ...more];
  const r = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], env });
  if (r.status !== 0) throw new Error(`no module graph of ${root}: ${r.stderr || String(r.error ?? r.status)}`);
  return r.stdout;
}

/** `bin`: the program from `onePass`. An `env` that is given goes to it as it is. */
export const moduleGraph = (bin: string, root: string, words: GraphWords = {}, env: NodeJS.ProcessEnv = own(process.env)): ModuleGraph =>
  readGraph(graphText(bin, root, words, env, []));

/** The graph, and what every file gives and takes by name, both of the same moment. `names`: lines for `readNames`. */
export function namedGraph(
  bin: string, root: string, words: GraphWords = {}, env: NodeJS.ProcessEnv = own(process.env),
): { graph: ModuleGraph; names: string } {
  const text = graphText(bin, root, words, env, ['--names']), end = text.indexOf('\n');
  if (end < 0) throw new Error('the program gave no names');
  return { graph: readGraph(text.slice(0, end)), names: text.slice(end + 1) };
}

/** Lines of these files that hold more than a comment, in their order: `sizes` of the graph for a caller that asks about a few files only. */
export function moduleSizes(bin: string, root: string, files: readonly string[]): readonly number[] {
  const r = spawnSync(bin, ['size', ...files], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
  const said = r.stdout?.split('\n').slice(0, -1).map((l) => l === '' ? Number.NaN : Number(l)) ?? [];
  if (r.status === 0 && said.length === files.length && said.every(isWhole)) return said;
  throw new Error(`no sizes of ${files.length} files in ${root}: ${r.stderr || String(r.error ?? r.status)}`);
}

/** The graph and the sizes of any checkout, from the kit at `kit`. */
export interface Modules {
  readonly graph: (root: string, words?: GraphWords) => ModuleGraph;
  readonly sizes: (root: string, files: readonly string[]) => readonly number[];
  readonly named: (root: string, words?: GraphWords) => { readonly graph: ModuleGraph; readonly names: string };
}

/**
 * What another repo asks for first. It starts the server when there is none, so the next question on this machine is answered from
 * memory; not in CI, not with SISO_LIVE=0, and not where a test asks, which reads for itself. Without a server the answer is the same.
 */
export async function modules(kit: string, ways: Ways = {}): Promise<Modules> {
  const got = await onePass(kit, null, ways), env = own(ways.env ?? process.env);
  if ('why' in got) throw new Error(`no module graph: ${got.why}`);
  if (!env['CI'] && env['SISO_LIVE'] !== '0' && env['SISO_LIVE_OFF'] === undefined) await wake(got.bin, env);
  return {
    graph: (root, words) => moduleGraph(got.bin, root, words, env), sizes: (root, files) => moduleSizes(got.bin, root, files),
    named: (root, words) => namedGraph(got.bin, root, words, env),
  };
}
