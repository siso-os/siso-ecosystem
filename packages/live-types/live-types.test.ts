import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { askLint, askLive, askOxlint, liveBinary, makePin, sameAsPinned, sourceHash } from './index.ts';
import type { Ways } from './index.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const box = mkdtempSync(join(tmpdir(), 'live-types-'));
after(() => { rmSync(box, { recursive: true, force: true }); });

/** A copy of the source with a pin for a program made of these lines of shell. */
function pinned(name: string, lines: string): { home: string; cache: string; machine: string; get: () => Promise<Uint8Array> } {
  const home = join(box, name), dir = join(home, 'builds');
  for (const f of ['build.sh', 'fork.patch', 'crate']) cpSync(join(HERE, f), join(home, f), { recursive: true });
  mkdirSync(dir);
  const program = Buffer.from(`#!/bin/sh\n${lines}\n`);
  writeFileSync(join(dir, 'live-types-here'), program);
  writeFileSync(join(home, 'pin.json'), JSON.stringify(makePin('live-types-test', dir, home)));
  return { home, cache: join(home, 'cache'), machine: 'here', get: () => Promise.resolve(program) };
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
