// The answer that siso-fabric keeps, against onepass from zero, after each of many edits: a disposable tree is needed, it is written to.
//   node torture.mjs <onepass> <fabricd> <reader> <library> <tree> <edits> <seed> <report.json>
// The bars were set before the first run: a warm question 20 ms, settling a body edit 50 ms (both the middle one), under 400 MB, no edit
// missed 300 ms later, and no answer that differs from the one from zero, two lost queues included. The last bar, a dead keeper, came with the second run. Exit 1 when one is not met.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const [onepass, fabricd, readerBin, library, tree, editsArg, seedArg, report] = process.argv.slice(2);
const edits = Number(editsArg), shared = join(dirname(report), `fabric-${seedArg}.shm`), RULES = 'packages/engine/gitleaks.toml';
let state = Number(seedArg) * 2654435761 >>> 0;
const rnd = () => { state = (state + 0x6d2b79f5) >>> 0; let t = Math.imul(state ^ state >>> 15, state | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const pick = (l) => l[Math.floor(rnd() * l.length)];
const middle = (l) => { const s = [...l].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const worst = (l, q = 1) => { const s = [...l].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(s.length * q) - 1)] : NaN; };
const git = (...a) => execFileSync('git', ['-C', tree, ...a], { encoding: 'utf8' });

const daemon = spawn(fabricd, ['fabric', tree, shared, RULES], { stdio: ['ignore', 'ignore', 'pipe'] });
let log = '';
daemon.stderr.on('data', (d) => { log += d; });
daemon.on('exit', (code, signal) => { log += `fabricd ended: ${code} ${signal}\n`; });
for (let i = 0; i < 100 && !log.includes('listening'); i++) await wait(50);
const reader = spawn(readerBin, [library, tree, shared], { stdio: ['pipe', 'pipe', 'inherit'] });
let held = Buffer.alloc(0), wake = () => {};
reader.stdout.on('data', (d) => { held = Buffer.concat([held, d]); wake(); });
reader.on('exit', (c, s) => { log += `reader ended: ${c} ${s}\n`; wake(); });
const NAMES = ['code', 'us', 'looks', 'epoch', 'settle', 'heard', 'read', 'settles', 'kicked', 'lost', 'events', 'broken', 'joined', 'filesAt', 'answerAt', 'x'];
/** One question through the loaded library. `n` is the length of the answer, or below 0: nothing holds. */
async function ask(verb, ms) {
  reader.stdin.write(`${verb} ${ms}\n`);
  for (;;) {
    const at = held.indexOf(10);
    if (at >= 0) {
      const [n, took, trap, ...notes] = held.subarray(0, at).toString().split(' ').map(Number), more = verb !== 'epoch' && n > 0 ? n : 0;
      if (held.length >= at + 1 + more) {
        const out = held.subarray(at + 1, at + 1 + more).toString('latin1');
        held = held.subarray(at + 1 + more);
        return { n, ms: took, trap, out, ...Object.fromEntries(NAMES.map((k, i) => [k, notes[i]])) };
      }
    }
    if (reader.exitCode !== null || reader.signalCode !== null) throw new Error(`the reader is gone\n${log}`);
    await new Promise((r) => { wake = r; });
  }
}
/** The same checks by a new process that knows nothing. */
function cold() {
  const t = performance.now(), r = spawnSync(onepass, ['check', `--secrets=${RULES}`], { cwd: tree, encoding: 'latin1', maxBuffer: 1 << 28 });
  if (r.status !== 0 && r.status !== 1) throw new Error(`onepass: ${r.status} ${r.stderr}`);
  return { code: r.status, out: r.stdout, ms: performance.now() - t };
}
const wrong = [], pending = [], colds = [], reds = { cold: 0 };
let falseGreens = 0, compared = 0, trustWrong = 0, trustGreen = 0;
function compare(what, got, c) {
  compared++;
  if (got.code === c.code && got.out === c.out) return;
  if (got.code === 0 && c.code !== 0) falseGreens++;
  wrong.push({ what, got: [got.code, got.out.slice(0, 300)], cold: [c.code, c.out.slice(0, 300)] });
}

const first = await ask('ask', 60000), c0 = cold();
if (first.n < 0) throw new Error(`no first answer: ${first.n}\n${log}`);
compare('the first', first, c0);
const quiet = [], page = [];
for (let i = 0; i < 200; i++) { const r = await ask('ask', 0); if (r.n < 0) pending.push(`quiet ${i}`); else quiet.push(r.ms); page.push((await ask('epoch', 0)).ms); }

const files = git('ls-files', 'packages/*.ts', 'bin/*.ts', 'test/*.ts').trim().split('\n').filter((f) => !f.includes('fixtures'));
const path = (f) => join(tree, f), text = (f) => readFileSync(path(f), 'utf8');
const over = (f, s) => { writeFileSync(path(`${f}.tmp`), s); renameSync(path(`${f}.tmp`), path(f)); };
/** Put together here, so that no file in the repo holds one. */
const key = () => `${['AK', 'IA'].join('')}${Array.from({ length: 16 }, () => pick([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'])).join('')}`;
let undo = [], moved;
const OPS = [
  ['body, moved over', (i) => { const f = pick(files); over(f, `${text(f)}// save ${i}\n`); }],
  ['body, in place', (i) => { const f = pick(files); writeFileSync(path(f), `${text(f)}// save ${i}\n`); }],
  ['body, moved over', (i) => { const f = pick(files); over(f, text(f).replace(/\n/, `\n// one more ${i}\n`)); }],
  ['a secret', (i) => { const f = pick(files), was = text(f); undo.push(() => over(f, was)); over(f, `${was}export const id${i} = '${key()}';\n`); }],
  ['body, same size and its old time', () => {
    const f = pick(files), s = statSync(path(f)), t = text(f), c = t.lastIndexOf('// ');
    if (c >= 0 && t.length > c + 4) writeFileSync(path(f), `${t.slice(0, c + 3)}${t[c + 3] === 'x' ? 'y' : 'x'}${t.slice(c + 4)}`);
    utimesSync(path(f), s.atime, s.mtime);
  }],
  ['a folder with a fault', (i) => {
    const d = `packages/fab${i}`;
    mkdirSync(path(d)); undo.push(() => rmSync(path(d), { recursive: true }));
    over(`${d}/a.ts`, `export function a(f: () => void): void {\n  try { f(); } catch {}\n}\nexport const t = '${key()}';\n`);
  }],
  ['body, moved over', (i) => { const f = pick(files); over(f, `${text(f)}// save ${i}\n`); }],
  ['a file goes elsewhere', () => { const f = pick(files); moved = [f, f.replace(/\.ts$/, '.moved.ts')]; renameSync(path(f), path(moved[1])); }],
  ['and comes back, faults mended', () => { if (moved) renameSync(path(moved[1]), path(moved[0])); moved = undefined; for (const u of undo) u(); undo = []; }],
  ['what git ignores', (i) => { const was = text('.gitignore'); undo.push(() => writeFileSync(path('.gitignore'), was)); writeFileSync(path('.gitignore'), `${was}packages/fab${i}/\n`); }],
];
const warm = [], settle = [], settleAll = [], heard = [], early = [];
/** One edit. Nobody asks before 300 ms are over, so that only what the keeper heard can have made the answer ready; `once`: asked at once. */
async function cycle(i, once) {
  const [kind, op] = OPS[i % OPS.length], isBody = kind.startsWith('body');
  op(i);
  const trust = await ask('trust', 0);
  const now = once ? await ask('ask', 5000) : undefined;
  if (!once) await wait(300);
  const got = await ask('ask', 0), c = cold();
  colds.push(c.ms);
  if (c.code !== 0) reds.cold++;
  if (trust.code !== c.code || trust.out !== c.out) { trustWrong++; if (trust.code === 0 && c.code !== 0) trustGreen++; }
  if (now) { if (now.n < 0) pending.push(`${i} ${kind}: asked at once`); else { early.push(now.ms); compare(`${i} ${kind}: asked at once`, now, c); } }
  if (got.n < 0) { pending.push(`${i} ${kind}: ${got.n} after ${once ? 'an answer' : '300 ms'}`); return; }
  compare(`${i} ${kind}`, got, c);
  if (once) return;
  warm.push(got.ms);
  settleAll.push(got.settle / 1000);
  if (isBody) { settle.push(got.settle / 1000); heard.push(got.heard / 1000); }
}
const before = await ask('ask', 5000);
for (let i = 0; i < edits; i++) await cycle(i, false);
const after = await ask('ask', 5000), missed = pending.length;
for (let i = edits; i < edits + 40; i++) await cycle(i, true);

/** The keeper is held still while more happens than its queue takes, so the queue is lost for certain. */
const bursts = [], home = git('rev-parse', 'HEAD').trim();
async function burst(what, act) {
  const was = await ask('ask', 20000);
  daemon.kill('SIGSTOP');
  await wait(50);
  act();
  const held = await ask('ask', 200), trust = await ask('trust', 0);
  daemon.kill('SIGCONT');
  const got = await ask('ask', 30000), c = cold(), again = await ask('ask', 5000);
  if (held.n >= 0) compare(`${what}: asked while the keeper was still`, held, c);
  if (got.n < 0) pending.push(`${what}: ${got.n}`); else compare(what, got, c);
  if (again.n < 0) pending.push(`${what}, again: ${again.n}`); else compare(`${what}, again`, again, c);
  bursts.push({ what, lost: again.lost - was.lost, heldWas: held.n, trustWasWrong: trust.code !== c.code || trust.out !== c.out, trustGreenCodeRed: trust.code === 0 && c.code !== 0, code: c.code, backAfterMs: got.ms });
}
for (const u of undo) u();
undo = [];
git('checkout', '-q', '-f', home);
// The folders are there and heard before: what is written into one that nobody listens to yet makes no event, and no queue is lost by it.
for (let k = 0; k < 30; k++) mkdirSync(path(`packages/burst/d${k}`), { recursive: true });
await wait(500);
await burst('3000 files and an older commit', () => {
  for (let k = 0; k < 3000; k++) { writeFileSync(path(`packages/burst/d${Math.floor(k / 100)}/f${k}.ts`), `export const v${k} = ${k};\n`); }
  writeFileSync(path('packages/burst/d7/f700.ts'), `export const v700 = '${key()}';\n`);
  git('checkout', '-q', '-f', 'HEAD~40');
});
await burst('all of them gone and the commit back', () => {
  rmSync(path('packages/burst'), { recursive: true });
  git('checkout', '-q', '-f', home);
  const f = pick(files);
  over(f, `${text(f)}export const late = '${key()}';\n`);
});

const last = await ask('ask', 5000);
const status = readFileSync(`/proc/${daemon.pid}/status`, 'utf8'), kb = (k) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(status)?.[1]) / 1024;
const cpu = readFileSync(`/proc/${daemon.pid}/stat`, 'utf8').split(') ')[1].split(' ');
const asker = readFileSync(`/proc/${reader.pid}/status`, 'utf8');
// Nobody keeps it any more: what still holds may be said, and after an edit nothing is.
daemon.kill('SIGKILL');
await wait(50);
const deadSame = await ask('ask', 100), deadCold = cold();
over(files[0], `${text(files[0])}export const dead = '${key()}';\n`);
const deadEdit = await ask('ask', 300), dead = { sameTree: deadSame.n < 0 ? 'nothing' : deadSame.out === deadCold.out && deadSame.code === deadCold.code ? 'the right answer' : 'WRONG', afterAnEdit: deadEdit.n };
reader.stdin.end();
// The server that Bedrock has today, asked the way Bedrock asks: a process for each question.
const env = { ...process.env, SISO_LIVE_DIR: join(dirname(report), `live-${seedArg}`) }, today = [];
mkdirSync(env.SISO_LIVE_DIR, { mode: 0o700 });
const server = spawn(onepass, ['live', 'serve'], { env, stdio: 'ignore' });
await wait(500);
const live = () => { const t = performance.now(), r = spawnSync(onepass, ['live', 'check', `--secrets=${RULES}`], { cwd: tree, env }); return r.status === 0 || r.status === 1 ? performance.now() - t : NaN; };
for (let i = 0; i < 3; i++) live();
for (let i = 0; i < 30; i++) today.push(live());
server.kill('SIGKILL');
const r2 = (x) => Math.round(x * 100) / 100, sum = {
  seed: Number(seedArg), edits, filesInTree: git('ls-files').split('\n').length - 1, compared, falseGreens, different: wrong.length, missed, pending, redByZero: reds.cold,
  warmMs: { quietMiddle: r2(middle(quiet)), quietP99: r2(worst(quiet, 0.99)), afterEditMiddle: r2(middle(warm)), afterEditP99: r2(worst(warm, 0.99)) }, pageOnlyMs: { middle: middle(page), p99: worst(page, 0.99) },
  settleMs: { bodyMiddle: r2(middle(settle)), bodyP99: r2(worst(settle, 0.99)), allMiddle: r2(middle(settleAll)), allWorst: r2(worst(settleAll)) }, heardToPublishedBodyMs: { middle: r2(middle(heard)), worst: r2(worst(heard)) },
  askedAtOnceMs: { middle: r2(middle(early)), worst: r2(worst(early)) }, zeroMs: { middle: r2(middle(colds)), worst: r2(worst(colds)) },
  rssMB: { now: r2(kb('VmRSS')), most: r2(kb('VmHWM')), asker: r2(Number(/VmHWM:\s+(\d+)/.exec(asker)?.[1]) / 1024) }, keeperCpuS: (Number(cpu[11]) + Number(cpu[12])) / 100,
  settlesByEventOnly: after.settles - before.settles - (after.kicked - before.kicked), todaysServerMs: { middle: r2(middle(today)), worst: r2(worst(today)) }, withoutAKeeper: dead, kicked: last.kicked, lostQueues: last.lost, events: last.events, broken: last.broken,
  withoutTheLook: { wrong: trustWrong, falseGreens: trustGreen }, bursts, wrong: wrong.slice(0, 5), log: log.slice(0, 2000),
};
const bars = { 'warm question <= 20 ms': sum.warmMs.afterEditMiddle <= 20, 'body edit settles <= 50 ms': sum.settleMs.bodyMiddle <= 50, 'under 400 MB': sum.rssMB.most < 400, 'no edit missed': missed === 0,
  'no false green': falseGreens === 0, 'byte for byte': wrong.length === 0, 'both queues were lost': bursts.length === 2 && bursts.every((b) => b.lost > 0 && b.heldWas === -1), 'without the look it is wrong': trustGreen > 0, 'a dead keeper is no answer': deadEdit.n === -1 && dead.sameTree !== 'WRONG' };
writeFileSync(report, `${JSON.stringify({ bars, ...sum }, null, 1)}\n`);
process.stdout.write(`${JSON.stringify({ bars, ...sum }, null, 1)}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`json\n${JSON.stringify({ bars, ...sum }, null, 1)}\n\`\`\`\n`);
process.exitCode = Object.values(bars).every(Boolean) ? 0 : 1;
