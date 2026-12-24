// node bundle.mjs <tree> <out folder>: every tool of ours as one file (<n>.mjs) and, where it can be made, as a V8 snapshot (<n>.blob).
// Every file keeps its own import.meta. In the one file nothing has run yet; in the snapshot the loading has.
// index.json: entry -> the files with their sha256, and what there is of it.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const tree = realpathSync(process.argv[2]), out = resolve(process.argv[3]); mkdirSync(out, { recursive: true });
const MAIN = /^if \((import\.meta\.main|process\.argv\[1\] && import\.meta\.url === pathToFileURL\(realpathSync\(process\.argv\[1\]\)\)\.href)\) (.*;)\s*$/m;
const entries = spawnSync('git', ['-C', tree, 'grep', '-l', '-E', 'import\\.meta\\.main|process\\.argv\\[1\\]', '--', '*.ts', ':!*.test.ts', ':!*fixture*'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((f) => join(tree, f));
const metas = (entry, later) => ({ name: 'meta', setup(b) { b.onLoad({ filter: /\.[mc]?ts$/ }, ({ path }) => {
  let s = readFileSync(path, 'utf8').replace(/^#!.*/, '');
  if (later && path === entry) { if (!MAIN.test(s)) throw new Error('no main line to split at'); s = s.replace(MAIN, (_, _g, run) => `globalThis.__main = async () => { ${run} };`); }
  return { loader: 'ts', contents: s.replace(/\bimport\.meta\.url\b/g, JSON.stringify(pathToFileURL(path).href)).replace(/\bimport\.meta\.dirname\b/g, JSON.stringify(dirname(path)))
    .replace(/\bimport\.meta\.filename\b/g, JSON.stringify(path)).replace(/\bimport\.meta\.main\b/g, String(path === entry)) }; }); } });
const make = (entry, o) => build({ entryPoints: [entry], bundle: true, platform: 'node', target: 'node24', packages: 'external', logLevel: 'silent', metafile: true, absWorkingDir: tree, ...o });
const why = (e) => String(e?.errors?.[0]?.text ?? e?.message ?? e).split('\n')[0].slice(0, 160);
const index = {}, no = { one: {}, snap: {} };
let next = 0;
await Promise.all([0, 1, 2, 3].map(async () => { while (next < entries.length) {
  const n = next++, entry = entries[n], got = {};
  try {
    const r = await make(entry, { format: 'esm', outfile: `${out}/${n}.mjs`, banner: { js: `process.argv[1]=${JSON.stringify(entry)};` }, plugins: [metas(entry, false)] });
    got.one = `${out}/${n}.mjs`; got.files = Object.keys(r.metafile.inputs).map((f) => { const p = join(tree, f); return [p, createHash('sha256').update(readFileSync(p)).digest('hex')]; });
  } catch (e) { no.one[why(e)] = (no.one[why(e)] ?? 0) + 1; continue; }
  try {
    await make(entry, { format: 'cjs', outfile: `${out}/${n}.cjs`, banner: { js: 'var module={exports:{}},exports=module.exports;' }, footer: { js: "require('node:v8').startupSnapshot.setDeserializeMainFunction(() => { void globalThis.__main(); });" }, plugins: [metas(entry, true)] });
    const r = spawnSync(process.execPath, ['--snapshot-blob', `${out}/${n}.blob`, '--build-snapshot', `${out}/${n}.cjs`], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`build ${r.status ?? r.signal}: ${/^(?:\w*Error.*|#.*(?:Check|Fatal).*)$/m.exec(r.stderr)?.[0] ?? r.stderr.trim().slice(-120)}`);
    got.snap = `${out}/${n}.blob`;
  } catch (e) { no.snap[why(e)] = (no.snap[why(e)] ?? 0) + 1; }
  index[entry] = got;
} }));
writeFileSync(join(out, 'index.json'), JSON.stringify(index));
console.log(`${entries.length} entries; as one file ${Object.keys(index).length}, as a snapshot ${Object.values(index).filter((x) => x.snap).length}`);
for (const k of ['one', 'snap']) console.log(` not as ${k}:`, JSON.stringify(Object.fromEntries(Object.entries(no[k]).sort((a, b) => b[1] - a[1]).slice(0, 8))));
