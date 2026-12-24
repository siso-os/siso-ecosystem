// node attack.mjs <recorder> <holds> <play>: runs a program, plants one change, runs it again, and asks what the store would have said.
// Each planted change must be noticed ("would" never appears). The controls change nothing that counts and must be found the same.
import { spawn } from 'node:child_process'; import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
const [rec, holds, play] = process.argv.slice(2), top = mkdtempSync('/tmp/recall-attack-'), HOOK = join(import.meta.dirname, 'hook.ts'), rows = [];
const node = (code) => [process.execPath, '-e', code], sh = (code) => ['/bin/sh', '-c', code];
/** cmd; plant(dir) between the runs; o.env2 for the second run; o.same: a control; o.never: must not even be kept. */
const C = {
  'control: nothing changed': { cmd: sh('cat in; echo err >&2; exit 3'), same: true },
  'control: node, nothing changed': { cmd: node('process.stdout.write(require("fs").readFileSync("in"))'), same: true },
  'control: another file changed': { cmd: sh('cat in'), plant: (d) => writeFileSync(`${d}/other`, '2'), same: true },
  'control: it writes files': { cmd: sh('mkdir -p out/a; cat in > out/a/b; chmod 700 out/a/b; ln -s b out/a/l'), plant: (d) => rmSync(`${d}/out`, { recursive: true }), same: true },
  'control: it removes a file': { cmd: sh('cat gone; rm gone'), plant: (d) => writeFileSync(`${d}/gone`, 'x'), same: true },
  'one input byte': { cmd: sh('cat in'), plant: (d) => writeFileSync(`${d}/in`, 'two') },
  'one input byte, node': { cmd: node('process.stdout.write(require("fs").readFileSync("in"))'), plant: (d) => writeFileSync(`${d}/in`, 'two') },
  'another program': { cmd: ['./tool'], plant: (d) => writeFileSync(`${d}/tool`, '#!/bin/sh\necho two\n') },
  'another program earlier on the path': { cmd: ['tool2'], env: { PATH: './bin:/usr/bin:/bin' }, plant: (d) => { mkdirSync(`${d}/bin`); writeFileSync(`${d}/bin/tool2`, '#!/bin/sh\necho two\n', { mode: 0o755 }); }, pre: (d) => { writeFileSync(`${d}/tool2`, ''); }, alsoFail: true },
  'another program a program starts': { cmd: sh('./tool'), plant: (d) => writeFileSync(`${d}/tool`, '#!/bin/sh\necho two\n') },
  'a variable': { cmd: sh('echo $X'), env: { X: '1' }, env2: { X: '2' } }, 'a new variable': { cmd: sh('echo $X'), env2: { X: '2' } },
  'the locale': { cmd: sh('sort in'), env: { LC_ALL: 'C' }, env2: { LC_ALL: 'C.UTF-8' } }, 'the time zone': { cmd: node('console.log(new Intl.DateTimeFormat().resolvedOptions().timeZone)'), env: { TZ: 'UTC' }, env2: { TZ: 'Asia/Tokyo' } },
  'a file that appeared': { cmd: sh('test -e new && echo yes || echo no'), plant: (d) => writeFileSync(`${d}/new`, '') }, 'a file that went': { cmd: sh('test -e in && echo yes || echo no'), plant: (d) => rmSync(`${d}/in`) },
  'a new name in a folder': { cmd: sh('ls'), plant: (d) => writeFileSync(`${d}/new`, '') }, 'a link to elsewhere': { cmd: sh('cat link'), plant: (d) => { rmSync(`${d}/link`); symlinkSync('tool', `${d}/link`); } },
  'a mode': { cmd: sh('test -x in && echo yes || echo no'), plant: (d) => chmodSync(`${d}/in`, 0o755) }, 'what is sent to it': { cmd: sh('cat'), input: 'a', input2: 'b' },
  'a file it reads and then writes': { cmd: sh('read x < in; echo "$x+" > in; echo $x') }, 'where it writes there is something now': { cmd: sh('test -e out && echo yes; echo 1 > out') },
  'the clock, date': { cmd: ['/bin/date', '+%N'], never: true }, 'the clock, node': { cmd: node('console.log(Date.now())'), never: true }, 'time gone by, node': { cmd: node('console.log(performance.now())'), never: true }, 'hrtime': { cmd: node('console.log(process.hrtime.bigint())'), never: true },
  'the times of a file': { cmd: sh('stat -c %Y in'), plant: (d) => writeFileSync(`${d}/in`, 'one') }, 'the times of a file, node': { cmd: node('console.log(require("fs").statSync("in").mtimeMs)'), plant: (d) => writeFileSync(`${d}/in`, 'one') },
  'random, shell': { cmd: sh('head -c 8 /dev/urandom | od -x'), never: true }, 'random, node': { cmd: node('console.log(Math.random())'), never: true }, 'its number, node': { cmd: node('console.log(process.pid)'), never: true },
  'its number, sh': { cmd: sh('echo $$'), never: true }, 'its number, bash': { cmd: ['/bin/bash', '-c', 'echo $BASHPID'], never: true }, 'its number, through /proc': { cmd: sh('readlink /proc/self'), never: true }, 'its number, python': { cmd: ['/usr/bin/python3', '-c', 'import os; print(os.getpid())'], never: true },
  'its number, a script file': { cmd: ['./pid.sh'], pre: (d) => writeFileSync(`${d}/pid.sh`, '#!/bin/sh\necho $$\n', { mode: 0o755 }), never: true }, 'its number, a file it takes in': { cmd: sh('. ./inc'), pre: (d) => writeFileSync(`${d}/inc`, 'echo $$'), never: true },
  'its number, a shell in a shell': { cmd: sh('/bin/sh ./inc'), pre: (d) => writeFileSync(`${d}/inc`, 'echo $PPID'), never: true }, 'its number, awk': { cmd: ['/usr/bin/awk', 'BEGIN { getline x < "/proc/self/stat"; print x }'], never: true }, 'a script sent to it': { cmd: ['/bin/sh'], input: 'echo $$', never: true },
  'a server on a port of its choice': { cmd: node('const s=require("net").createServer().listen(45671,"127.0.0.1",()=>{console.log("up");s.close()})'), never: true }, 'a newer file': { cmd: sh('test in -nt tool && echo yes || echo no'), plant: (d) => { writeFileSync(`${d}/tool`, readFileSync(`${d}/tool`)); } },
  'the times of an open file, node': { cmd: node('require("fs").promises.open("in").then(async h=>{console.log((await h.stat()).mtimeMs);await h.close()})'), never: true }, 'crypto, node': { cmd: node('console.log(require("crypto").getRandomValues(new Uint8Array(4)).join())'), never: true },
  'a file changed while it runs': { cmd: sh('cat in; : > seen; sleep 0.8; echo end'), during: (d) => writeFileSync(`${d}/in`, 'two'), never: true }, 'a file that comes while it runs': { cmd: sh('test -e new || echo no; : > seen; sleep 0.8'), during: (d) => writeFileSync(`${d}/new`, ''), never: true },
  'control: a script file': { cmd: ['./tool'], same: true }, 'control: a shell in a shell': { cmd: sh('/bin/sh ./tool; cat in | tr a-z A-Z'), same: true },
  'time gone by, python': { cmd: ['/usr/bin/python3', '-c', 'import time; print(time.monotonic())'], never: true }, 'free disk': { cmd: sh('df .'), never: true }, 'free memory': { cmd: sh('cat /proc/meminfo') }, 'uptime': { cmd: sh('sleep 0.02; cat /proc/uptime') },
  'a server': { cmd: node('const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})'), never: true }, 'killed by a signal': { cmd: sh('kill -9 $$'), never: true }, 'something left running': { cmd: sh('sleep 3 >/dev/null 2>&1 & echo started'), never: true },
  'a folder moved': { cmd: sh('mv dir dir2'), plant: (d) => renameSync(`${d}/dir2`, `${d}/dir`), never: true }, 'writes outside its folder': { cmd: sh('echo 1 > /tmp/recall-outside; rm /tmp/recall-outside'), never: true },
};
let bad = 0;
const all = Object.entries(C); let next = 0;
// Four cases at a time, each in a folder, a store and a process of its own; the two runs of one case stay one after the other.
async function lane() { while (next < all.length) { const at = next++, [name, c] = all[at];
  const t = join(top, String(at)), d = join(t, 'w'), rep = join(t, 'report'); mkdirSync(d, { recursive: true });
  writeFileSync(`${d}/in`, 'one'); writeFileSync(`${d}/gone`, 'x'); writeFileSync(`${d}/tool`, '#!/bin/sh\necho one\n', { mode: 0o755 }); symlinkSync('in', `${d}/link`); mkdirSync(`${d}/dir`); writeFileSync(`${d}/dir/f`, 'f'); c.pre?.(d);
  const run = (env, input) => new Promise((done) => { let stderr = ''; const p = spawn(process.execPath, ['--import', HOOK, '-e', `const r=require('child_process').spawnSync(${JSON.stringify(c.cmd[0])},${JSON.stringify(c.cmd.slice(1))},{cwd:${JSON.stringify(d)},env:${JSON.stringify({ PATH: '/usr/bin:/bin', ...env })}${input ? `,input:${JSON.stringify(input)}` : ''}});process.stdout.write(String(r.status)+r.stdout+r.stderr)`],
    { stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000, env: { ...process.env, TMPDIR: t, SISO_RECALL: 'shadow', SISO_RECALL_RECORDER: rec, SISO_RECALL_HOLDS: holds, SISO_RECALL_PLAY: play, SISO_RECALL_STORE: join(t, 'store'), SISO_RECALL_REPORT: rep } }); p.stderr.on('data', (d) => { stderr += d; }); p.on('close', () => done({ stderr })); });
  const first = run(c.env, c.input); if (c.during) { for (let k = 0; k < 1000 && !existsSync(`${d}/seen`); k++) await new Promise((ok) => setTimeout(ok, 10)); c.during(d); } const a = await first; c.plant?.(d); const b = await run(c.env2 ?? c.env, c.input2 ?? c.input), lines = existsSync(rep) ? readFileSync(rep, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [], [one = {}, two = {}] = lines;
  const ok = lines.length === 2 && (c.same ? two.would === true && !two.WRONG : c.never ? !one.kept && !two.would : !two.would); if (!ok) bad++;
  rows[at] = `${ok ? 'ok ' : 'BAD'} ${name}: ${one.kept ? 'kept' : `not kept (${(one.not ?? ['?'])[0]})`}, then ${two.WRONG ? `WRONG ${two.WRONG}` : two.would ? 'same' : 'run'}${lines.length === 2 ? '' : ` | ${(a.stderr + b.stderr).slice(0, 400)}`}`;
} }
await Promise.all([lane(), lane(), lane(), lane()]);
console.log(rows.join('\n')); console.log(`${rows.length} cases, ${bad} bad`); rmSync(top, { recursive: true, force: true }); process.exitCode = bad ? 1 : 0;
