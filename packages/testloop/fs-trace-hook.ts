// Pure-JS node:fs read tracer when Linux ptrace ftrace is unavailable; writes O/D/S paths to SISO_FS_TRACE_OUT.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const out = process.env['SISO_FS_TRACE_OUT'];
if (out) {
  const seen = new Set<string>(), origWrite = fs.writeFileSync.bind(fs);
  const rec = (k: string, p: unknown): void => {
    const s = typeof p === 'string' ? p : Buffer.isBuffer(p) ? p.toString('utf8') : p instanceof URL ? fileURLToPath(p) : null;
    if (s) seen.add(`${k} ${resolve(s)}`);
  };
  const wrap = (obj: typeof fs | typeof fs.promises, groups: readonly (readonly [string, readonly string[]])[]): void => {
    for (const [k, names] of groups) for (const n of names) {
      const fn: unknown = Reflect.get(obj, n);
      if (typeof fn === 'function') Reflect.set(obj, n, Object.assign((...a: unknown[]): unknown => { rec(k, a[0]); return Reflect.apply(fn, obj, a); }, fn));
    }
  };
  wrap(fs, [['O', ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream']], ['D', ['readdirSync', 'readdir', 'opendirSync', 'opendir']],
    ['S', ['statSync', 'stat', 'lstatSync', 'lstat', 'existsSync', 'accessSync', 'access', 'realpathSync', 'realpath']]]);
  wrap(fs.promises, [['O', ['readFile', 'open']], ['D', ['readdir', 'opendir']], ['S', ['stat', 'lstat', 'access', 'realpath']]]);
  syncBuiltinESMExports();
  process.on('exit', () => { try { origWrite(out, `${[...seen].join('\n')}\n`); } catch (err) { process.stderr.write(`fs-trace: ${String(err)}\n`); } });
}
