// steps.mjs steps|files: runs what `siso ship` runs under the recorder, twice when the first is kept. Which could ever be skipped, and why not.
import { spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pushSteps } from '../../../bin/siso-check.ts';
import { recorderIn, shadow } from '../index.ts';
const store = mkdtempSync(join(tmpdir(), 'ship-')), rec = recorderIn(store), N = process.execPath;
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'UTC', LANG: 'C.UTF-8', SISO_TIME_SCALE: '4' };
const scars = JSON.stringify(JSON.parse(readFileSync('SCARS.json', 'utf8')));
const guards = [...new Set(scars.match(/[\w./-]+\.test\.ts/g))];
const gold = globSync(['packages/*/*-gate.test.ts', 'packages/rewrite-gates/**/*.test.ts', 'packages/shadow/shadow.test.ts', 'packages/truth/test/rewrite-parity.test.ts']);
const part = /^all(\d)of(\d)$/.exec(process.argv[2]);
const all = globSync(['bin/**/*.test.ts', 'packages/**/*.test.ts', 'test/**/*.test.ts', 'evals/**/*.test.ts']).filter((f) => !/node_modules|fixtures/.test(f)).sort();
const costs = JSON.parse(readFileSync('packages/testloop/test-costs.json', 'utf8')), cost = (f) => Number((costs.files ?? costs)[f]?.ms ?? (costs.files ?? costs)[f] ?? 300) || 300;
const load = [0, 0, 0, 0], mine = [];
if (part) for (const f of all.toSorted((a, b) => cost(b) - cost(a))) { const l = load.slice(0, Number(part[2])), k = l.indexOf(Math.min(...l)); load[k] += cost(f); if (k === Number(part[1]) - 1) mine.push(f); }
const list = part ? mine.map((f) => [f, [N, '--test', f]]) : process.argv[2] === 'steps' ? pushSteps('.').map((s) => [s.name, s.cmd])
  : [...new Set([...gold, ...guards, 'packages/kit/crater.test.ts', 'packages/knowledge/knowledge.test.ts'])].map((f) => [f, [N, '--test', f]]);
const rows = [];
for (const [name, cmd] of list) {
  const bare = performance.now(); if (!part) spawnSync(cmd[0], cmd.slice(1), { env, stdio: 'ignore', timeout: 120_000 }); let ms = Math.round(performance.now() - bare);
  const one = shadow(store, rec, cmd, env), two = one.lost.length ? null : shadow(store, rec, cmd, env);
  if (part) ms = one.ms;
  const of = [gold.includes(name) && 'gold', guards.includes(name) && 'guard'].filter(Boolean).join('+');
  rows.push({ name, of, ms, exit: one.exit, would: two?.would ?? 'never', apart: two?.apart });
  console.log(`@@ ${two?.would ?? 'never'}\t${ms}\t${one.ms}\t${one.exit}\t${of}\t${name}\t${(one.lost.length ? one.lost : two.why).slice(0, 6).join(' | ').slice(0, 420)}`);
}
const s = (w) => { const r = rows.filter((x) => x.would === w); return `${r.length} (${r.reduce((a, x) => a + x.ms, 0)} ms)`; };
console.log(`@@ TOTAL skip ${s('skip')}, run ${s('run')}, never ${s('never')}`);
