// The pinned engine against a new build on one disposable tree. Each has a server of its own, and only one runs at a time (the others are
// stopped), so nobody's listening costs anybody else anything. Every answer is held against the reference's answer from zero.
//   node race.mjs <tree> <report.json> <name>=<binary>[+nopage] ...        The first is the reference.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const [tree, report, ...pairs] = process.argv.slice(2), SECRETS = '--secrets=packages/engine/gitleaks.toml';
const ROUNDS = Number(process.env.ROUNDS ?? 6), EACH = Number(process.env.EACH ?? 8), DELAYS = [0, 15, 40, 150];
const list = pairs.map((p) => {
  const i = p.indexOf('='), bin = p.slice(i + 1);
  return { name: p.slice(0, i), bin: bin.replace('+nopage', ''), nopage: bin.endsWith('+nopage'), dir: mkdtempSync('/tmp/r-'), hello: [], zero: [], quiet: [], how: {}, crowd: [], edited: Object.fromEntries(DELAYS.map((d) => [d, []])), parts: Object.fromEntries(DELAYS.map((d) => [d, []])), cpu: 0, edits: 0 };
});
const at = (l, q) => { const s = [...l].sort((a, b) => a - b); return s[Math.max(0, Math.min(s.length - 1, Math.ceil(s.length * q) - 1))]; };
const r2 = (x) => Math.round(x * 100) / 100, sum = (l) => (l.length === 0 ? null : { n: l.length, middle: r2(at(l, 0.5)), p95: r2(at(l, 0.95)), least: r2(at(l, 0)) });
const drop = (v) => { if (v.nopage) for (const f of readdirSync(v.dir)) if (f.endsWith('.page')) rmSync(join(v.dir, f), { force: true }); };
const env = (v) => ({ ...process.env, SISO_LIVE_DIR: v.dir });
const run = (v, args) => {
  drop(v);
  const t = performance.now(), r = spawnSync(v.bin, args, { cwd: tree, env: env(v), encoding: 'latin1', maxBuffer: 1 << 28 });
  return { ms: performance.now() - t, code: r.status, out: r.stdout, err: r.stderr };
};
const many = (v, n) => { drop(v); const t = performance.now(); return Promise.all(Array.from({ length: n }, () => new Promise((done) => {
  const c = spawn(v.bin, ['live', 'check', SECRETS, '--time'], { cwd: tree, env: env(v) }), o = [], e = [];
  c.stdout.on('data', (d) => o.push(d)); c.stderr.on('data', (d) => e.push(d));
  c.on('close', (code) => done({ ms: performance.now() - t, code, out: Buffer.concat(o).toString('latin1'), err: Buffer.concat(e).toString('latin1') }));
}))); };
const turned = (i) => list.map((_, k) => list[(i + k) % list.length]);
const wrong = [], same = (what, a, b) => { if (a.code !== b.code || a.out !== b.out || a.code === 2 || a.code === null) wrong.push({ what, a: [a.code, a.out.slice(0, 200), a.err.slice(0, 200)], b: [b.code, b.out.slice(0, 200)] }); };
const parts = (s) => Object.fromEntries([...s.matchAll(/([a-z]+) (\d+)/g)].map((m) => [m[1], Number(m[2])]));
const how = (v, r) => { const h = /^[a-z]+/.exec(r.err)?.[0] ?? 'none'; v.how[h] = (v.how[h] ?? 0) + 1; return h; };
const cpu = (v) => { try { const s = readFileSync(`/proc/${v.server.pid}/stat`, 'utf8').split(') ')[1].split(' '); return (Number(s[11]) + Number(s[12])) * 10; } catch { return 0; } };
const live = ['live', 'check', SECRETS, '--time'];
let compared = 0, reds = 0;

