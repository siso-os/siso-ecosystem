// One line when a node starts and one when it ends. `boot`: processor time from exec until here, node's own start.
// How much of an entry is loading is not known here; load.py measures that apart. A killed node leaves only the first line.
const fs = require('node:fs'), out = process.env.CLEAN_START_OUT;
if (out && require('node:worker_threads').isMainThread) {
  const us = () => { const u = process.cpuUsage(); return u.user + u.system; };
  const put = (o) => { try { fs.appendFileSync(out, `${JSON.stringify(o)}\n`); } catch { } };
  const boot = us();
  put({ s: 1, pid: process.pid, up: process.ppid, boot, at: Date.now(), flags: process.execArgv, args: process.argv.slice(1, 6).map((a) => a.slice(0, 300)), cwd: process.cwd(), entry: process.env.CLEAN_START_FILE ?? null });
  process.on('exit', () => put({ e: 1, pid: process.pid, cpu: us() }));
}
