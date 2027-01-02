#!/usr/bin/env node
// Stands in for the resident `live-types` binary in `ox.ts door` tests: keeps one sleeper per LIVE_HOME, retires an older build's socket,
// replaces a different binary path, and runs cold oxlint.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const { join } = require('node:path');

const home = process.env.LIVE_HOME, verb = process.argv[2], self = process.argv[1];
if (!home) process.exit(75);
const pidFile = join(home, 'pid'), whoFile = join(home, 'who'), sock = join(home, 'sock');

if (verb === 'serve') {
  setTimeout(() => { process.exit(0); }, 20_000);
  setInterval(() => {}, 1000);
} else if (verb === 'stop') {
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (pid > 1) try { process.kill(pid, 'SIGKILL'); } catch {}
    fs.rmSync(pidFile, { force: true });
    fs.rmSync(whoFile, { force: true });
  }
  process.exit(0);
} else {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const askOld = () => new Promise((done) => {
    if (!fs.existsSync(sock)) return done(true);
    let reply = '';
    const c = net.createConnection(sock, () => { c.end('lint\n'); });
    c.setEncoding('utf8').on('data', (d) => { reply += d; }).on('end', () => {
      fs.rmSync(sock, { force: true });
      done(reply.includes('\n76 '));
    }).on('error', () => { done(true); });
  });
  const lock = join(home, 'lock');
  const ensure = () => {
    for (let i = 0; i < 400; i++) {
      try { fs.mkdirSync(lock); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); }
    }
    try {
      const oldPid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : 0;
      const oldWho = fs.existsSync(whoFile) ? fs.readFileSync(whoFile, 'utf8') : '';
      if (oldPid > 1 && alive(oldPid)) {
        if (oldWho === self) return oldPid;
        try { process.kill(oldPid, 'SIGKILL'); } catch {}
      }
      const p = spawn(self, ['serve'], { detached: true, stdio: 'ignore', env: process.env });
      p.unref();
      fs.writeFileSync(pidFile, `${String(p.pid)}\n`);
      fs.writeFileSync(whoFile, self);
      return p.pid;
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  };
  void askOld().then((ok) => {
    if (!ok) process.exit(75);
    const pid = ensure();
    if (verb === 'check') process.exit(0);
    if (verb !== 'oxlint') process.exit(75);
    const a = process.argv.slice(3), rest = [], left = [];
    let node = '', script = '', config = '';
    for (let i = 0; i < a.length; i++) {
      if (a[i] === '--node') node = a[++i] ?? '';
      else if (a[i] === '--script') script = a[++i] ?? '';
      else if (a[i] === '--library') i++;
      else if (a[i] === '--config') config = a[++i] ?? '';
      else if (a[i] === '--ignore-pattern') left.push('--ignore-pattern', a[++i] ?? '');
      else rest.push(a[i]);
    }
    const r = spawnSync(node, [script, '-c', config, '--format', 'json', ...left, ...rest], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (r.error || !alive(pid)) process.exit(75);
    const { diagnostics, number_of_files: n } = JSON.parse(r.stdout);
    process.stdout.write(`${String(n)} files, state ${'0'.repeat(32)}\n`);
    for (const d of diagnostics) process.stdout.write(`${JSON.stringify(d)}\n`);
  });
}