for (let i = 0; i < 12; i++) { let ref; for (const v of turned(i)) { v.hello.push(run(v, ['version']).ms); const r = run(v, ['check', SECRETS]); v.zero.push(r.ms); ref ??= r; same(`zero ${i} ${v.name}`, r, ref); compared++; } }
for (const v of list) {
  v.server = spawn(v.bin, ['live', 'serve'], { env: env(v), stdio: ['ignore', 'ignore', 'pipe'] });
  await new Promise((done) => { v.server.stderr.once('data', done); v.server.once('exit', done); });
  for (let i = 0; i < 3; i++) run(v, live);
  await wait(700);
  v.server.kill('SIGSTOP');
}
const files = execFileSync('git', ['-C', tree, 'ls-files', 'packages/*.ts', 'bin/*.ts'], { encoding: 'utf8' }).trim().split('\n').filter((f) => !f.includes('fixtures'));
const FAULT = 'try { x(); } catch {}';
let k = 0;
const edit = () => {
  const f = join(tree, files[(k * 7919) % files.length]), was = readFileSync(f, 'utf8');
  writeFileSync(`${f}.tmp`, k % 3 === 0 ? `${FAULT}\n${was}` : `${was}// save ${k}\n`);
  renameSync(`${f}.tmp`, f);
  k++;
  return () => { writeFileSync(f, was); };
};
for (let r = 0; r < ROUNDS; r++) for (const v of turned(r)) {
  v.server.kill('SIGCONT');
  run(v, live); run(v, live);
  await wait(400);
  const from = cpu(v);
  for (let i = 0; i < 25; i++) { const a = run(v, live); if (how(v, a) !== 'compare') v.quiet.push(a.ms); }
  const zero = run(list[0], ['check', SECRETS]);
  same(`quiet ${r} ${v.name}`, run(v, live), zero); compared++;
  const start = cpu(v);
  for (const d of DELAYS) for (let i = 0; i < EACH; i++) {
    const back = edit();
    if (d > 0) await wait(d);
    const a = run(v, live), h = how(v, a), b = run(list[0], ['check', SECRETS]);
    same(`edit ${k} after ${d} ms ${v.name}`, a, b); compared++;
    if (b.code === 1) reds++;
    if (h !== 'compare' && h !== 'no') { v.edited[d].push(a.ms); v.parts[d].push(parts(a.err)); }
    if (i % 3 === 2) back();
    await wait(120);
  }
  v.cpu += cpu(v) - start; v.edits += DELAYS.length * EACH;
  for (let i = 0; i < 3; i++) {
    edit();
    const all = await many(v, 8), b = run(list[0], ['check', SECRETS]);
    v.crowd.push(Math.max(...all.map((x) => x.ms)));
    for (const a of all) { same(`crowd ${r} ${v.name}`, a, b); compared++; }
    await wait(120);
  }
  v.idleCpu = start - from;
  v.server.kill('SIGSTOP');
}
const each = (l) => Object.fromEntries(Object.keys(l[0] ?? {}).map((x) => [x, at(l.map((y) => y[x] ?? 0), 0.5)]));
const out = { machine: `${process.platform}-${process.arch}`, files: files.length, compared, reds, different: wrong.length, builds: {} };
for (const v of list) {
  const rss = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(v.server.pid)], { encoding: 'utf8' })) / 1024;
  v.server.kill('SIGCONT');
  const status = run(v, ['live', 'status']).out.trim();
  out.builds[v.name] = { startMs: sum(v.hello), zeroMs: sum(v.zero), quietMs: sum(v.quiet), afterEditMs: Object.fromEntries(DELAYS.map((d) => [`${d} ms later`, sum(v.edited[d])])), partsUs: Object.fromEntries(DELAYS.map((d) => [d, each(v.parts[d])])), eightAtOnceMs: sum(v.crowd), serverCpuMsAnEdit: r2(v.cpu / v.edits), serverRssMB: r2(rss), how: v.how, status };
  v.server.kill('SIGKILL');
}
out.wrong = wrong.slice(0, 6);
writeFileSync(report, `${JSON.stringify(out, null, 1)}\n`);
process.stdout.write(`${JSON.stringify(out, null, 1)}\n`);
process.exitCode = wrong.length === 0 && reds > 0 ? 0 : 1;
