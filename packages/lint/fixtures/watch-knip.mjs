// node watch-knip.mjs <knip package> <knip's arguments>: runs knip and says on stderr what the reading of a file touched besides
// resolveModule: a call of node:fs or node:child_process, the clock, chance, the environment, the current folder.
// With WATCH_TOOTH=1 a visitor touches a file, the clock and the environment, to show that this sees it.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const [pkg, ...args] = process.argv.slice(2), tooth = process.env.WATCH_TOOTH === '1', seen = new Set(), plugins = new Set();
let reading = false, readings = 0;
const note = (what) => { if (reading) seen.add(what); };
for (const [name, o] of [['fs', fs], ['fs.promises', fs.promises], ['child_process', cp]]) for (const k of Object.keys(o)) {
  const f = o[k];
  if (typeof f !== 'function' || /^[A-Z]/.test(k)) continue;
  try { o[k] = Object.assign(function (...a) { note(`${name}.${k} ${String(a[0])}`); return f.apply(this, a); }, f); } catch { /* fs.promises is a getter */ }
}
syncBuiltinESMExports();
const { now } = Date, { random } = Math, { cwd } = process, RealDate = Date;
Date.now = () => { note('Date.now'); return now(); };
Math.random = () => { note('Math.random'); return random(); };
process.cwd = () => { note('process.cwd'); return cwd.call(process); };
globalThis.Date = new Proxy(RealDate, { construct: (D, a) => { if (a.length === 0) note('new Date'); return new D(...a); } });
process.env = new Proxy(process.env, { get: (e, k) => { note(`env ${String(k)}`); return e[k]; }, has: (e, k) => { note(`env ${String(k)}`); return k in e; } });

const { ProjectPrincipal: { prototype: P } } = await import(join(pkg, 'dist/ProjectPrincipal.js'));
const { WorkspaceWorker: { prototype: W } } = await import(join(pkg, 'dist/WorkspaceWorker.js'));
const { analyzeSourceFile, init } = P, { registerVisitors } = W;
W.registerVisitors = function (o) { registerVisitors.call(this, o); for (const n of o.registeredPlugins) plugins.add(n); };
if (tooth) P.init = function () { this.pluginVisitorObjects.push({ ImportDeclaration() { fs.existsSync('/'); Date.now(); void process.env.HOME; } }); init.call(this); };
P.analyzeSourceFile = function (f, ...a) {
  const real = this.resolveModule;
  this.resolveModule = (s, from) => { if (from !== f) note(`resolveModule from ${from}`); reading = false; try { return real(s, from); } finally { reading = true; } };
  reading = true;
  readings++;
  try { return analyzeSourceFile.call(this, f, ...a); } finally { reading = false; this.resolveModule = real; }
};
process.on('exit', () => { fs.writeSync(2, `\n@@ ${readings} readings, plugins ${[...plugins].join(',')}, besides: ${[...seen].join('; ') || 'nothing'}\n`); });
process.argv = [process.argv[0], join(pkg, 'bin/knip.js'), ...args];
await import(join(pkg, 'dist/cli.js'));
