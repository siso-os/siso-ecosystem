// node bundle.mjs <entry.ts> <out folder>: the tool as one file (one.mjs, one.cjs) and as a V8 snapshot (snap.blob).
// Every file keeps its own import.meta. Nothing in one.mjs or one.cjs has run yet; in snap.blob the loading has.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [entry, out] = process.argv.slice(2).map((p) => resolve(p)); mkdirSync(out, { recursive: true });
const metas = (main) => ({ name: 'meta', setup(b) { b.onLoad({ filter: /\.[mc]?ts$/ }, ({ path }) => ({ loader: 'ts', contents: readFileSync(path, 'utf8').replace(/^#!.*/, '')
  .replace(/\bimport\.meta\.url\b/g, JSON.stringify(pathToFileURL(path).href)).replace(/\bimport\.meta\.dirname\b/g, JSON.stringify(dirname(path)))
  .replace(/\bimport\.meta\.filename\b/g, JSON.stringify(path)).replace(/\bimport\.meta\.main\b/g, path === entry ? main : 'false') })); } });
const make = (format, outfile, main) => build({ entryPoints: [entry], bundle: true, platform: 'node', target: 'node24', format, outfile, packages: 'external', logLevel: 'silent', metafile: true, plugins: [metas(main)] });
const say = {}, first = (e) => String(e?.errors?.[0]?.text ?? e?.message ?? e).split('\n')[0].slice(0, 200);
try { const r = await make('esm', `${out}/one.mjs`, 'true'); say.files = Object.keys(r.metafile.inputs).length; } catch (e) { say.mjs = first(e); }
try { await make('cjs', `${out}/one.cjs`, 'true'); } catch (e) { say.cjs = first(e); }
try {
  // `if (import.meta.main) ...` becomes a function the new process calls: the rest of the file has run when the snapshot was made.
  const src = readFileSync(entry, 'utf8'); if (!/^if \(import\.meta\.main\) /m.test(src)) throw new Error('no `if (import.meta.main)` line to split at');
  await make('cjs', `${out}/snap.cjs`, 'globalThis.__later'); const js = readFileSync(`${out}/snap.cjs`, 'utf8').replace(/^if \(globalThis\.__later\) (.*)$/m, "require('node:v8').startupSnapshot.setDeserializeMainFunction(() => { $1 });").replace(/^if \(globalThis\.__later\)\n\s*(.*)$/m, "require('node:v8').startupSnapshot.setDeserializeMainFunction(() => { $1 });");
  if (js.includes('__later')) throw new Error('the main line was not split'); writeFileSync(`${out}/snap.cjs`, js);
  const r = spawnSync(process.execPath, ['--snapshot-blob', `${out}/snap.blob`, '--build-snapshot', `${out}/snap.cjs`], { encoding: 'utf8' });
  const warned = [...new Set([...r.stderr.matchAll(/built-in module "([^"]+)"/g)].map((m) => m[1]))]; if (warned.length) say.unsupported = warned;
  if (r.status !== 0) throw new Error(`snapshot build ${r.status ?? r.signal}: ${r.stderr.split('\n').filter((l) => /Error|FATAL|Check/.test(l))[0] ?? r.stderr.slice(-160)}`);
} catch (e) { say.snap = first(e); }
console.log(JSON.stringify(say));
