#!/usr/bin/env node
// Does a compiled component still do what its author wrote? Draws the source and every compiler's output side by side and compares their stories.
//   node packages/compiler/bin/react-differential.ts [--react <facebook/react>] [--real <dir> ...] [--out report.json]
//   ... --wasm brc.wasm [--native brc]   also asks brc, alone and through the guard
//   ... --record packages/compiler/fixtures/react/brc-answers.json   also keeps there what brc said to our own cases, which is what
//   brc-guard.test.ts replays: the test needs no wasm
// Exits 1 if one answer that came from brc through the guard told another story. Without brc it is oxc that is judged: 1 if one of its answers
// told a story that is neither the source's nor Babel's, or did not run. What it refused is counted, and is not a failure.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { boundNames, kid, kids, nameOf, present, type Ast } from '../ast.core.ts';
import { compileReactFast, type Compiler } from '../brc-guard.ts';
import { loadBrc, startBrc } from '../brc-wasm.ts';
import { componentsOf } from '../components.core.ts';
import { babel, filesIn, forgetReact, oxc, parser, read } from '../bench/contenders.ts';
import { stub } from '../bench/stubs.ts';
import { Hung, World, type Entry, type Import, type Story } from '../bench/world.ts';

const { values: args } = parseArgs({
  options: {
    wasm: { type: 'string' }, 'own-build': { type: 'boolean', default: false }, native: { type: 'string' },
    react: { type: 'string' }, real: { type: 'string', multiple: true },
    out: { type: 'string' }, show: { type: 'string', default: '6' }, record: { type: 'string' },
    /** How many milliseconds one drawing may take before it counts as one that never ends. */
    patience: { type: 'string', default: '2000' },
  },
});
if (args.wasm === undefined && (args['own-build'] || args.native !== undefined || args.record !== undefined)) {
  throw new Error('--own-build, --native and --record are about brc: they need --wasm <brc.wasm>');
}

const parse = parser();
const absent = (): never => {
  throw new Error('there is no brc here');
};
const brc = args.wasm === undefined ? absent : (args['own-build'] ? startBrc : loadBrc)(readFileSync(args.wasm));
/** The lane whose wrong answers fail the run, by the name it is counted under. */
const JUDGED = args.wasm === undefined ? 'oxc' : 'guard, by brc';
const COMPARED = args.wasm === undefined ? ['babel', 'oxc'] : ['babel', 'oxc', 'guard'];
const [react, port] = [babel(), oxc()];
const heard = new Map<string, string>();
const tools = {
  parse, fallbacks: [port, react],
  brc: (source: string): string => {
    const said = brc(source);
    if (args.record !== undefined) heard.set(source, said);
    return said;
  },
};
const patience = Number(args.patience);
let world = new World(patience);
process.on('unhandledRejection', () => undefined);
let hung = 0;
process.on('uncaughtException', (error) => {
  // The React that was stopped half way still has a turn coming, and says so. Anything else is a fault of this program.
  if (hung > 0 && error.message === 'Should not already be working.') return;
  // Not console.error: World silences that one.
  process.stderr.write(`${error.stack ?? error.message}\n`);
  process.exit(3);
});

/** `as React`: another story than the source's, and the very one that React's own compiler tells. Its answer is the definition of what may change. */
type Verdict = 'same' | 'as React' | 'differs' | 'broken' | 'refused';
interface Told { readonly entries: readonly Entry[]; readonly stories: readonly Story[] }
type Plan = (exports: Readonly<Record<string, unknown>>, program: Ast | null) => readonly Entry[];
interface Case { readonly file: string; readonly source: string; readonly others: () => Import; readonly plan: Plan }

async function tell(code: string, one: Case, program: Ast | null): Promise<Told> {
  const entries = one.plan(world.open(one.file, code, one.others(), one.others === strangers), program);
  const stories: Story[] = [];
  try {
    for (const entry of entries) stories.push(await world.tell(entry));
  } catch (error) {
    if (error instanceof Hung) {
      hung += 1;
      forgetReact();
      world = new World(patience);
    }
    throw error;
  }
  return { entries, stories };
}

