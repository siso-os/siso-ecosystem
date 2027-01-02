import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { askLint, askLive, askOxlint, liveBinary, makePin, sameAsPinned, sourceHash } from './index.ts';
import type { Ways } from './index.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const box = mkdtempSync(join(tmpdir(), 'live-types-'));
after(() => { rmSync(box, { recursive: true, force: true }); });

/** A copy of the source with a pin for a program made of these lines of shell. */
function pinned(name: string, lines: string, machine = 'here'): { home: string; cache: string; machine: string; get: () => Promise<Uint8Array> } {
  const home = join(box, name), dir = join(home, 'builds');
  for (const f of ['build.sh', 'fork.patch', 'crate']) cpSync(join(HERE, f), join(home, f), { recursive: true });
  mkdirSync(dir);
  const program = Buffer.from(`#!/bin/sh\n${lines}\n`);
  writeFileSync(join(dir, `live-types-${machine}`), program);
  writeFileSync(join(home, 'pin.json'), JSON.stringify(makePin('live-types-test', dir, home)));
  return { home, cache: join(home, 'cache'), machine, get: () => Promise.resolve(program) };
}

test('its answer is passed on with the status of tsc, and a reason is not an answer', async () => {
  assert.deepEqual(await askLive([], box, pinned('clean', 'exit 0'), {}), { status: 0 });
  assert.deepEqual(await askLive([], box, pinned('errors', 'exit 2'), {}), { status: 2 });
  const busy = pinned('busy', 'echo "live-types: this project needed 9 MB" >&2; exit 75');
  assert.deepEqual(await askLive([], box, busy, {}), { why: 'this project needed 9 MB' });
  assert.deepEqual(await askLive([], box, pinned('crash', 'exit 70'), {}), { why: 'it failed (exit 70)' });
  assert.deepEqual(await askLive([], box, pinned('one', 'exit 1'), {}), { why: 'it failed (exit 1)' });
  const inTest = { NODE_TEST_CONTEXT: 'child' }, ways = pinned('test', 'exit 0');
  assert.deepEqual(await askLive([], box, ways, inTest), { why: 'a test asks, and its pass is kept by the files it opens' });
  assert.deepEqual(await askLive([], box, ways), { why: 'a test asks, and its pass is kept by the files it opens' });
  assert.deepEqual(await askLive([], box, ways, { ...inTest, SISO_LIVE: '1' }), { status: 0 });
});

test('lint: green only with the line that says what was read; the wrong files by name; else a reason', async () => {
  const state = '0123456789abcdef'.repeat(2), lint = (name: string, lines: string): Promise<unknown> => askLint(['src'], box, pinned(name, lines), {});
  const asked = '[ "$*" = "lint src" ] || exit 70';
  assert.deepEqual(await lint('green', `${asked}; echo "3 files, state ${state}"`), { files: [], line: `3 files, state ${state}` });
  assert.deepEqual(await lint('red', `${asked}; echo src/b.ts; echo src/c.ts; exit 2`), { files: ['src/b.ts', 'src/c.ts'], line: '' });
  const unsaid = { why: 'it did not say what it read' };
  assert.deepEqual(await lint('mute', 'exit 0'), unsaid);
  assert.deepEqual(await lint('short', 'echo "3 files, state 0f"'), unsaid);
  assert.deepEqual(await lint('more', `echo "3 files, state ${state}"; echo src/b.ts`), unsaid);
  assert.deepEqual(await lint('no-name', 'exit 2'), { why: 'it named no file' });
  assert.deepEqual(await lint('left', 'echo "live-types: no room" >&2; exit 75'), { why: 'no room' });
  assert.deepEqual(await askLint([], box, pinned('lint-test', 'exit 0'), { NODE_TEST_CONTEXT: 'child' }),
    { why: 'a test asks, and its pass is kept by the files it opens' });
});

