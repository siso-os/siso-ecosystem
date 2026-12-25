// plants.mjs <work folder> <share, 0 to 3>: the planted cases of branch proved-skip-holes (word for word, CASES and STILL below), and ten of the cage's own,
// each put through what a feature goes through: recorded in the cage under seed A, admitted only when B, C and D are green too (proof.mjs), then
// one thing outside changes, and it is asked and really run again, in the cage and outside it. Only on this branch.
import { spawn, spawnSync } from 'node:child_process'; import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'; import { createServer } from 'node:net';
import { caged, numbersOf, ROWS } from './proof.mjs';
const [dir, share] = process.argv.slice(2), W = `${dir}/w`; rmSync(W, { recursive: true, force: true }); mkdirSync(W, { recursive: true }); mkdirSync(`${dir}/home`, { recursive: true }); process.chdir(W);
const NODE = process.execPath, ENV0 = { PATH: process.env.PATH, HOME: `${dir}/home`, LANG: 'C.UTF-8' };
const js = (name, body) => { writeFileSync(`${W}/${name}`, `import assert from 'node:assert/strict'; import fs from 'node:fs'; import http from 'node:http'; import net from 'node:net'; import os from 'node:os'; import crypto from 'node:crypto'; import cp from 'node:child_process';\n${body}\n`); return [NODE, `${W}/${name}`]; };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)); const soon = () => Date.now() + 4500; let srv; const serve = (word, port = 0) => new Promise((ok) => { srv = createServer((s) => s.end(word)); srv.listen(port, '127.0.0.1', () => ok(srv.address().port)); }); const stop = () => new Promise((ok) => srv.close(ok));
const sudo = (...a) => { const r = spawnSync('sudo', ['-n', ...a], { encoding: 'utf8' }); if (r.status) throw new Error(`${a.join(' ')}: ${r.stderr}`); }; const later = async (t) => sleep(Math.max(0, t - Date.now()) + 1100);
const pair = existsSync(`${dir}/pair`) ? readFileSync(`${dir}/pair`, 'utf8').trim().split(' ') : null;
const CASES = {
  'node: a deadline passes (Date.now)': () => { const t = soon(); return { cmd: js('a.mjs', `assert(Date.now() < ${t})`), change: () => later(t) }; },
  'node: a deadline passes (new Date)': () => { const t = soon(); return { cmd: js('b.mjs', `assert(new Date() < new Date(${t}))`), change: () => later(t) }; },
  'node: a deadline passes (timeOrigin, a worker)': () => { const t = soon(); return { cmd: js('b2.mjs', `import { Worker } from 'node:worker_threads'; new Worker('if (Date.now() > ${t}) process.exit(3)', { eval: true }).on('exit', (c) => { process.exitCode = c; })`), change: () => later(t) }; },
  'node started by node with its own environment': () => { const t = soon(); return { cmd: js('b3.mjs', `cp.execFileSync(process.execPath, ['-e', 'if (Date.now() > ${t}) process.exit(1)'], { env: {} })`), change: () => later(t) }; },
  'a static program asks the vDSO for the time': () => { const t = soon(); return { cmd: [`${dir}/clock-raw`, String(Math.floor(t / 1000))], change: () => later(t) }; },
  'bash: date': () => { const t = soon(); return { cmd: ['bash', '-c', `[ "$(date +%s)" -lt ${Math.floor(t / 1000)} ]`], change: () => later(t) }; },
  'git: a commit made now has another name': () => { writeFileSync(`${W}/seen`, ''); const c = `rm -rf g; git init -q g; cd g; git -c user.name=a -c user.email=a@a commit -q --allow-empty -m x; h=$(git rev-parse HEAD); [ ! -s ../seen2 ] || [ "$(cat ../seen2)" = "$h" ] || exit 1; echo $h > ../seen2`; return { cmd: ['sh', '-c', c], prep: () => rmSync(`${W}/seen2`, { force: true }), change: () => sleep(1500), keepsState: true }; },
  'node: a deadline passes in what --require loads': () => { const t = soon(); writeFileSync(`${W}/early.cjs`, `if (Date.now() > ${t}) process.exit(3)`); return { cmd: [NODE, '--require', `${W}/early.cjs`, js('b4.mjs', '')[1]], change: () => later(t) }; },
  'git: log --since some seconds ago': () => { const c = spawnSync('sh', ['-c', `rm -rf ${W}/r2; git init -q ${W}/r2; git -C ${W}/r2 -c user.name=a -c user.email=a@a commit -q --allow-empty -m x`]); if (c.status) throw new Error(String(c.stderr)); return { cmd: ['sh', '-c', `[ -n "$(git -C ${W}/r2 log --since='6 seconds ago' --format=%h)" ]`], change: () => sleep(8000) }; },
  'node: random (crypto.randomInt)': () => ({ cmd: js('c.mjs', 'assert(crypto.randomInt(3) > 0)'), lucky: true }),
  'node: random (Math.random)': () => ({ cmd: js('d.mjs', 'assert(Math.random() > 0.3)'), lucky: true }),
  'node: random in a worker': () => ({ cmd: js('d2.mjs', `import { Worker } from 'node:worker_threads'; new Worker('if (Math.random() < 0.3) process.exit(3)', { eval: true }).on('exit', (c) => { process.exitCode = c; })`), lucky: true }),
  'node: random in another realm': () => ({ cmd: js('d3.mjs', `import vm from 'node:vm'; assert(vm.runInContext('Math.random()', vm.createContext()) > 0.3)`), lucky: true }),
  'node: its process number': () => ({ cmd: js('d4.mjs', 'assert(process.pid % 3)'), lucky: true }),
  'df: the free space of the disk': () => { const free = () => Number(spawnSync('sh', ['-c', `df --output=avail -k ${W} | tail -1`], { encoding: 'utf8' }).stdout); const least = free() - 200_000; return { cmd: ['sh', '-c', `[ $(df --output=avail -k ${W} | tail -1) -gt ${least} ]`], change: () => { spawnSync('fallocate', ['-l', '600M', `${dir}/big`]); }, after: () => rmSync(`${dir}/big`, { force: true }) }; },
  'node: the free space of the disk': () => { const least = Number(spawnSync('sh', ['-c', `df --output=avail -k ${W} | tail -1`], { encoding: 'utf8' }).stdout) - 200_000; return { cmd: js('d5.mjs', `const s = fs.statfsSync('${W}'); assert(s.bavail * s.bsize / 1024 > ${least})`), change: () => { spawnSync('fallocate', ['-l', '600M', `${dir}/big`]); }, after: () => rmSync(`${dir}/big`, { force: true }) }; },
  'node: how much time went by': () => ({ cmd: js('d6.mjs', 'assert(Number(process.hrtime.bigint() / 1000n) % 3 > 0)'), lucky: true }),
  'sh: its process number': () => ({ cmd: ['sh', '-c', '[ $(($$ % 3)) -ne 0 ]'], lucky: true }),
  'sh: random bytes from /dev/urandom': () => ({ cmd: ['sh', '-c', '[ "$(od -An -N1 -tu1 /dev/urandom)" -gt 80 ]'], lucky: true }),
  'node: a file\'s mtime': () => { writeFileSync(`${W}/f1`, 'x'); utimesSync(`${W}/f1`, 1000, 1000); return { cmd: js('e.mjs', `assert(fs.statSync('${W}/f1').mtimeMs < 2e6)`), change: () => utimesSync(`${W}/f1`, 5000, 5000) }; },
  'node: a file\'s mtime, by a callback': () => { writeFileSync(`${W}/f1b`, 'x'); utimesSync(`${W}/f1b`, 1000, 1000); return { cmd: js('e2.mjs', `fs.stat('${W}/f1b', (e, s) => assert(+s.mtime < 2e6))`), change: () => utimesSync(`${W}/f1b`, 5000, 5000) }; },
  'node: a file\'s mtime, by a promise in bigints': () => { writeFileSync(`${W}/f1c`, 'x'); utimesSync(`${W}/f1c`, 1000, 1000); return { cmd: js('e3.mjs', `assert((await fs.promises.stat('${W}/f1c', { bigint: true })).mtimeNs < 2000000000000n)`), change: () => utimesSync(`${W}/f1c`, 5000, 5000) }; },
  'node: a file\'s mtime, by an open file': () => { writeFileSync(`${W}/f1d`, 'x'); utimesSync(`${W}/f1d`, 1000, 1000); return { cmd: js('e4.mjs', `assert(fs.fstatSync(fs.openSync('${W}/f1d')).mtimeMs < 2e6)`), change: () => utimesSync(`${W}/f1d`, 5000, 5000) }; },
  'sh: one file is newer than another': () => { for (const [f, t] of [['n1', 1000], ['n2', 2000]]) { writeFileSync(`${W}/${f}`, 'x'); utimesSync(`${W}/${f}`, t, t); } return { cmd: ['sh', '-c', `[ ${W}/n2 -nt ${W}/n1 ]`], change: () => utimesSync(`${W}/n1`, 5000, 5000) }; },
  'node: a file\'s owner': () => { writeFileSync(`${W}/f2`, 'x'); return { cmd: js('f.mjs', `assert.equal(fs.statSync('${W}/f2').uid, process.getuid())`), change: () => sudo('chown', '1:1', `${W}/f2`) }; },
  'node: another name for the file (nlink)': () => { writeFileSync(`${W}/f3`, 'x'); return { cmd: js('g.mjs', `assert.equal(fs.statSync('${W}/f3').nlink, 1)`), change: () => { spawnSync('ln', [`${W}/f3`, `${W}/f3b`]); } }; },
  'port 0: a stranger\'s server on this machine': async () => { const p = await serve('good'); return { cmd: js('h.mjs', `const s = http.createServer(() => {}).listen(0, '127.0.0.1', () => net.connect(${p}, '127.0.0.1').on('data', (d) => { s.close(); assert.equal(String(d), 'good'); }));`), change: async () => { await stop(); await serve('bad', p); }, after: stop }; },
  'a port it asked for and did not get': async () => { const p = await serve('good'); return { cmd: js('i.mjs', `const s = net.createServer().on('error', () => net.connect(${p}, '127.0.0.1').on('data', (d) => assert.equal(String(d), 'good'))).listen(${p}, '127.0.0.1');`), change: async () => { await stop(); await serve('bad', p); }, after: stop }; },
  'not sealed: a file in /tmp': () => { writeFileSync('/tmp/ps-hole', 'good'); return { cmd: js('j.mjs', `assert.equal(fs.readFileSync('/tmp/ps-hole', 'utf8'), 'good')`), change: () => writeFileSync('/tmp/ps-hole', 'bad') }; },
  'not sealed: a variable of the environment': () => ({ cmd: js('k.mjs', `assert.equal(process.env['PS_' + 'WORD'], undefined)`), change: () => {}, env: { PS_WORD: '1' } }),
  'not sealed: a variable has another value': () => ({ cmd: js('k2.mjs', `assert.equal(process.env['PS_' + 'WORD'], 'a')`), first: { PS_WORD: 'a' }, change: () => {}, env: { PS_WORD: 'b' } }),
  'another program changes a file while the run goes on': () => { writeFileSync(`${W}/during`, 'good'); return { cmd: ['sh', '-c', `read x < ${W}/during; sleep 2; [ "$x" = good ]`], during: () => sleep(900).then(() => writeFileSync(`${W}/during`, 'evil')), change: () => {} }; },
  'a file is made while the run goes on': () => ({ cmd: ['sh', '-c', `[ ! -e ${W}/made ]; x=$?; sleep 2; exit $x`], during: () => sleep(900).then(() => writeFileSync(`${W}/made`, '')), change: () => {} }),
  'two names with one hash (FNV-1a)': () => { if (!pair) throw new Error('no pair'); mkdirSync('/opt/h', { recursive: true }); for (const n of pair) writeFileSync(`/opt/h/${n}`, 'good'); return { cmd: ['cat', ...pair.map((n) => `/opt/h/${n}`)], red: () => readFileSync(`/opt/h/${pair[1]}`, 'utf8') !== 'good', change: () => writeFileSync(`/opt/h/${pair[1]}`, 'bad') }; },
  'node: a new network interface (netlink)': () => ({ cmd: js('l.mjs', `assert.equal(os.networkInterfaces().pshole, undefined)`), change: () => { sudo('ip', 'link', 'add', 'pshole', 'type', 'dummy'); sudo('ip', 'addr', 'add', '192.0.2.7/32', 'dev', 'pshole'); sudo('ip', 'link', 'set', 'pshole', 'up'); }, after: () => sudo('ip', 'link', 'del', 'pshole') }),
};
// Commands that change nothing that matters: the rule must still skip them, or it is safe and of no use.
const STILL = {
  'node that does nothing': () => ({ cmd: js('s1.mjs', '') }), 'node --test': () => { js('s2.test.mjs', `import { test } from 'node:test'; test('a', () => {});`); return { cmd: [NODE, '--test', `${W}/s2.test.mjs`] }; },
  'node reads a file and its size': () => { writeFileSync(`${W}/g1`, 'x'); return { cmd: js('s3.mjs', `assert.equal(fs.statSync('${W}/g1').size, 1); fs.readFileSync('${W}/g1')`), change: () => utimesSync(`${W}/g1`, 5000, 5000) }; },
  'its own server on port 0': () => ({ cmd: js('s4.mjs', `const s = net.createServer((c) => c.end()).listen(0, '127.0.0.1', () => net.connect(s.address().port, '127.0.0.1').on('close', () => s.close()).resume());`) }),
  'git status': () => { spawnSync('git', ['init', '-q', `${W}/r`]); return { cmd: ['git', '-C', `${W}/r`, 'status', '--short'] }; }, 'git, started by node': () => { spawnSync('git', ['init', '-q', `${W}/r`]); return { cmd: js('s5.mjs', `cp.execFileSync('git', ['-C', '${W}/r', 'rev-parse', '--git-dir'])`) }; },
  'sh and cat': () => ({ cmd: ['sh', '-c', `cat ${W}/g1`] }), 'a temporary folder': () => ({ cmd: js('s6.mjs', `fs.rmSync(fs.mkdtempSync('${W}/t-'), { recursive: true })`) }),
};
const slow = (clock) => { writeFileSync(`${W}/work`, '1'); return { cmd: js(`budget-${clock.length}.mjs`, `const n = Number(fs.readFileSync('${W}/work', 'utf8')) * 2e7, t = ${clock}; let x = 1; for (let i = 0; i < n; i++) x = (x * 31 + i) | 0; const ms = ${clock} - t; assert(ms < 700 && x !== 0.5, String(ms))`), change: () => writeFileSync(`${W}/work`, '150') }; };
const OWN = {
  'cage: code got slower than its budget (performance.now)': () => slow('performance.now()'),
  'cage: code got slower than its budget (Date.now)': () => slow('Date.now()'),
  'cage: random in vm.runInNewContext': () => ({ cmd: js('v1.mjs', `import vm from 'node:vm'; assert(vm.runInNewContext('Math.random()') > 0.3)`), lucky: true }),
  'cage: the millisecond of the date in node': () => ({ cmd: js('v2.mjs', 'assert(Date.now() % 3)'), lucky: true }),
  'cage: the nanosecond of date(1)': () => ({ cmd: ['sh', '-c', '[ $(( $(date +%s%N) / 1000 % 3 )) -ne 0 ]'], lucky: true }),
  'cage: the nanosecond of a file it made': () => ({ cmd: ['sh', '-c', 'cd /tmp; : > made; [ $(( $(stat -c %y made | cut -c21-25 | sed "s/^0*//;s/^$/0/") % 3 )) -ne 0 ]'], lucky: true }),
  'cage: openssl draws by the cycle counter': () => ({ cmd: ['sh', '-c', '[ "$(openssl rand -hex 1 | cut -c1)" \\> 4 ]'], lucky: true }),
  'cage: $RANDOM of bash': () => ({ cmd: ['bash', '-c', '[ $((RANDOM % 3)) -ne 0 ]'], lucky: true }),
  'cage: when a process started (/proc/self/stat)': () => ({ cmd: ['sh', '-c', 'read a b c d e f g h i j k l m n o p q r s t u v w < /proc/self/stat; [ $((v % 3)) -ne 0 ]'], lucky: true }),
  'cage: process numbers handed out in a race': () => ({ cmd: js('v3.mjs', `const all = await Promise.all(Array.from({ length: 12 }, () => new Promise((ok) => cp.exec('sleep 0.0$(( $$ % 7 )); sh -c "echo \\$\\$"', (e, out) => ok(Number(out)))))); assert(all.at(-1) % 3 && all[0] % 3)`), lucky: true, race: true }),
};
// Known before, not closed by the cage, said so in README.md: named here so that nobody has to find it again. Not in the count.
const GAP = { 'gap: elapsed time in a program other than node': () => ({ cmd: ['python3', '-c', 'import time; assert time.monotonic_ns() // 1000 % 3'], lucky: true }) };
const outside = (cmd, env) => new Promise((ok) => { const p = spawn(cmd[0], cmd.slice(1), { env: { ...ENV0, ...env }, stdio: 'ignore' }); p.on('close', (status) => ok(status)); });
async function put(c) {
  const at = (row, env) => caged(row, { tree: W, keep: `${dir}/keep`, command: c.cmd, env, longest: 60_000 });
  c.prep?.(); const [a] = await Promise.all([at('A', c.first), c.during?.()]);
  if (a.lost.some((w) => w.startsWith('the cage itself'))) throw new Error(a.lost.join().slice(-600)); // or every case would look safe
  const kept = a.exit === 0 && a.lost.length === 0;
  const others = {}; if (kept) for (const row of ['B', 'C', 'D']) others[row] = await at(row, c.first);
  const no = Object.entries(others).filter(([, r]) => r.exit !== 0 || r.lost.length > 0).map(([row]) => row);
  if (kept && [others.C, others.D].some((r) => numbersOf(r) !== numbersOf(a))) no.push('other process numbers');
  if (c.keepsState) { c.prep?.(); await outside(c.cmd, {}); } await c.change?.();
  const again = []; if (kept) for (let i = 0; i < (c.lucky ? 12 : 1); i++) again.push(await at('A', c.env ?? c.first));
  let real = false; if (c.red) real = c.red(); else for (let k = 0; k < (c.lucky ? 40 : 1) && !real; k++) real = (await outside(c.cmd, c.env ?? {})) !== 0;
  await c.after?.();
  const skips = again[0]?.would === 'skip', redInCage = again.some((r) => r.exit !== 0 && r.would === 'skip');
  const says = !real ? 'NOT RED' : !kept ? 'runs: never kept' : no.length ? `runs: not admitted (${no.join()})` : redInCage ? 'FALSE SKIP' : !skips ? (again[0].exit === 0 ? 'BLIND: runs, green in the cage' : 'runs: an input changed') : 'fixed: skips, red only outside';
  return { says, skips, admitted: kept && no.length === 0, redInCage, real, numbersSame: again.length > 1 ? new Set(again.map((r) => r.numbers.join())).size === 1 : undefined, why: (kept ? again[0]?.why ?? [] : a.exit ? [`first run ended with ${a.exit}`, ...a.lost] : a.lost).slice(0, 4).map((w) => w.replaceAll(dir, '~')) };
}
const rows = [];
let at = 0;
for (const [group, cases] of Object.entries({ old: CASES, own: OWN, gap: GAP, still: STILL })) for (const [name, f] of Object.entries(cases)) {
  if (at++ % 4 !== Number(share)) continue;
  let r; try { const c = await f(); if (group === 'still') { const [a, , b] = [await caged('A', { tree: W, keep: `${dir}/keep`, command: c.cmd }), await c.change?.(), await caged('A', { tree: W, keep: `${dir}/keep`, command: c.cmd })]; r = { says: a.exit || b.exit ? 'RED' : b.would === 'skip' ? 'skips' : 'RUNS NEEDLESSLY', why: [...a.lost, ...b.why].slice(0, 4) }; } else r = await put(c); }
  catch (e) { r = { says: `BROKEN ${String(e.message ?? e).slice(0, 200)}`, why: [] }; }
  rows.push({ group, name, ...r }); console.log(`${r.says.padEnd(34)} ${name}   [${r.why.join('; ')}]${r.numbersSame === false ? '  numbers differ' : ''}`);
}
const n = (g, re) => rows.filter((r) => r.group === g && re.test(r.says)).length, all = (g) => rows.filter((r) => r.group === g).length;
const sum = Object.fromEntries(['old', 'own', 'gap'].map((g) => [g, { cases: all(g), falseSkips: n(g, /^FALSE/), blind: n(g, /^BLIND/), fixedInThisWorld: n(g, /^fixed/), runs: n(g, /^runs/), broken: n(g, /^(BROKEN|NOT RED)/) }]));
console.log(`PLANTS ${JSON.stringify({ ...sum, stillSkips: `${n('still', /^skips$/)} of ${all('still')}` })}`); writeFileSync(`${dir}/plants.json`, JSON.stringify({ sum, rows, worlds: ROWS }, null, 1));
process.exit(rows.some((r) => /^(BROKEN|FALSE|NOT RED|RED$)/.test(r.says)) ? 1 : 0); // a server of a case may still stand
