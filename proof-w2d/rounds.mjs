// Which of the files that said the same both ways are worth declaring: one round to warm up, then six each way, turn about.
import { join } from 'node:path';
const { runFile, trustedClock } = await import(join(process.cwd(), 'packages/testloop/warpclock-runner.ts'));
const root = process.cwd(), clock = trustedClock(root, '/tmp/warp-build'); if ('error' in clock) throw new Error(clock.error);
const med = (l) => l.toSorted((a, b) => a - b)[l.length >> 1];
for (const f of process.argv.slice(2)) {
  runFile(root, f, null);
  const real = [], warp = [];
  for (let i = 0; i < 6; i++) for (const [to, lib] of i % 2 ? [[real, null], [warp, clock.lib]] : [[warp, clock.lib], [real, null]]) to.push(runFile(root, f, lib));
  const green = (l) => `${l.filter((r) => r.green).length}/${l.length}`;
  console.log('ROUNDS', f, 'real', med(real.map((r) => r.ms)), 'ms', green(real), 'warped', med(warp.map((r) => r.ms)), 'ms', green(warp), 'tests', [...new Set([...real, ...warp].map((r) => r.counts?.pass))].join(), 'skipped', med(warp.map((r) => Math.round(r.warpedMs))), 'ms');
}