/** Names a file exports with a declaration. */
function exported(source: string): readonly string[] {
  return present(kids(parse('names.tsx', source) ?? { type: 'Program' }, 'body')).filter((node) => node.type === 'ExportNamedDeclaration').flatMap((node) => {
    const inner = kid(node, 'declaration');
    if (inner === null || inner['declare'] === true) return [];
    return inner.type === 'VariableDeclaration' ? present(kids(inner, 'declarations')).flatMap((d) => boundNames(kid(d, 'id'))) : [nameOf(kid(inner, 'id'))];
  }).filter((name) => name !== '');
}

/** brc drops the word `export` from most things that are not components. Alone that would fail nearly every file, so it is counted apart and mended. */
const lost = new Map<string, number>();
function mend(name: string, source: string, output: string): string {
  if (parse('output.tsx', output) === null) return output;
  const kept = new Set(exported(output));
  const gone = exported(source).filter((each) => !kept.has(each) && new RegExp(`(?:const|let|var|function|class)\\s+${each}\\b`).test(output));
  if (gone.length > 0) lost.set(name, (lost.get(name) ?? 0) + 1);
  return gone.length > 0 ? `${output}\nexport { ${gone.join(', ')} };\n` : output;
}
const raw: Compiler = { name: 'brc.wasm', compile: (_file, source) => mend('brc.wasm', source, brc(source)) };

const show = Number(args.show);
const report: Record<string, unknown> = {};

const storyOf = (told: Told): string => JSON.stringify(told.stories.map(({ lines }) => lines));
const drawsOf = (told: Told): number => told.stories.reduce((sum, { draws }) => sum + draws, 0);

/** The first line where two stories part. */
function parting(a: readonly Story[], b: readonly Story[]): string {
  for (const [i, story] of a.entries()) {
    const other = b[i]?.lines ?? [];
    const line = story.lines.findIndex((said, n) => said !== other[n]);
    if (line >= 0) {
      const [x, y] = [story.lines[line] ?? '', other[line] ?? '(nothing)'];
      const from = Math.max(0, Array.from({ length: x.length }, (_, n) => n).findIndex((n) => x[n] !== y[n]) - 40);
      return `source: ${x.slice(from, from + 130)}\n        output: ${y.slice(from, from + 130)}`;
    }
  }
  return 'the output says more';
}