test('oxlint: each finding as `--format unix` prints it, and a reason when one line of the answer is anything else', async () => {
  const state = '0123456789abcdef'.repeat(2), head = `3 files, state ${state}`;
  const lint = (name: string, ...lines: unknown[]): Promise<unknown> => {
    const text = [head, ...lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)))].join('\n');
    return askOxlint(['src'], box, pinned(name, `[ "$*" = "oxlint src" ] || exit 70\ncat <<'END'\n${text}\nEND`), {});
  };
  const at = { labels: [{ span: { offset: 9, length: 1, line: 2, column: 7 } }, { span: { line: 9, column: 9 } }], filename: 'src/b.ts' };
  assert.deepEqual(await lint('ox-green'), { findings: [], line: head });
  assert.deepEqual(await lint('ox-red', { ...at, message: 'a\nb', code: 'eslint(x)', severity: 'error' }, { ...at, message: 'c', severity: 'warning' }), {
    findings: [{ file: 'src/b.ts', text: 'src/b.ts:2:7: a\nb [Error/eslint(x)]' }, { file: 'src/b.ts', text: 'src/b.ts:2:7: c [Warning]' }], line: head });
  const now = '3 files, read just now: the first question';
  assert.deepEqual(await askOxlint([], box, pinned('ox-now', `echo "${now}"`), {}), { findings: [], line: now });
  const odd = { why: 'it said something that is no finding' }, good = { ...at, message: 'c', severity: 'error' };
  const bads = [{ ...good, filename: 1 }, { ...good, message: null }, { ...good, severity: 'advice' }, { ...good, labels: [] }, '{ "message": "c'];
  for (const [i, bad] of bads.entries())
    assert.deepEqual(await lint(`ox-odd-${String(i)}`, good, bad), odd, String(i));
  const unsaid = { why: 'it did not say what it read' };
  assert.deepEqual(await askOxlint([], box, pinned('ox-mute', 'exit 0'), {}), unsaid);
  assert.deepEqual(await askOxlint([], box, pinned('ox-two', `echo "${head}"; exit 2`), {}), unsaid);
  assert.deepEqual(await askOxlint([], box, pinned('ox-left', 'echo "live-types: no room" >&2; exit 75'), {}), { why: 'no room' });
});

test('it is fetched once, and again when somebody changed it', async () => {
  const ways = pinned('cache', 'exit 0');
  let fetched = 0;
  const get = (): Promise<Uint8Array> => { fetched += 1; return ways.get(); };
  const got = await liveBinary({ ...ways, get });
  assert.ok('bin' in got);
  await liveBinary({ ...ways, get });
  assert.equal(fetched, 1);
  chmodSync(got.bin, 0o755);
  writeFileSync(got.bin, '#!/bin/sh\necho planted\n');
  await liveBinary({ ...ways, get });
  assert.equal(fetched, 2);
  assert.equal(createHash('sha256').update(readFileSync(got.bin)).digest('hex'), createHash('sha256').update(await ways.get()).digest('hex'));
});

test('its bytes are read once, and again when the file or its stamp is another', async () => {
  const ways = pinned('stamp', 'exit 0'), right = await ways.get();
  let fetched = 0;
  const ask = async (): Promise<string> => {
    const got = await liveBinary({ ...ways, get: () => { fetched += 1; return ways.get(); } });
    assert.ok('bin' in got);
    return got.bin;
  };
  const bin = await ask(), stamp = `${bin}.stamp`, wrong = Buffer.from(right).fill('#', 10);
  await ask();
  const [sum = '', size, ino, ...times] = readFileSync(stamp, 'utf8').trimEnd().split(' '), s = statSync(bin, { bigint: true });
  assert.deepEqual([size, ino, ...times.map((t) => BigInt(t.replace('.', '')))], [String(s.size), String(s.ino), s.mtimeNs, s.ctimeNs]);
  assert.equal(sum, createHash('sha256').update(right).digest('hex'));
  // In place, with the same size and the old time: only the time of the change tells.
  writeFileSync(bin, wrong);
  utimesSync(bin, s.atime, s.mtime);
  // Wrong bytes get no stamp: without a network they are refused, and refused again.
  const offline = { ...ways, get: () => Promise.reject(new Error('offline')) }, refused = { why: 'its program could not be fetched (offline)' };
  assert.deepEqual([await liveBinary(offline), await liveBinary(offline)], [refused, refused]);
  await ask();
  assert.deepEqual([fetched, readFileSync(bin)], [2, right]);
  // Another file under its name.
  await ask();
  writeFileSync(`${bin}.new`, wrong);
  renameSync(`${bin}.new`, bin);
  await ask();
  assert.deepEqual([fetched, readFileSync(bin)], [3, right]);
  // A stamp that fits the file, for other bytes than the pinned ones, is no stamp; one for the pinned ones is believed.
  await ask();
  writeFileSync(bin, wrong);
  const now = statSync(bin, { bigint: true });
  const at = (ns: bigint): string => `${String(ns / 1_000_000_000n)}.${String(ns % 1_000_000_000n).padStart(9, '0')}`;
  const fits = `${String(now.size)} ${String(now.ino)} ${at(now.mtimeNs)} ${at(now.ctimeNs)}\n`;
  writeFileSync(stamp, `${sum} ${fits}`);
  await ask();
  assert.equal(fetched, 3, 'the bytes were not read');
  writeFileSync(stamp, `${'0'.repeat(64)} ${fits}`);
  await ask();
  assert.deepEqual([fetched, readFileSync(bin)], [4, right]);
  // Where no stamp can be written, the bytes are read every time.
  rmSync(stamp, { force: true });
  mkdirSync(stamp);
  await ask();
  assert.equal(fetched, 4);
});

