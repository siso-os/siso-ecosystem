// Several builds of one engine against each other on a disposable tree: from zero, asked twice, asked after an edit. The order turns.
//   node bench.mjs <tree> <report.json> <name>=<binary> ...          The first one is the reference: every answer is held against its answer from zero.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const [tree, report, ...pairs] = process.argv.slice(2), SECRETS = '--secrets=packages/engine/gitleaks.toml';
const ROUNDS = Number(process.env.ROUNDS ?? 25), EDITS = Number(process.env.EDITS ?? 60);
const list = pairs.map((p) => { const i = p.indexOf('='); return { name: p.slice(0, i), bin: p.slice(i + 1), dir: mkdtempSync('/tmp/b-') }; });
const middle = (l) => { const s = [...l].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const at = (l, q) => { const s = [...l].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * q) - 1)]; };
const r2 = (x) => Math.round(x * 100) / 100, sum = (l) => ({ middle: r2(middle(l)), p95: r2(at(l, 0.95)), least: r2(at(l, 0)) });
const run = (v, args) => {
  const t = performance.now(), r = spawnSync(v.bin, args, { cwd: tree, env: { ...process.env, SISO_LIVE_DIR: v.dir }, encoding: 'latin1', maxBuffer: 1 << 28 });
  return { ms: performance.now() - t, code: r.status, out: r.stdout, err: r.stderr };
};
const turned = (i) => list.map((_, k) => list[(i + k) % list.length]);
const wrong = [], got = new Map(list.map((v) => [v.name, { hello: [], zero: [], zeroParts: [], quiet: [], edited: [], parts: [] }]));
const same = (what, a, b) => { if (a.code !== b.code || a.out !== b.out || a.code === 2) wrong.push({ what, a: [a.code, a.out.slice(0, 200), a.err.slice(0, 200)], b: [b.code, b.out.slice(0, 200)] }); };
const parts = (s) => Object.fromEntries([...s.matchAll(/([a-z]+) (\d+)/g)].map((m) => [m[1], Number(m[2])]));
for (let i = 0; i < ROUNDS; i++) {
  let ref;
  for (const v of turned(i)) {
    const g = got.get(v.name);
    g.hello.push(run(v, ['version']).ms);
    const r = run(v, ['check', SECRETS, '--time']);
    g.zero.push(r.ms); g.zeroParts.push(parts(r.err));
    ref ??= r;
    same(`zero ${i} ${v.name}`, r, ref);
  }
}
const servers = [];
for (const v of list) {
  const s = spawn(v.bin, ['live', 'serve'], { env: { ...process.env, SISO_LIVE_DIR: v.dir }, stdio: ['ignore', 'ignore', 'pipe'] });
  await new Promise((done) => { s.stderr.once('data', done); s.once('exit', done); });
  servers.push(s);
  for (let i = 0; i < 3; i++) run(v, ['live', 'check', SECRETS]);
}
for (let i = 0; i < 150; i++) for (const v of turned(i)) { const r = run(v, ['live', 'check', SECRETS, '--time']); if (r.err.startsWith('ok')) got.get(v.name).quiet.push(r.ms); }
const files = execFileSync('git', ['-C', tree, 'ls-files', 'packages/*.ts', 'bin/*.ts'], { encoding: 'utf8' }).trim().split('\n').filter((f) => !f.includes('fixtures'));
const FAULT = 'try { x(); } catch {}';
let reds = 0;
for (let i = 0; i < EDITS; i++) {
  const f = join(tree, files[(i * 7919) % files.length]), was = readFileSync(f, 'utf8');
  writeFileSync(`${f}.tmp`, i % 3 === 0 ? `${FAULT}\n${was}` : `${was}// save ${i}\n`);
  renameSync(`${f}.tmp`, f);
  await wait(30);
  const said = turned(i).map((v) => [v, run(v, ['live', 'check', SECRETS, '--time'])]), zero = run(list[0], ['check', SECRETS]);
  if (zero.code === 1) reds++;
  for (const [v, r] of said) {
    same(`edit ${i} ${v.name}`, r, zero);
    if (r.err.startsWith('ok')) { got.get(v.name).edited.push(r.ms); got.get(v.name).parts.push(parts(r.err)); }
  }
}
const each = (l) => Object.fromEntries(Object.keys(l[0] ?? {}).map((k) => [k, middle(l.map((x) => x[k]))]));
const out = { machine: `${process.platform}-${process.arch}`, files: files.length, reds, different: wrong.length, builds: {} };
for (const [i, v] of list.entries()) {
  const g = got.get(v.name), rss = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(servers[i].pid)], { encoding: 'utf8' })) / 1024;
  out.builds[v.name] = { startMs: sum(g.hello), zeroMs: sum(g.zero), zeroUs: each(g.zeroParts), quietMs: sum(g.quiet), afterEditMs: sum(g.edited), afterEditUs: each(g.parts), serverRssMB: r2(rss) };
  servers[i].kill('SIGKILL');
}
out.wrong = wrong.slice(0, 5);
mkdirSync(join(report, '..'), { recursive: true });
writeFileSync(report, `${JSON.stringify(out, null, 1)}\n`);
process.stdout.write(`${JSON.stringify(out, null, 1)}\n`);
process.exitCode = wrong.length === 0 && reds > 0 ? 0 : 1;