async function section(title: string, cases: readonly Case[], lanes: readonly Compiler[], each: boolean): Promise<number> {
  const tally = new Map<string, Record<Verdict, number>>();
  const examples = new Map<string, string[]>();
  const by: Record<string, number> = {};
  const reasons = new Map<string, number>();
  const saved = new Map<string, number>();
  let [told, drawn, components, wrong] = [0, 0, 0, 0];
  for (const one of cases) {
    const program = parse(one.file, one.source);
    let truth: Told;
    try {
      truth = await tell(one.source, one, program);
    } catch {
      continue; // The source itself does not run here, so there is nothing to compare with.
    }
    if (truth.stories.length === 0) continue;
    told += 1;
    drawn += truth.stories.filter((story) => !story.threw).length;
    components += truth.stories.length;
    const row: string[] = [];
    const source = storyOf(truth);
    let official = '';
    const draws = new Map([['source', drawsOf(truth)]]);
    let taken = false;
    for (const lane of lanes) {
      let verdict: Verdict = 'refused';
      let detail = '';
      let name = lane.name;
      try {
        let code = '';
        if (lane.name === 'guard') {
          const fast = compileReactFast(one.file, one.source, tools);
          code = fast.code;
          by[fast.by] = (by[fast.by] ?? 0) + 1;
          if (fast.why !== null) {
            const why = fast.why.replace(/^\w+: /, '').replace(/\bt\d+\b/g, 'tN');
            reasons.set(why, (reasons.get(why) ?? 0) + 1);
          }
          name = `guard, by ${fast.by}`;
        } else code = lane.compile(one.file, one.source);
        verdict = 'broken';
        const made = await tell(code, one, program);
        const story = storyOf(made);
        if (lane === react) official = story;
        verdict = story === source ? 'same' : story === official && lane !== react ? 'as React' : 'differs';
        draws.set(lane.name, drawsOf(made));
        taken ||= name === JUDGED;
        if (verdict === 'differs') detail = parting(truth.stories, made.stories);
      } catch (error) {
        detail = error instanceof Error ? (error.message.split('\n').find((line) => line.trim() !== '') ?? '') : 'failed';
      }
      const counts = tally.get(name) ?? { same: 0, 'as React': 0, differs: 0, broken: 0, refused: 0 };
      counts[verdict] += 1;
      tally.set(name, counts);
      row.push(`${name === 'guard, by brc' ? 'guard(brc)' : name}=${verdict}`);
      if (verdict === 'same' || verdict === 'as React') continue;
      examples.set(name, [...(examples.get(name) ?? []), `${basename(one.file)}: ${verdict}: ${detail.slice(0, 400)}`]);
      if (name === JUDGED && verdict !== 'refused') wrong += 1;
    }
    // Only where everybody drew it to the end, or the counts are of different things.
    if (taken && COMPARED.every((name) => draws.has(name))) {
      for (const [name, n] of draws) saved.set(name, (saved.get(name) ?? 0) + n);
    }
    if (each) console.log(`  ${basename(one.file).padEnd(34)} ${row.join('  ')}`);
  }
  console.log(`\n== ${title}: ${told} files with something to draw (of ${cases.length}), ${components} components, ${drawn} drawn without an error`);
  for (const [name, counts] of tally) {
    console.log(`  ${name.padEnd(18)} ${Object.entries(counts).map(([verdict, n]) => `${verdict} ${n}`).join('  ')}`);
  }
  for (const [name, n] of lost) console.log(`  ${name} dropped the word export in ${n} files, which was put back before drawing`);
  lost.clear();
  const often = ['source', ...COMPARED].map((name) => `${name} ${saved.get(name) ?? 0}`).join(', ');
  console.log(`  in the files ${args.wasm === undefined ? 'oxc' : 'brc'} answered, imported components were drawn this often: ${often}`);
  if (args.wasm !== undefined) console.log(`  the guard's answers came from ${JSON.stringify(by)}`);
  for (const [why, n] of [...reasons].toSorted((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`    ${n} x ${why}`);
  for (const [name, all] of examples) for (const text of all.slice(0, name === JUDGED ? 50 : show)) console.log(`  [${name}] ${text}`);
  report[title] = { told, components, drawn, lanes: Object.fromEntries(tally), by, reasons: Object.fromEntries(reasons), draws: Object.fromEntries(saved) };
  return wrong;
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** `FIXTURE_ENTRYPOINT`, the way React's own fixtures say how they are to be drawn. */
const fromEntrypoint: Plan = (exports) => {
  const entry = exports['FIXTURE_ENTRYPOINT'];
  if (!isObject(entry)) return [];
  const first = list(entry['params']);
  const more = list(entry['sequentialRenders']).map((props) => [props]);
  const renders = more.length > 0 ? [...more, ...more.slice(-1), ...more.slice(0, 1)] : [first, first];
  return [{ fn: entry['fn'], renders, clicks: list(entry['clicks']).map(String) }];
};

const FLAG = new RegExp('^(?:is|has|show|can|hide|with)[A-Z]|^default(?:Open|Checked)$'
  + '|^(?:disabled|open|active|checked|loading|selected|collapsible|asChild|invert|inset|required)$');
const MANY = /(?:data|list|children|[^s]s)$/;
/** A value that suits a prop with this name, in one of two versions. */
function valueFor(name: string, version: 1 | 2): unknown {
  if (/^on[A-Z]/.test(name)) return version === 1 ? pressedOne : pressedTwo;
  if (FLAG.test(name)) return version === 2;
  if (/(?:count|size|index|value|min|max|step|width|height|progress|total|offset|gap|radius|level|duration|page)$/i.test(name)) return 3 * version;
  if (MANY.test(name) && name !== 'children' && !/class/i.test(name)) return stub(`${name}${version}`);
  if (name === 'ref') return undefined;
  return `${name}${version}`;
}
const pressedOne = (...given: readonly unknown[]): string => `pressed one ${given.length}`;
const pressedTwo = (...given: readonly unknown[]): string => `pressed two ${given.length}`;

/** Draws with every prop at its first value, then changes them one at a time: a guard that forgets to watch one is caught by the drawing that changes it. */
function rendersFor(fn: Ast): readonly (readonly unknown[])[] {
  const [param] = present(kids(fn, 'params'));
  const inner = param?.type === 'AssignmentPattern' ? kid(param, 'left') : (param ?? null);
  const props = inner?.type === 'ObjectPattern' ? present(kids(inner, 'properties')) : [];
  const names = props.filter((prop) => prop.type === 'Property').map((prop) => nameOf(kid(prop, 'key'))).filter((name) => name !== '');
  if (inner !== null && (inner.type === 'Identifier' || props.some((prop) => prop.type === 'RestElement'))) names.push('title', 'children', 'className');
  const all = [...new Set(names)];
  const first = Object.fromEntries(all.map((name) => [name, valueFor(name, 1)]));
  const steps: Record<string, unknown>[] = [first, first];
  for (const name of all.slice(0, 14)) steps.push({ ...steps.at(-1), [name]: valueFor(name, 2) });
  return [...steps, first].map((given) => [given]);
}

const fromExports: Plan = (exports, program) => {
  const fns = new Map((program === null ? [] : componentsOf(program)).map(({ name, fn }) => [name, fn]));
  return Object.entries(exports).flatMap(([name, value]) => {
    const fn = fns.get(name);
    const drawable = typeof value === 'function' || (isObject(value) && '$$typeof' in value);
    return fn !== undefined && drawable && /^[A-Z]/.test(name) ? [{ fn: value, renders: rendersFor(fn), clicks: [] }] : [];
  });
};

/** Components come back as something that shows its props, everything else as a stand-in. */
const strangers = (): Import => (module) => new Proxy({}, {
  get(_target, key) {
    if (key === '__esModule') return true;
    if (typeof key === 'symbol') return undefined;
    if (!/^[A-Z]/.test(key) && key !== 'default') return stub(key);
    return world.part(key === 'default' ? basename(module) : key);
  },
  has: () => true,
});

function nativeLane(bin: string, dir: string, files: readonly string[]): Compiler {
  const out = mkdtempSync(join(tmpdir(), 'brc-native-'));
  const ran = spawnSync(bin, ['compile', dir, '--out', out], { encoding: 'utf8', maxBuffer: 1 << 28 });
  // One file it cannot take ends the whole run, and the files after it are never written. Then each file is asked about alone.
  if (ran.status !== 0) console.log(`native brc stopped half way through ${basename(dir)} (exit ${ran.status}): ${ran.stderr.split('\n')[0]?.slice(0, 200)}`);
  const made = new Map(files.map((file) => {
    if (ran.status !== 0) {
      const alone = spawnSync(bin, ['compile', file], { encoding: 'utf8', maxBuffer: 1 << 26 });
      return [file, alone.status === 0 ? alone.stdout : null] as const;
    }
    const base = join(out, relative(dir, file));
    const found = [base, base.replace(/\.[jt]sx?$/, '.js'), base.replace(/\.[jt]sx?$/, '.jsx')].map((path) => {
      try {
        return read(path);
      } catch {
        return null;
      }
    }).find((text) => text !== null);
    return [file, found ?? null] as const;
  }));
  rmSync(out, { recursive: true, force: true });
  let [equal, stopped] = [0, 0];
  for (const [file, text] of made) {
    let other: string | null;
    try {
      other = brc(read(file));
    } catch {
      other = null; // The wasm build trapped.
    }
    if (text?.trimEnd() === other?.trimEnd()) equal += 1;
    if (text === null && other === null) stopped += 1;
  }
  console.log(`native brc and brc.wasm did the same for ${equal} of ${made.size} files in ${basename(dir)}, and stopped on ${stopped} of those`);
  report[`native equals wasm: ${basename(dir)}`] = { equal, all: made.size, stopped };
  return { name: 'brc native',
    compile: (file, source) => {
      const text = made.get(file) ?? null;
      if (text === null) throw new Error('native brc stopped');
      return mend('brc native', source, text);
    },
  };
}

const guard: Compiler = { name: 'guard', compile: () => '' };
const lanesFor = (dir: string, files: readonly string[]): readonly Compiler[] => args.wasm === undefined ? [react, port]
  : [react, raw, ...(args.native === undefined ? [] : [nativeLane(args.native, dir, files)]), guard, port];

let wrong = 0;
const nothing: Import = (name) => {
  throw new Error(`no ${name} here`);
};

/** Our cases are kept as .tsx.txt, so that the repo's own checks leave them alone. Native brc wants them under their real names. */
const work = mkdtempSync(join(tmpdir(), 'react-cases-'));
try {
  const mine = join(work, 'react');
  mkdirSync(mine);
  const kept = fileURLToPath(new URL('../fixtures/react/', import.meta.url));
  for (const file of filesIn(kept, /\.tsx\.txt$/)) writeFileSync(join(mine, basename(file, '.txt')), read(file));
  const own = filesIn(mine, /\.tsx$/);
  const cases = own.map((file) => ({ file, source: read(file), others: () => nothing, plan: fromEntrypoint }));
  wrong += await section('our cases', cases, lanesFor(mine, own), true);
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (args.record !== undefined) writeFileSync(args.record, `${JSON.stringify([...heard], null, 1)}\n`);

if (args.react !== undefined) {
  const root = join(args.react, 'compiler/packages');
  const dir = join(root, 'babel-plugin-react-compiler/src/__tests__/fixtures/compiler');
  const shared = read(join(root, 'snap/src/sprout/shared-runtime.ts'));
  const files = filesIn(dir, /\.[jt]sx?$/).filter((file) => read(file).includes('FIXTURE_ENTRYPOINT'));
  const others = (): Import => {
    let runtime: unknown = null;
    return (name) => {
      if (!name.endsWith('shared-runtime')) return nothing(name);
      runtime ??= world.open('shared-runtime.ts', shared, nothing);
      return runtime;
    };
  };
  const cases = files.map((file) => ({ file, source: read(file), others, plan: fromEntrypoint }));
  wrong += await section("React's own fixtures", cases, lanesFor(dir, files), false);
}

for (const dir of args.real ?? []) {
  const files = filesIn(dir, /\.tsx$/).filter((file) => read(file).length < 200_000);
  const cases = files.map((file) => ({ file, source: read(file), others: strangers, plan: fromExports }));
  wrong += await section(`real code: ${relative(process.cwd(), dir)}`, cases, lanesFor(dir, files), false);
}

if (args.out !== undefined) writeFileSync(args.out, `${JSON.stringify(report, null, 1)}\n`);
const [pass, fail] = args.wasm === undefined
  ? ["every answer oxc gave told the story of the source, or of React's own compiler.", `${wrong} answers from oxc told another story, or did not run.`]
  : ['every answer the guard took from brc told the same story as the source.', `${wrong} answers from brc got past the guard and told another story.`];
console.log(wrong === 0 ? `\nPASS: ${pass}` : `\nFAIL: ${fail}`);
process.exit(wrong === 0 ? 0 : 1);
