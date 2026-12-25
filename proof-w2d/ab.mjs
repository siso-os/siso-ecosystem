// usage: node w2d-ab.mjs <rounds> ; interleaves before/after of each migrated file: same place, contents swapped in a copy named *.before.test.ts
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
const files = ['packages/gates/v2/cache.test.ts','packages/fleet/fleet-git.test.ts','packages/kit/auto-update.test.ts','packages/kit/module-pr.test.ts','packages/agent-kit/spawn-upgrade.test.ts'];
const rounds = Number(process.argv[2] ?? 3), only = process.argv[3];
const out = [];
for (const f of files.filter((x) => !only || x.includes(only))) {
  const old = f.replace(/\.test\.ts$/, '.w2dbefore.test.ts');
  copyFileSync(join('proof-w2d/before', basename(f) + '.txt'), old);
  try {
    for (let i = 0; i < rounds; i++) for (const [k, p] of i % 2 ? [['after', f], ['before', old]] : [['before', old], ['after', f]]) {
      const t = performance.now(), c0 = process.resourceUsage();
      const r = spawnSync('/usr/bin/time', [process.platform === 'darwin' ? '-p' : '-p', process.execPath, '--test', '--test-reporter=tap', p], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
      const wall = performance.now() - t;
      const n = (w) => Number(new RegExp(`^# ${w} (\\d+)`, 'm').exec(r.stdout)?.[1]);
      const cpu = [...r.stderr.matchAll(/^(?:user|sys) ([\d.]+)/gm)].reduce((s, m) => s + Number(m[1]), 0);
      const names = r.stdout.split('\n').filter((l) => /^\s*not ok/.test(l)).map((l) => l.trim());
      const row = { f: basename(f), k, wall: Math.round(wall), cpu: +cpu.toFixed(2), pass: n('pass'), fail: n('fail'), names };
      out.push(row); console.log(JSON.stringify(row));
    }
  } finally { rmSync(old, { force: true }); }
}
writeFileSync('/tmp/out/ab.json', JSON.stringify(out));
