// node zz-tree.mjs I/N: each test file alone, traced; then those that read most of the tree again, untraced, three times, for their cost.
import { spawn, execFileSync } from 'node:child_process'; import { readFileSync, existsSync, mkdtempSync } from 'node:fs'; import { join } from 'node:path'; import { tmpdir } from 'node:os';
const R = process.cwd(), [i, n] = process.argv[2].split('/').map(Number), W = mkdtempSync(join(tmpdir(), 'zz'));
const all = execFileSync('git', ['ls-files', '*.test.ts'], { encoding: 'utf8' }).trim().split('\n').filter((f) => !f.includes('fixture')), mine = all.filter((_, k) => k % n === i - 1);
const src = new Set(execFileSync('git', ['ls-files', 'packages/*.ts', 'bin/*.ts'], { encoding: 'utf8' }).trim().split('\n').filter((f) => !f.endsWith('.test.ts')));
const go = (f, k, trace) => new Promise((done) => { const o = join(W, `${k}`), env = { ...process.env, TZ: 'UTC' }; if (trace) Object.assign(env, { ZZ_ROOT: R, ZZ_OUT: o, NODE_OPTIONS: `--import ${import.meta.dirname}/zz-trace.mjs` });
  const c = spawn('bash', ['-c', 'TIMEFORMAT="@@%U %S %R"; time timeout -k 5 240 node --test --test-timeout=200000 "$1" >/dev/null 2>&1', '-', f], { env, stdio: ['ignore', 'ignore', 'pipe'] }); let e = ''; c.stderr.on('data', (d) => { e += d; });
  c.on('close', (code) => { const m = /@@([\d.]+) ([\d.]+) ([\d.]+)/.exec(e); done({ f, code, cpu: +(Number(m?.[1]) + Number(m?.[2])).toFixed(2), clock: Number(m?.[3]), seen: trace && existsSync(o) ? [...new Set(readFileSync(o, 'utf8').split('\n'))] : [] }); }); });
const pool = async (l, k, fn) => { const q = [...l.entries()], r = []; await Promise.all(Array.from({ length: k }, async () => { for (let e; (e = q.shift());) r[e[0]] = await fn(e[1], e[0]); })); return r; };
const res = await pool(mine, 4, (f, k) => go(f, k, true));
const rows = res.map((r) => ({ f: r.f, code: r.code, cpu: r.cpu, src: r.seen.filter((s) => s.startsWith('O ') && src.has(s.slice(2))).length, lists: r.seen.filter((s) => /^D (\.|packages|bin)( R)?$/.test(s)).map((s) => s.slice(2)),
  git: r.seen.filter((s) => /^X git .*(ls-files|grep|ls-tree|archive|worktree|clone|diff|status|write-tree)/.test(s)).length, tools: [...new Set(r.seen.filter((s) => /^X /.test(s) && !/^X git /.test(s)).map((s) => s.slice(2, 90)))].slice(0, 4) }));
const big = rows.filter((r) => r.src >= src.size * 0.5 || r.lists.length || r.git || r.tools.length);
for (const r of big) { const t = []; for (let k = 0; k < 3; k++) t.push(await go(r.f, `u${k}`, false)); t.sort((a, b) => a.cpu - b.cpu); r.aloneCpu = t[1].cpu; r.aloneClock = t[1].clock; r.aloneCode = t[1].code; }
console.log(`@@TOTAL ${JSON.stringify({ files: mine.length, sources: src.size, cpu: +rows.reduce((a, r) => a + r.cpu, 0).toFixed(1), red: rows.filter((r) => r.code).map((r) => r.f) })}`);
for (const r of big) console.log(`@@ROW ${JSON.stringify(r)}`);
