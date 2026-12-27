// connected: which code reaches a program that really runs. A file can be finished, tested and listed in its folder's index.ts,
// and still do nothing, because no program calls it; an import graph cannot tell, since the index imports it. A bundler can: it
// builds each program and drops what nothing in it can reach, right down the chain. What is left of a file, against all of its
// code, says how much of it the programs really use.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import type { Metafile, Plugin } from 'esbuild';
import { isRecord, parseJson, strings } from '../contract/contract.api.ts';

/** Bytes of a file's code in the built programs: all of it, and what is left once unreachable code is dropped. Types weigh nothing. */
export interface Weight { readonly whole: number; readonly kept: number }

const CODE = /\.(?:[cm]?[jt]sx?|json)$/;
/** Pages import styles, pictures and SQL; they carry no code to judge, so each one is loaded as an empty file. */
const notCode: Plugin = {
  name: 'not-code',
  setup(b) { b.onLoad({ filter: /./ }, ({ path }) => (CODE.test(path) ? undefined : { contents: '', loader: 'empty' })); },
};

/** The bytes each file has in what was built, the most of any output. */
function weigh(meta: Metafile): Map<string, number> {
  const by = new Map(Object.keys(meta.inputs).map((path) => [path, 0]));
  for (const out of Object.values(meta.outputs)) {
    for (const [path, part] of Object.entries(out.inputs)) by.set(path, Math.max(by.get(path) ?? 0, part.bytesInOutput));
  }
  return by;
}

/** Every file of `repo` that the programs load. Nothing is written. Throws when a program does not build: half an answer would
 *  call live code dead. A file's whole weight comes from a second build in which every loaded file is a program of its own, so all it
 *  exports counts. Turning the dropping off is not enough: esbuild then still leaves out a file of plain functions that nothing calls.
 *  When `only` is given, only those loaded code files run through the second build; every loaded file stays in the map with its `kept`
 *  weight (and `whole: 0` outside `only`). */
export async function weighPrograms(repo: string, programs: readonly string[], only?: ReadonlySet<string>): Promise<Map<string, Weight>> {
  const bundle = async (paths: readonly string[], splitting: boolean): Promise<Map<string, number>> => weigh((await build({
    absWorkingDir: repo, entryPoints: paths.map((path, i) => ({ in: resolve(repo, path), out: String(i) })), bundle: true, splitting, write: false,
    metafile: true, outdir: '.out/connected', platform: 'node', format: 'esm', target: 'esnext', packages: 'external', logLevel: 'silent',
    plugins: [notCode],
  })).metafile);
  const kept = await bundle(programs, false);
  const targets = only === undefined ? undefined : [...kept.keys()].filter((path) => CODE.test(path) && only.has(path));
  let whole: Map<string, number> = new Map();
  if (targets === undefined) whole = await bundle([...kept.keys()].filter((path) => CODE.test(path)), true);
  else if (targets.length > 0) whole = await bundle(targets, true);
  return new Map([...kept].map(([path, used]) => [path, { whole: only === undefined || only.has(path) ? (whole.get(path) ?? 0) : 0, kept: used }]));
}

export type Reach = 'runs' | 'loaded-only' | 'not-loaded';
/** A file that keeps under a tenth of its code is loaded, not connected: what is left is a constant or two that something else reads. */
export const reachOf = (weight: Weight | undefined): Reach =>
  (weight === undefined ? 'not-loaded' : weight.kept * 10 < weight.whole ? 'loaded-only' : 'runs');

export interface Unconnected { readonly file: string; readonly reach: Exclude<Reach, 'runs'>; readonly bytes: number }
/** The files among `source` that no program uses, the largest first within each kind. `size` gives the bytes of a file nobody loads. */
export function unconnected(source: readonly string[], weights: ReadonlyMap<string, Weight>, size: (path: string) => number): Unconnected[] {
  return source.flatMap((file): Unconnected[] => {
    const weight = weights.get(file), reach = reachOf(weight);
    return reach === 'runs' ? [] : [{ file, reach, bytes: weight?.whole ?? size(file) }];
  }).toSorted((a, b) => (a.reach === b.reach ? b.bytes - a.bytes : a.reach < b.reach ? -1 : 1));
}

/** The programs a repo says it really runs: `prodEntrypoints` in its gates.config.json. None when it names none. */
export function declaredPrograms(repo: string): string[] {
  const path = join(repo, 'gates.config.json'), config = existsSync(path) ? parseJson(readFileSync(path, 'utf8')) : null;
  return isRecord(config) ? strings(config['prodEntrypoints']).filter((p) => CODE.test(p)) : [];
}