interface Asked { readonly status: number | null; readonly out: string; readonly err: string; readonly node: string }
/** bin/live-types-fast.sh in a kit of its own. In place of the two commands that need Node stand scripts, and `node` notes what it ran. */
async function fast(name: string, lines: string): Promise<{ kit: string; home: string; bin: string; ask: (env?: NodeJS.ProcessEnv) => Asked }> {
  const ways = pinned(name, lines, `${process.platform}-${process.arch}`), kit = join(ways.home, 'kit'), home = join(kit, 'packages/lint/live-types');
  for (const f of ['build.sh', 'fork.patch', 'crate']) cpSync(join(ways.home, f), join(home, f), { recursive: true });
  cpSync(join(HERE, 'bin'), join(home, 'bin'), { recursive: true });
  writeFileSync(join(home, 'pin.json'), JSON.stringify(JSON.parse(readFileSync(join(ways.home, 'pin.json'), 'utf8')), null, 2));
  const tools = join(kit, 'tools'), ran = join(kit, 'ran');
  mkdirSync(tools);
  writeFileSync(join(tools, 'node'), `#!/bin/sh
f=$1; shift; echo "\${f##*/} $*" >>'${ran}'
case $f in */bin/siso-types.ts) [ -f '${kit}/refuse' ] || exit 0; echo 'not used: refused'; exit 1;; */compiler/bin/fast-typecheck.ts) echo slow; exit 9;; esac
exit 64\n`, { mode: 0o755 });
  const got = await liveBinary({ ...ways, cache: join(kit, 'cache/live-types') });
  assert.ok('bin' in got);
  await liveBinary({ ...ways, cache: join(kit, 'cache/live-types') });
  const ask = (more: NodeJS.ProcessEnv = {}): Asked => {
    rmSync(ran, { force: true });
    const env = { ...process.env, PATH: `${tools}${delimiter}${process.env['PATH'] ?? ''}`, XDG_CACHE_HOME: join(kit, 'cache'), SISO_LIVE: '1', ...more };
    const r = spawnSync('sh', [join(home, 'bin/live-types-fast.sh'), '-p', 'a b.json'], { cwd: box, encoding: 'utf8', env });
    return { status: r.status, out: r.stdout, err: r.stderr, node: existsSync(ran) ? readFileSync(ran, 'utf8') : '' };
  };
  return { kit, home, bin: got.bin, ask };
}
const slowly = (why: string, before = ''): Asked =>
  ({ status: 9, out: 'slow\n', err: `live-types is not used: ${why}\n`, node: `${before}fast-typecheck.ts -p a b.json\n` });

test('the shell asks the program itself: no Node for an answer, and errors keep their words and their status', async () => {
  const says = 'echo "$#: $*"; echo noise >&2';
  assert.deepEqual((await fast('sh-clean', says)).ask(), { status: 0, out: '3: check -p a b.json\n', err: '', node: '' });
  assert.deepEqual((await fast('sh-errors', `${says}; exit 2`)).ask(), { status: 2, out: '3: check -p a b.json\n', err: '', node: '' });
});

test('the shell: anything but an answer is one line of reason, and the fast compiler', async () => {
  assert.deepEqual((await fast('sh-busy', 'echo "live-types: no room" >&2; exit 75')).ask(), slowly('no room'));
  for (const code of [1, 70, 75])
    assert.deepEqual((await fast(`sh-${String(code)}`, `exit ${String(code)}`)).ask(), slowly(`it failed (exit ${String(code)})`));
  const { ask, home } = await fast('sh-off', 'exit 0'), off = slowly('a test asks');
  assert.deepEqual(ask({ SISO_LIVE: '0', NODE_TEST_CONTEXT: 'child' }), off);
  assert.deepEqual(ask({ SISO_LIVE: undefined, NODE_TEST_CONTEXT: undefined, SISO_LIVE_OFF: '1' }), off);
  assert.equal(ask({ SISO_LIVE: undefined, NODE_TEST_CONTEXT: undefined }).status, 0);
  writeFileSync(join(home, 'crate/src/new.rs'), '');
  assert.deepEqual(ask(), slowly('its source changed since its last release'));
});

