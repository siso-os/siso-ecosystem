// The hook everyStop loads in front of a real program, run here by itself: which acts it counts, by what name, in which ways they can
// be broken, and what the program sees of each.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { makeTmp } from '../../test-support/support.ts';

const HOOK = join(import.meta.dirname, 'every-stop-child.ts');
const HEAD = `import cp from 'node:child_process'; import fs from 'node:fs'; import { promisify } from 'node:util';
  const say = (...x) => { process.stdout.write(x.join(' ') + '\\n'); };
  const seen = async (what, f) => { try { say(what, 'ok', (await f()) ?? ''); } catch (e) { say(what, e.code, e.message.split('\\n')[0]); } };\n`;
const log = (dir: string): string[] => readFileSync(join(dir, 'log'), 'utf8').split('\n').filter(Boolean);
/** `2:lost`, or for a refusal the act it waits for as well: `2:fail:run`. */
const told = (dir: string, plan: string, from = 0): string => {
  const [at, how, verb] = plan.split(':');
  return JSON.stringify({ log: join(dir, 'log'), from, plan: how === undefined ? [] : [{ at: Number(at), how, verb }] });
};
/** One program under the hook, broken as `plan` says, with `from` acts before it. */
function run(t: TestContext, code: string, plan = '', from = 0) {
  const dir = makeTmp(t, 'every-stop-child');
  writeFileSync(join(dir, 'p.mjs'), HEAD + code);
  const r = spawnSync(process.execPath, ['--import', HOOK, 'p.mjs'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, EVERY_STOP: told(dir, plan, from) },
  });
  return { dir, out: r.stdout.trim().split('\n'), log: log(dir), signal: r.signal, err: r.stderr };
}
const ALL = 'stop,lost,fail';

test('files: each write is one act with its name; a folder that is there already is none, and what Node does inside one act is not counted', (t) => {
  const r = run(t, `fs.mkdirSync('a/b', { recursive: true }); fs.mkdirSync('a/b', { recursive: true }); fs.mkdirSync('a/c');
    fs.writeFileSync('a/one', 'xy'); fs.appendFileSync('./a/one', 'zz'); fs.copyFileSync('a/one', 'a/two'); fs.renameSync('a/two', 'a/0123456789ab');
    await fs.promises.writeFile('a/three', 'x'); fs.cpSync('a', 'z', { recursive: true }); fs.rmSync('a', { recursive: true });
    say(typeof process.env.EVERY_STOP);`);
  assert.deepEqual(r.log, ['stop,fail\tfs.mkdir a/b', 'stop,fail\tfs.mkdir a/c', 'stop,fail,half\tfs.writeFile a/one', 'stop,fail,half\tfs.appendFile a/one',
    'stop,fail,half\tfs.copyFile a/two', 'stop,fail\tfs.rename a/#', 'stop,fail\tfs.writeFile a/three', 'stop,fail\tfs.cp z', 'stop,fail\tfs.rm a']);
  assert.deepEqual([r.out, r.signal], [['undefined'], null], 'a program it starts is not broken by the same plan');
});

test('files: stopped after, stopped half way, refused; and the acts before this process count', (t) => {
  const code = `await seen('write', () => { fs.writeFileSync('f', 'abcd'); });
    await seen('soon', () => fs.promises.appendFile('f', 'efgh'));
    await seen('copy', () => { fs.copyFileSync('f', 'g'); });`;
  const at = (plan: string, from = 0) => {
    const r = run(t, code, plan, from);
    return { ...r, f: existsSync(join(r.dir, 'f')) ? readFileSync(join(r.dir, 'f'), 'utf8') : null };
  };
  const after = at('1:stop');
  assert.deepEqual([after.f, after.log.at(-1), after.log.length, after.signal, after.out], ['abcd', 'gone', 2, 'SIGKILL', ['']]);
  assert.deepEqual([at('1:half').f, at('2:half').f, at('9:half', 7).f], ['ab', 'abcdef', 'abcdef']);
  assert.deepEqual(at('1:half').log, ['stop,fail,half\tfs.writeFile f', 'gone']);
  const no = at('1:fail:fs.writeFile');
  assert.deepEqual([no.out[0], no.f, no.log.length], ['write EIO every stop: fs.writeFile f did not happen', 'efgh', 3]);
  assert.deepEqual(at('2:fail:fs.appendFile').out[1], 'soon EIO every stop: fs.appendFile f did not happen');
  const waits = run(t, `await seen('rmdir', () => { fs.rmdirSync('.'); }); ${code}`, '1:fail:fs.writeFile');
  assert.match(waits.out[0] ?? '', /^rmdir (?!EIO)E/, 'what fails by itself is not the act that was meant');
  assert.deepEqual([waits.out[1], waits.log.length], ['write EIO every stop: fs.writeFile f did not happen', 3]);
  const copy = at('3:half');
  const statArgs = process.platform === 'darwin' ? ['-f', '%Lp %z', 'g'] : ['-c', '%a %s', 'g'];
  const made = spawnSync('stat', statArgs, { cwd: copy.dir, encoding: 'utf8' }).stdout.trim();
  assert.equal(made, '200 4', 'half of the copy, and nobody may read it');
});

