#!/usr/bin/env node
// How long does each React compiler take, in one warm process, on the same files, taking turns?
//   node packages/compiler/bin/react-speed.ts --wasm brc.wasm [--native brc] [--rounds 10] [--out speed.json] <dir> ...
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { compileReactFast, type Compiler } from '../brc-guard.ts';
import { loadBrc, startBrc } from '../brc-wasm.ts';
import { babel, filesIn, oxc, parser, read } from '../bench/contenders.ts';
import { quantile, row } from '../quantile.core.ts';

const { values: args, positionals: dirs } = parseArgs({
  allowPositionals: true,
  options: { wasm: { type: 'string' }, 'own-build': { type: 'boolean', default: false }, native: { type: 'string' },
    rounds: { type: 'string', default: '10' }, out: { type: 'string' } },
});
if (args.wasm === undefined || dirs.length === 0) throw new Error('--wasm <brc.wasm> and at least one directory are needed');

const rounds = Number(args.rounds);
const parse = parser();
const brc = (args['own-build'] ? startBrc : loadBrc)(readFileSync(args.wasm));
const [react, port] = [babel(), oxc()];
const guarded = (fallbacks: readonly Compiler[]) => (file: string, source: string): string => compileReactFast(file, source, { brc, parse, fallbacks }).code;
const lanes: readonly (Compiler & { readonly note: string })[] = [
  { ...react, note: 'babel-plugin-react-compiler, the one everybody runs' },
  { ...port, note: 'oxc-transform-react, the same compiler ported to Rust' },
  { name: 'brc raw', compile: (_file, source) => brc(source), note: 'brc.wasm with nothing checked: wrong answers count as answers' },
  { name: 'guard>oxc', compile: guarded([port, react]), note: 'compileReactFast: brc where its answer is proven, else oxc, else babel' },
  { name: 'guard>babel', compile: guarded([react]), note: 'compileReactFast without oxc: brc where its answer is proven, else babel' },
];

const report: Record<string, unknown> = {};
for (const dir of dirs) {
  const files = filesIn(dir, /\.tsx$/).filter((file) => read(file).length < 200_000).map((file) => ({ file, source: read(file) }));
  const title = basename(relative(process.cwd(), dir)) || dir;
  // Which files does brc answer? Asked once, off the clock.
  const byBrc = new Set<string>();
  let nothing = 0;
  for (const { file, source } of files) {
    try {
      const { by } = compileReactFast(file, source, { brc, parse, fallbacks: [port, react] });
      if (by === 'brc') byBrc.add(file);
      if (by === 'none') nothing += 1;
    } catch {
      continue; // No compiler takes this file, so nobody's time on it counts for a hit.
    }
  }
  const took = new Map(lanes.map(({ name }) => [name, { wall: [] as number[], cpu: [] as number[], hits: [] as number[], failed: 0 }]));
  // The first round warms every lane up and is thrown away.
  for (let round = 0; round <= rounds; round += 1) {
    for (const lane of [...lanes.slice(round % lanes.length), ...lanes.slice(0, round % lanes.length)]) {
      const kept = took.get(lane.name);
      if (kept === undefined) continue;
      kept.failed = 0;
      let onHits = 0;
      const before = process.cpuUsage();
      const start = performance.now();
      for (const { file, source } of files) {
        const from = performance.now();
        try {
          lane.compile(file, source);
        } catch {
          kept.failed += 1;
        }
        if (byBrc.has(file)) onHits += performance.now() - from;
      }
      const wall = performance.now() - start;
      const cpu = process.cpuUsage(before);
      if (round === 0) continue;
      kept.wall.push(wall);
      kept.cpu.push((cpu.user + cpu.system) / 1000);
      kept.hits.push(onHits);
    }
  }
  const worked = files.length - nothing;
  const share = `${byBrc.size} of the other ${worked} (${(100 * byBrc.size / Math.max(1, worked)).toFixed(1)}%)`;
  console.log(`\n== ${title}: ${files.length} files, ${nothing} with nothing to memoize, brc's answer proven for ${share}, n=${rounds}`);
  const base = took.get('babel');
  const slow = base === undefined ? 0 : quantile(base.wall, 0.5);
  const slowHits = base === undefined ? 0 : quantile(base.hits, 0.5);
  console.log(row('lane', 'p50 ms', 'p95 ms', 'CPU p50 ms', 'ms per file', 'against babel', 'against babel, files brc answered', 'no answer'));
  console.log(row(...Array.from({ length: 8 }, () => '---')));
  const rows = lanes.map(({ name, note }) => {
    const kept = took.get(name) ?? { wall: [], cpu: [], hits: [], failed: 0 };
    const [p50, p95, cpu, hits] = [quantile(kept.wall, 0.5), quantile(kept.wall, 0.95), quantile(kept.cpu, 0.5), quantile(kept.hits, 0.5)];
    const times = [`${(slow / p50).toFixed(1)}x`, `${(slowHits / hits).toFixed(1)}x`];
    console.log(row(name, p50.toFixed(1), p95.toFixed(1), cpu.toFixed(1), (p50 / files.length).toFixed(3), ...times, kept.failed));
    return { name, note, p50, p95, cpu, hits, failed: kept.failed };
  });
  if (args.native !== undefined) {
    const ran = spawnSync(args.native, ['bench-corpus', dir], { encoding: 'utf8', maxBuffer: 1 << 28 });
    console.log(`native brc on its own bench (${ran.status ?? 'killed'}):\n${ran.stdout.split('\n').slice(-8).join('\n')}`);
  }
  report[title] = { files: files.length, nothing, byBrc: byBrc.size, rounds, rows };
}
if (args.out !== undefined) writeFileSync(args.out, `${JSON.stringify(report, null, 1)}\n`);