test('the shell: a program without a stamp that fits is run only after index.ts has read it', async () => {
  const { ask, kit, bin, home } = await fast('sh-stamp', 'echo right'), why = 'siso-types.ts why\n', right = { status: 0, out: 'right\n', err: '' };
  assert.deepEqual(ask(), { ...right, node: '' });
  chmodSync(bin, 0o755);
  assert.deepEqual(ask(), { ...right, node: why }, 'it changed, and was found to be right');
  writeFileSync(join(kit, 'refuse'), '');
  assert.deepEqual(ask(), slowly('refused', why));
  rmSync(`${bin}.stamp`);
  assert.deepEqual(ask(), slowly('refused', why), 'no stamp');
  rmSync(dirname(bin), { recursive: true });
  assert.deepEqual(ask(), slowly('refused', why), 'no program');
  writeFileSync(join(home, 'pin.json'), '{}\n');
  assert.deepEqual(ask(), slowly('refused', why), 'no pin');
});

test('a swapped program, a changed source, another machine and no network are reasons', async () => {
  const ways = pinned('refused', 'exit 0');
  const why = async (more: Ways): Promise<string> => { const got = await liveBinary({ ...ways, ...more }); return 'why' in got ? got.why : 'used'; };
  assert.equal(await why({ get: () => Promise.resolve(Buffer.from('swapped')) }), 'the program in the release is not the pinned one');
  assert.equal(await why({ machine: 'toaster' }), 'there is no build for toaster');
  assert.equal(await why({ get: () => Promise.reject(new Error('HTTP 404')) }), 'its program could not be fetched (HTTP 404)');
  for (const f of ['fork.patch', 'crate/src/graph.rs', 'build.sh']) {
    const file = join(ways.home, f), text = readFileSync(file);
    writeFileSync(file, `${text.toString()}\n`);
    assert.equal(await why({}), 'its source changed since its last release', f);
    writeFileSync(file, text);
  }
  assert.equal(await why({}), 'used');
  writeFileSync(join(ways.home, 'pin.json'), '{"release":"x","source":"y","binaries":{"here":"short"}}');
  assert.equal(await why({}), 'pin.json is missing or not a pin');
});

test('without another way it is fetched from its release, into the cache folder of this user', async (t) => {
  const { home, machine, get } = pinned('fetched', 'exit 0'), bytes = Buffer.from(await get()), cache = join(home, 'xdg'), urls: string[] = [];
  const before = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = cache;
  t.after(() => { if (before === undefined) delete process.env['XDG_CACHE_HOME']; else process.env['XDG_CACHE_HOME'] = before; });
  let status = 404;
  t.mock.method(globalThis, 'fetch', (url: string) => { urls.push(url); return Promise.resolve(new Response(bytes, { status })); });
  assert.deepEqual(await liveBinary({ home, machine }), { why: 'its program could not be fetched (HTTP 404)' });
  status = 200;
  const sum = createHash('sha256').update(bytes).digest('hex');
  assert.deepEqual(await liveBinary({ home, machine }), { bin: join(cache, 'live-types', sum, 'live-types') });
  assert.equal(urls[1], 'https://github.com/siso-os/siso-ecosystem/releases/download/live-types-test/live-types-here');
});

test('a build is compared with the pin, and a machine without one has nothing to compare', () => {
  const { home } = pinned('same', 'exit 0'), other = Buffer.from('other');
  assert.equal(sameAsPinned(other, 'here', home).ok, false);
  assert.match(sameAsPinned(other, 'toaster', home).line, /^there is no pinned toaster program yet/);
});

test('the pin is for the source in this tree', () => {
  const pin: unknown = JSON.parse(readFileSync(join(HERE, 'pin.json'), 'utf8'));
  assert.ok(pin && typeof pin === 'object' && 'source' in pin);
  assert.equal(pin.source, sourceHash(), 'build.sh, fork.patch or crate/ changed: make a release from the live-types workflow and pin it');
});
