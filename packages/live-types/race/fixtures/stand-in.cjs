#!/usr/bin/env node
// Stands in for the resident checker in race.test.ts: the same command, and Microsoft's compiler does the checking.
// Named `liar` it leaves out the last error, and named `mixer` it answers for every tree with the errors of the first one. Those are the
// mistakes the races are there to find.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { basename, join } = require('node:path');

const [verb, ...args] = process.argv.slice(2), home = process.env.LIVE_HOME ?? '', cwd = process.cwd();
const at = (name) => join(home, name);
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
const no = (why) => { process.stderr.write(`live-types: ${why}\n`); process.exit(75); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function resident() {
  let one;
  try { one = JSON.parse(fs.readFileSync(at('one'), 'utf8')); } catch { return null; }
  return alive(one.pid) ? one : null;
}
function end() {
  const one = resident();
  fs.rmSync(at('one'), { force: true });
  if (one) process.kill(one.pid);
}
function errors(config, cwd = process.cwd()) {
  const r = spawnSync(fs.readFileSync(join(__dirname, 'tsc'), 'utf8'), ['--noEmit', '--pretty', 'false', '-p', config], { cwd, encoding: 'utf8' });
  const lines = r.stdout.split('\n').filter(Boolean);
  if (basename(__filename) === 'liar') lines.pop();
  return lines.map((l) => `${l}\n`).join('');
}
function check() {
  if (process.env.LIVE_MIN_FREE === '101') no('no room');
  if (process.env.LIVE_MAX_MB && fs.existsSync(at('too-big'))) no('too big');
  while (!resident()) {
    let lock;
    try { lock = fs.openSync(at('lock'), 'wx'); } catch { pause(); continue; }
    if (!resident()) {
      const p = spawn(process.execPath, [__filename, 'serve', cwd], { detached: true, stdio: 'ignore' });
      fs.writeFileSync(at('part'), JSON.stringify({ pid: p.pid, cwd }));
      fs.renameSync(at('part'), at('one'));
      p.unref();
    }
    fs.closeSync(lock);
    fs.rmSync(at('lock'));
  }
  const config = args[args.indexOf('-p') + 1];
  if (!fs.existsSync(join(cwd, config))) no('no config');
  const text = fs.readFileSync(join(cwd, config), 'utf8');
  try { JSON.parse(text); } catch { no('the config has errors'); }
  if (/isolatedDeclarations|noSuchOption/.test(text)) no('the config');
  const out = errors(config, basename(__filename) === 'mixer' ? resident().cwd : cwd);
  if (process.env.LIVE_MAX_MB) { fs.writeFileSync(at('too-big'), ''); end(); }
  if (process.env.LIVE_IDLE_MIN === '0' || process.env.LIVE_PRESSED === '4') end();
  process.stdout.write(out);
  process.exitCode = out ? 2 : 0;
}
function stdio() {
  // Like the real one it keeps an answer for each tree until it hears of an edit there, so a race that does not say so is wrong.
  let tree = cwd;
  const kept = new Map();
  process.stdout.write('ready\n');
  require('node:readline').createInterface({ input: process.stdin }).on('line', (q) => {
    fs.appendFileSync(join(__dirname, 'asked'), `${q.split(' ')[0]}\n`);
    if (q === 'quit') process.exit(0);
    if (q.startsWith('at ') && basename(__filename) !== 'mixer') tree = q.slice(3);
    if (q.startsWith('drop ')) kept.delete(q.slice(5));
    if (q.startsWith('edit ')) kept.delete(tree);
    if (q !== 'errors') { process.stdout.write('done 1.5 ms\n'); return; }
    const out = kept.get(tree) ?? errors(args[0], tree);
    kept.set(tree, out);
    process.stdout.write(`errors ${Buffer.byteLength(out)}\n${out}`);
  });
}
// It ends by itself when a race broke off and left it.
if (verb === 'serve') { setInterval(() => { if (!fs.existsSync(home)) process.exit(); }, 500); setTimeout(() => process.exit(), 600_000); }
else if (verb === 'check') check();
else if (verb === 'stdio') stdio();
else if (verb === 'stop') end();
else process.stdout.write(`${resident() ? 'running' : 'none'}\n`);