const PROGRAMS = `await seen('spawnSync', () => { const r = cp.spawnSync('echo', ['a']); if (r.error) throw r.error; return r.status; });
  await seen('execFileSync', () => String(cp.execFileSync('echo', ['b'])).trim());
  await seen('execSync', () => String(cp.execSync('echo c', { stdio: ['ignore', 'pipe', 'ignore'] })).trim());
  await seen('promised', async () => (await promisify(cp.execFile)('echo', ['d'])).stdout.trim());
  await seen('called', () => new Promise((yes, no) => { cp.execFile('echo', ['e'], (e, out) => { if (e) no(e); else yes(out.trim()); }); }));
  await seen('exec', async () => (await promisify(cp.exec)('echo f')).stdout.trim());
  await seen('spawn', () => new Promise((yes, no) => { cp.spawn('echo', ['g']).on('error', no).on('exit', yes); }));`;
const NAMES = ['spawnSync', 'execFileSync', 'execSync', 'promised', 'called', 'exec', 'spawn'];

test('programs: each way to run one is one act, `exec` too; its answer can be lost and it can be missing', async (t) => {
  const whole = run(t, PROGRAMS);
  assert.deepEqual(whole.out, ['spawnSync ok 0', 'execFileSync ok b', 'execSync ok c', 'promised ok d', 'called ok e', 'exec ok f', 'spawn ok 0']);
  assert.deepEqual(whole.log, ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => `${ALL}\trun echo ${x}`).concat('stop,fail\trun echo g'));
  for (const [i, name] of NAMES.entries()) {
    const no = run(t, PROGRAMS, `${i + 1}:fail:run`);
    assert.deepEqual(no.log, whole.log, `${name}, refused, is still one act`);
    assert.deepEqual(no.out.filter((line, n) => line !== whole.out[n]).map((line) => line.split(' ')[0]), [name], 'only that one fails');
    if (name === 'spawn') continue;
    const lost = run(t, PROGRAMS, `${i + 1}:lost`);
    assert.equal(lost.out[i], `${name} ETIMEDOUT every stop: run echo ${'abcdef'[i]} happened and its answer never came`);
    assert.deepEqual([lost.out.filter((line, n) => line !== whole.out[n]).length, lost.log], [1, whole.log]);
  }
});

test('programs: stopped after one that runs beside it, nothing follows', (t) => {
  const r = run(t, `${PROGRAMS} fs.writeFileSync('later', 'x');`, '7:stop');
  assert.deepEqual([r.log.length, r.log.at(-1), r.out.length, r.signal, existsSync(join(r.dir, 'later'))], [8, 'gone', 6, 'SIGKILL', false]);
});

test('fetch: asked and answered, asked and the answer lost, never asked', async (t) => {
  let asked = 0;
  const server = createServer((_request, response) => { asked++; response.end('ok'); });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.close(); });
  const address = server.address(), port = address !== null && typeof address === 'object' ? address.port : 0;
  // Beside this process, not before it: the server that answers lives here.
  const ask = async (plan: string): Promise<{ out: string; log: string[] }> => {
    const dir = makeTmp(t, 'every-stop-child');
    writeFileSync(join(dir, 'p.mjs'), `${HEAD} await seen('fetch', async () => (await fetch(new Request('http://127.0.0.1:${port}/tell'))).text());`);
    const child = spawn(process.execPath, ['--import', HOOK, 'p.mjs'], { cwd: dir, env: { ...process.env, EVERY_STOP: told(dir, plan) } });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (s: string) => { out += s; });
    await new Promise((done) => { child.on('close', done); });
    return { out: out.trim(), log: log(dir) };
  };
  const whole = await ask('');
  assert.deepEqual([whole.out, asked, whole.log.length], ['fetch ok ok', 1, 1]);
  assert.match(whole.log[0] ?? '', /^stop,lost,fail\tfetch .*tell$/);
  assert.match((await ask('1:lost')).out, /^fetch ETIMEDOUT .* happened and its answer never came$/);
  assert.equal(asked, 2);
  assert.match((await ask('1:fail:fetch')).out, /^fetch EIO .* did not happen$/);
  assert.equal(asked, 2, 'the server never heard of it');
});
