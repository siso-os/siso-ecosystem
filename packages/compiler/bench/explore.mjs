// Throwaway: first look at every contender's speed and output.
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const [corpus, brcBin, wasm] = process.argv.slice(2);
const files = [];
const walk = (d) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (n === 'node_modules') continue;
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.tsx$/.test(n)) files.push(p);
  }
};
walk(corpus);
const src = files.map((f) => readFileSync(f, 'utf8'));
console.log(`corpus ${corpus}: ${files.length} files, ${src.reduce((a, s) => a + s.length, 0)} bytes`);
const babel = req('@babel/core');
const plugin = req('babel-plugin-react-compiler');
const oxcT = req('oxc-transform-react');
const oxcP = await import('oxc-parser');
const enc = new TextEncoder();
const dec = new TextDecoder();
const inst = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasm)), {}).exports;
const brcWasm = (s) => {
  const i = enc.encode(s);
  const p = 1024;
  const o = p + i.length + 64;
  const cap = Math.max(65536, i.length * 4);
  new Uint8Array(inst.memory.buffer, p, i.length).set(i);
  const w = inst.brc_compile(p, i.length, o, cap);
  return w < 0 ? null : dec.decode(new Uint8Array(inst.memory.buffer, o, w));
};
const lanes = {
  'babel-plugin-react-compiler': (s, f) => babel.transformSync(s, {
    filename: f, babelrc: false, configFile: false, parserOpts: { plugins: ['jsx', 'typescript'] }, plugins: [[plugin.default ?? plugin, {}]],
  }).code,
  'oxc-transform-react jsx:preserve': (s, f) => oxcT.transformSync(f, s, { jsx: 'preserve' }).code,
  'oxc-transform-react full': (s, f) => oxcT.transformSync(f, s, {}).code,
  'oxc-transform-react compiler off': (s, f) => oxcT.transformSync(f, s, { reactCompiler: false }).code,
  'brc.wasm raw': (s) => brcWasm(s),
  'oxc-parser json': (s, f) => oxcP.parseSync(f, s).program.body.length,
  'oxc-parser raw': (s, f) => oxcP.parseSync(f, s, { rawTransfer: true, preserveParens: false }).program.body.length,
};
for (const [name, fn] of Object.entries(lanes)) {
  const ts = [];
  let errs = 0;
  let memo = 0;
  let first = '';
  for (let r = 0; r < 6; r++) {
    const c = process.cpuUsage();
    const t = performance.now();
    errs = 0;
    memo = 0;
    for (let i = 0; i < src.length; i++) {
      try {
        const o = fn(src[i], files[i]);
        if (typeof o === 'string' && o.includes('compiler-runtime')) memo++;
      } catch (e) {
        errs++;
        first ||= `${files[i]} ${String(e.message).slice(0, 200)}`;
      }
    }
    const u = process.cpuUsage(c);
    ts.push([performance.now() - t, (u.user + u.system) / 1000]);
  }
  const warm = ts.slice(1).map((x) => x[0]).toSorted((a, b) => a - b);
  console.log(`${name}: cold ${ts[0][0].toFixed(1)} ms, warm p50 ${warm[2].toFixed(1)} ms = ${(warm[2] / src.length).toFixed(4)} ms/file, cpu ${ts[3][1].toFixed(1)}; `
    + `memoized ${memo}/${src.length}, errors ${errs} ${first}`);
}
for (let r = 0; r < 4; r++) {
  const out = '/tmp/brc-out';
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const t = performance.now();
  const x = spawnSync(brcBin, ['compile', corpus, '--out', out], { encoding: 'utf8', maxBuffer: 1 << 28 });
  console.log(`brc native compile --out: ${(performance.now() - t).toFixed(1)} ms exit ${x.status}`);
}
const bench = spawnSync(brcBin, ['bench-corpus', corpus], { encoding: 'utf8' });
console.log(bench.stdout, bench.stderr);
console.log('--- sample oxc output');
console.log(lanes['oxc-transform-react jsx:preserve'](src[0], files[0]).slice(0, 3000));
