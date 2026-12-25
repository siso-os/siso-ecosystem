// Real cages: planted checks through siso-proved-worlds, then what siso-proved-skip answers for each.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const repo = process.cwd(), base = '/opt/w', tree = join(base, 'tree'), keep = join(base, 'keep'), own = join(repo, 'packages/proved-skip');
mkdirSync(tree, { recursive: true }); mkdirSync(keep, { recursive: true });
const files = {
  'data.txt': 'seven\n',
  'calm.mjs': `import { readFileSync } from 'node:fs'; if (readFileSync('data.txt', 'utf8') !== 'seven\\n') process.exit(1);`,
  'calm.test.mjs': `import assert from 'node:assert/strict'; import { test } from 'node:test'; import { readFileSync } from 'node:fs'; test('calm', () => { assert.equal(readFileSync('data.txt', 'utf8'), 'seven\\n'); });`,
  'perf.mjs': `const t = performance.now(); JSON.stringify([1, 2, 3]); if (performance.now() - t >= 50) process.exit(1);`,
  'hrtime.mjs': `const t = process.hrtime.bigint(); JSON.stringify([1, 2, 3]); if (process.hrtime.bigint() - t >= 50_000_000n) process.exit(1);`,
  'date.mjs': `const t = Date.now(); JSON.stringify([1, 2, 3]); if (Date.now() - t >= 50) process.exit(1);`,
  'wait.mjs': `const t = performance.now(); setTimeout(() => { if (performance.now() - t >= 50) process.exit(1); }, 5);`,
  'under50.test.mjs': `import assert from 'node:assert/strict'; import { test } from 'node:test'; test('done in under 50 ms', () => { const t = performance.now(); JSON.stringify([1, 2, 3]); assert.ok(performance.now() - t < 50); });`,
  'year.mjs': `if (new Date().getFullYear() !== 2025) process.exit(1);`,
  'pid.mjs': `if (process.pid > 4000) process.exit(1);`,
  'date.sh': `a=$(date +%s%N); true; b=$(date +%s%N); [ $(( (b - a) / 1000000 )) -lt 50 ]`,
  'epoch.sh': `a=$EPOCHREALTIME; true; b=$EPOCHREALTIME; [ $(( (\${b/./} - \${a/./}) / 1000 )) -lt 50 ]`,
  'seconds.sh': `a=$SECONDS; true; [ $(( SECONDS - a )) -lt 1 ]`,
  'clock.py': `import time, sys\na = time.monotonic(); b = time.monotonic(); sys.exit(1 if b - a >= 0.05 else 0)`,
  'wall.py': `import time, sys\na = time.time(); b = time.time(); sys.exit(1 if b - a >= 0.05 else 0)`,
  'perf.pl': `use Time::HiRes qw(clock_gettime CLOCK_MONOTONIC); my $a = clock_gettime(CLOCK_MONOTONIC); my $b = clock_gettime(CLOCK_MONOTONIC); exit($b - $a >= 0.05 ? 1 : 0);`,
  'two.sh': `a=$(date +%s%N); b=$(date +%s%N); [ $(( (b - a) / 1000000 )) -lt 50 ]`,
  'sleep.py': `import time, sys\na = time.monotonic(); time.sleep(0.01); sys.exit(1 if time.monotonic() - a >= 0.05 else 0)`,
  'bare.mjs': `import { spawnSync } from 'node:child_process'; const r = spawnSync(process.execPath, ['-e', 'const t = performance.now(); JSON.stringify([1]); process.exit(performance.now() - t >= 50 ? 1 : 0)'], { env: { PATH: process.env.PATH } }); process.exit(r.status ?? 9);`,
  'calm.py': `import sys\nsys.exit(0 if open('data.txt').read() == 'seven\\n' else 1)`,
  'git.sh': `cd "$(mktemp -d)" && git init -q . && echo a > a && git add a && git -c user.name=t -c user.email=t@example.test commit -qm one && git log --oneline | grep -q one`,
  'umask.mjs': `if (process.umask() !== 0o022) process.exit(1);`,
};
for (const [f, text] of Object.entries(files)) writeFileSync(join(tree, f), text);
const node = process.execPath, cmd = (f) => f === 'two.sh' || f === 'git.sh' ? ['sh', f] : f.endsWith('.sh') ? ['bash', f] : f.endsWith('.py') ? ['python3', f] : f.endsWith('.pl') ? ['perl', f] : f.includes('.test.') ? [node, '--test', f] : [node, f];
const run = (bin, args, cwd = tree) => spawnSync(node, [join(own, 'bin', bin), ...args], { cwd, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
const lib = () => { const d = readdirSync(keep).find((x) => existsSync(join(keep, x, 'libdw.so'))); return join(keep, d, 'libdw.so'); };
const inA = (command, cwd = tree) => { // the still world once more, as a later run would ask
  const r = spawnSync(join(own, 'cage/cage.sh'), [cwd, keep, node, join(own, 'bin/siso-proved-skip.ts'), keep, '--world=1766534400-a', '--cage=1000-1-1', '--', ...command], { encoding: 'utf8', env: { ...process.env, DW_LIB: lib() } });
  return `${r.status} ${r.stderr.trim().split('\n').at(-1)?.slice(0, 200)}`;
};
const said = () => existsSync(join(keep, 'said.jsonl')) ? readFileSync(join(keep, 'said.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
const out = [];
const want = { 'calm.mjs': 0, 'calm.test.mjs': 0, 'perf.mjs': 1, 'hrtime.mjs': 1, 'date.mjs': 1, 'wait.mjs': 1, 'under50.test.mjs': 1, 'year.mjs': 1, 'pid.mjs': 1, 'clock.py': 1, 'wall.py': 1, 'perf.pl': 1, 'two.sh': 1, 'sleep.py': 1, 'bare.mjs': 1, 'calm.py': 0, 'git.sh': 0 };
let bad = 0;
for (const f of Object.keys(files).filter((x) => x !== 'data.txt')) {
  const before = said().length, r = run('siso-proved-worlds.ts', [keep, '--', ...cmd(f)]), lines = said().slice(before);
  const row = { check: f, status: r.status, worlds: lines.map((l) => `${l.cage}:${l.exit}${l.lost.length ? ' lost' : ''}`), says: r.stderr.trim().split('\n').slice(0, 4), lost: lines.flatMap((l) => l.lost).slice(0, 3), again: inA(cmd(f)) };
  if (f in want && r.status !== want[f]) { bad++; row.WRONG = `wanted ${want[f]}`; }
  if (!(f in want)) row.gapIfAdmitted = r.status === 0;
  out.push(row); console.log(JSON.stringify(row));
}
// a real test file of the repo, and time for four worlds against one plain run
for (const f of process.argv.slice(2)) {
  const t0 = performance.now(), p = spawnSync(node, ['--test', f], { cwd: repo, env: { ...process.env, TZ: 'UTC' }, encoding: 'utf8' }), t1 = performance.now();
  const before = said().length, r = run('siso-proved-worlds.ts', [keep, '--', node, '--test', f], repo), t2 = performance.now(), lines = said().slice(before);
  const row = { file: f, plain: p.status, plainMs: Math.round(t1 - t0), four: Math.round(t2 - t1), status: r.status, worlds: lines.map((l) => `${l.cage}:${l.exit}`), says: r.stderr.trim().split('\n').slice(0, 4).map((s) => s.slice(0, 240)) };
  out.push(row); console.log(JSON.stringify(row));
}
writeFileSync('/tmp/out/worlds.json', JSON.stringify(out, null, 1));
// umask, on the real clock: kept under one umask, asked under another
const store2 = join(base, 'umask'); mkdirSync(store2, { recursive: true });
for (const mask of ['022', '077']) {
  const r = spawnSync('bash', ['-c', `umask ${mask}; exec "$@"`, '_', node, join(own, 'bin/siso-proved-skip.ts'), store2, '--', node, 'umask.mjs'], { cwd: tree, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } });
  console.log('umask', mask, 'exit', r.status, r.stderr.trim().slice(-300));
}
console.log('umask said', readFileSync(join(store2, 'said.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { const { would, exit, wrong, lost, why } = JSON.parse(l); return JSON.stringify({ would, exit, wrong, lost, why }); }).join('\n'));
process.exitCode = bad > 0 ? 1 : 0;
