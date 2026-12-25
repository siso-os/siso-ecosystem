// 50 repositories each way, turn about: time to make them, then the same work in both and every answer compared.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { fastInitGitRepo } = await import(`${process.cwd()}/packages/testloop/fast-git-template.api.ts`);
const root = mkdtempSync(join(tmpdir(), 'w2d50-')), N = 50, ms = { git: [], fast: [], gitCfg: [], fastCfg: [] };
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z', GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z' };
const git = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8', env }); if (r.status) throw new Error(r.stderr); return r.stdout; };
const timed = (to, f) => { const s = performance.now(); f(); to.push(performance.now() - s); };
let apart = 0, answers = 0;
for (let i = 0; i < N; i++) {
  const a = join(root, `a${i}`), b = join(root, `b${i}`), c = join(root, `c${i}`), d = join(root, `d${i}`);
  const both = [() => timed(ms.git, () => git(root, 'init', '-q', '-b', 'main', a)), () => timed(ms.fast, () => fastInitGitRepo(b))];
  for (const f of i % 2 ? both : both.toReversed()) f();
  const cfg = [() => timed(ms.gitCfg, () => { git(root, 'init', '-q', '-b', 'main', c); git(c, 'config', 'user.name', 't'); git(c, 'config', 'user.email', 't@example.test'); }),
    () => timed(ms.fastCfg, () => fastInitGitRepo(d, { config: { 'user.name': 't', 'user.email': 't@example.test' } }))];
  for (const f of i % 2 ? cfg : cfg.toReversed()) f();
  const work = (r) => { mkdirSync(join(r, 'src')); writeFileSync(join(r, 'src', 'f.txt'), `file ${i}\n`);
    return [git(r, 'status', '--porcelain=v2', '-b'), git(r, 'add', '-A'), git(r, 'status', '--porcelain=v2', '-b'), git(r, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', `c${i}`), git(r, 'rev-parse', 'HEAD'), git(r, 'config', '--local', '--list')]; };
  const x = work(a), y = work(b), z = [...work(c)], w = [...work(d)];
  for (const [p, q] of [[x, y], [z, w]]) for (const [k, v] of p.entries()) { answers++; if (v !== q[k]) { apart++; console.log('APART', i, k, v, q[k]); } }
}
rmSync(root, { recursive: true, force: true });
const med = (l) => l.toSorted((a, b) => a - b)[l.length >> 1], sum = (l) => l.reduce((a, b) => a + b, 0);
for (const [k, l] of Object.entries(ms)) console.log(k.padEnd(8), `median ${med(l).toFixed(2)} ms, all 50: ${sum(l).toFixed(0)} ms`);
console.log(JSON.stringify({ answers, apart, initTimes: +(med(ms.git) / med(ms.fast)).toFixed(1), withConfigTimes: +(med(ms.gitCfg) / med(ms.fastCfg)).toFixed(1) }));
