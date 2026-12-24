// Trial only: does in JavaScript, inside the caller, what the native part would do below it. CLEAN_START_WAY: today, one or snap.
// A call of `node <tool.ts> ...` becomes a call of the tool's one file or snapshot, if every file in it still has its hash. Else nothing changes.
const way = process.env.CLEAN_START_WAY, dir = process.env.CLEAN_START_DIR;
if (dir && way && require('node:worker_threads').isMainThread) {
  const cp = require('node:child_process'), fs = require('node:fs'), { hash } = require('node:crypto'), { resolve } = require('node:path');
  let index; const log = (s) => { try { fs.appendFileSync(process.env.CLEAN_START_LOG, `${s}\n`); } catch { } };
  const same = ([p, h]) => { try { return hash('sha256', fs.readFileSync(p)) === h; } catch { return false; } };
  const swap = (file, args, cwd) => {
    if (way === 'today' || (file !== process.execPath && file !== 'node') || !Array.isArray(args) || typeof args[0] !== 'string' || !args[0].endsWith('.ts')) return args;
    index ??= JSON.parse(fs.readFileSync(`${dir}/index.json`, 'utf8'));
    const entry = resolve(cwd ? String(cwd) : process.cwd(), args[0]), got = index[entry];
    if (!got?.[way]) { log(`none ${args[0].split('/').pop()}`); return args; }
    if (!got.files.every(same)) { log('changed'); return args; }
    log('swapped'); return way === 'one' ? [got.one, ...args.slice(1)] : ['--snapshot-blob', got.snap, entry, ...args.slice(1)];
  };
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const was = cp[name]; cp[name] = Object.defineProperties(function (file, args, ...rest) { const o = Array.isArray(args) ? rest[0] : args; return was.call(this, file, swap(file, args, o && typeof o === 'object' ? o.cwd : undefined), ...rest); }, Object.getOwnPropertyDescriptors(was));
  }
  require('node:module').syncBuiltinESMExports();
}
