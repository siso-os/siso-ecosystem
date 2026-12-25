// SPDX-License-Identifier: MIT
// Catches: a hook that does not say what a test looked at (its run would be skipped when it should not), says it for a test that did not
// look, or gives the test another answer than node does. Needs no recorder: the words are read off the calls that would tell it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mapBounded } from '../contract/contract.api.ts';

const HOOK = fileURLToPath(new URL('./ready.ts', import.meta.url));
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'proved-skip-ready-'))), file = join(dir, 'a file');
after(() => { rmSync(dir, { recursive: true, force: true }); });
writeFileSync(file, 'twelve bytes');
mkdirSync(join(dir, 'other'));
writeFileSync(join(dir, 'other', 'ready.mjs'), '');
const ear = join(dir, 'ear.cjs');
writeFileSync(ear, `const fs = require('fs'), { existsSync, readlinkSync, writeSync } = fs, words = [];
fs.readlinkSync = (p, o) => p === '/.proved-skip/seed' && process.env.SEED ? process.env.SEED
  : p === '/.proved-skip/cage' && process.env.CAGE ? process.env.CAGE : readlinkSync(p, o);
fs.existsSync = (p) => { if (!String(p).startsWith('/.proved-skip/')) return existsSync(p); words.push(p.slice(14)); return false; };
if (require('worker_threads').isMainThread) process.on('exit', () => writeSync(1, JSON.stringify(words)));`);

/** What the hook says while `code` runs, in the order it says it; `before` runs ahead of the hook. Code that is not true ends the run red. */
function words(code: string, before = '', esm = false, seed = '', cage = ''): Promise<string> {
  const name = join(dir, `${String(++made)}${esm ? '.mjs' : '.cjs'}`), first = `${name}.first.cjs`;
  const own = esm ? '' : "const assert = require('assert'), fs = require('fs'), os = require('os'), vm = require('vm'), crypto = require('crypto');" +
    `const threads = require('worker_threads'), FILE = ${JSON.stringify(file)}, DIR = ${JSON.stringify(dir)};\n`;
  writeFileSync(first, before);
  writeFileSync(name, own + code);
  const args = ['--disable-warning=ExperimentalWarning', '--require', ear, '--require', first, '--require', HOOK, name];
  const env = { PATH: process.env['PATH'], TZ: 'UTC', SEED: seed, CAGE: cage };
  return new Promise((done) => {
    execFile(process.execPath, args, { cwd: dir, env, timeout: 60_000 }, (error, out, err) => {
      done(error === null ? out : `red: ${err.slice(0, 600)}`);
    });
  });
}
let made = 0;
type Case = readonly [code: string, said: readonly string[], before?: string, esm?: boolean];
async function check(cases: readonly Case[]): Promise<void> {
  const got = await mapBounded(cases, 8, ([code, , before, esm]) => words(code, before, esm));
  const wrong = cases.flatMap(([code, said], i) => {
    const want = JSON.stringify(['ready', ...said]);
    return got[i] === want ? [] : [`${code}\n  want ${want}\n  got ${got[i] ?? ''}`];
  });
  assert.deepEqual(wrong, []);
}

const START = 'clock node (timeOrigin)', CHANCE = 'random node (crypto)', RANDOM = 'random node (Math.random)', REALM = 'random node (another realm)';
const WORKER = 'random node (a worker)', MACHINE = 'clock node (of the machine)', DISK = 'free-disk node', SPENT = 'elapsed-time node';
const OPEN = 'clock node (times of an open file)', WATCH = 'clock node (watches files)', NUMBER = 'process number node', AGED = `M${file}`;

test('a test that looks at nothing is said to look at nothing, and node keeps what it shows', () => check([
  ['', []],
  ["process.emitWarning('a word')", []],
  ['assert.equal(fs.statSync(FILE).size, 12); assert.equal(fs.lstatSync(FILE).isFile(), true)', []],
  ["assert.equal(fs.statSync('none', { throwIfNoEntry: false }), undefined)", []],
  ["assert.equal('mtimeNs' in fs.statSync(FILE), false); assert.equal('mtimeNs' in fs.statSync(FILE, { bigint: true }), true)", []],
  ["assert.ok(Object.keys(fs).includes('statSync')); assert.ok(Object.keys(os).includes('uptime'))", []],
  ["assert.equal(Object.keys(Math).includes('random'), false); assert.ok(Object.keys(process).includes('pid'))", []],
  ["fs.promises.stat(FILE).then((s) => assert.equal(s.size, 12)); fs.stat(FILE, (e, s) => assert.equal(s.size, 12))", []],
  ["fs.stat('none', (e, s) => { assert.equal(e.code, 'ENOENT'); assert.equal(s, undefined); })", []],
  ["assert.throws(() => fs.stat(FILE), /function/)", []],
  ["assert.equal(vm.runInContext('Math.max(1, x)', vm.createContext({ x: 2 })), 2)", []],
  ["new threads.Worker('', { eval: true })", []],
  ["new threads.Worker('', { eval: true, env: threads.SHARE_ENV })", []],
  ["new threads.Worker('', { eval: true, env: { NODE_OPTIONS: '--require=./other/ready.mjs' } })", []],
]));

test('chance and the process number', () => check([
  ['const n = Math.random(); assert.ok(n >= 0 && n < 1); Math.random()', [RANDOM]],
  ["const n = vm.runInContext('Math.random()', vm.createContext()); assert.ok(n >= 0 && n < 1)", [RANDOM]],
  ["assert.equal(vm.runInNewContext('x + 1', { x: 2 }), 3)", [REALM]],
  ["assert.equal(new vm.Script('x + 1').runInNewContext({ x: 2 }), 3)", [REALM]],
  ["new threads.Worker('', { eval: true, env: {} })", [WORKER]],
  ["new threads.Worker('', { eval: true, env: { NODE_OPTIONS: '--no-warnings' } })", [WORKER]],
  ['assert.ok(process.pid > 1)', [NUMBER]],
  [`assert.equal(process.ppid, ${String(process.pid)})`, [NUMBER]],
  ['process.pid; process.ppid; Math.random()', [NUMBER, RANDOM]],
  ['assert.equal(crypto.getRandomValues(new Uint8Array(3)).length, 3)', [CHANCE]],
  ['assert.equal(globalThis.crypto.getRandomValues(new Uint8Array(3)).length, 3)', [CHANCE]],
  ['assert.equal(globalThis.crypto.randomUUID().length, 36)', [CHANCE]],
  ["globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, ['encrypt']).then((k) => assert.equal(k.type, 'secret'))", [CHANCE]],
  ...['randomBytes(3).length === 3', 'pseudoRandomBytes(3).length === 3', 'prng(3).length === 3', 'rng(3).length === 3', 'randomInt(3, 4) === 3',
    'randomUUID().length === 36', 'randomFillSync(Buffer.alloc(3)).length === 3', 'randomFill(Buffer.alloc(3), () => {}) === undefined',
    "generateKeySync('hmac', { length: 64 }).type === 'secret'", "generateKey('hmac', { length: 64 }, () => {}) === undefined",
    'generatePrimeSync(16).byteLength === 2', 'generatePrime(16, () => {}) === undefined', "generateKeyPairSync('ed25519').publicKey.type === 'public'",
    "generateKeyPair('ed25519', () => {}) === undefined", "createECDH('secp256k1').curve !== 1", 'createDiffieHellman(Buffer.from([23])).getPrime()[0] === 23',
  ].map((code): Case => [`assert.ok(crypto.${code})`, [CHANCE]]),
  ["import assert from 'node:assert'; import { randomInt } from 'node:crypto'; assert.equal(randomInt(3, 4), 3)", [CHANCE], '', true],
]));

test('clocks: when it began, how long it took, how full the machine is', () => check([
  ['assert.ok(Math.abs(performance.timeOrigin - Date.now()) < 600_000)', [START]],
  ['assert.ok(performance.toJSON().timeOrigin > 0)', [START]],
  ...['uptime() > 0', 'loadavg().length === 3'].map((code): Case => [`assert.ok(os.${code})`, [MACHINE]]),
  ["assert.ok(fs.statfsSync('/').blocks > 0)", [DISK]],
  ["fs.statfs('/', (e, s) => assert.ok(s.blocks > 0))", [DISK]],
  ["fs.promises.statfs('/').then((s) => assert.ok(s.blocks > 0))", [DISK]],
  ...['process.hrtime([0, 0])[0] >= 0', 'process.hrtime.bigint() > 0n', 'process.memoryUsage().rss > 0', 'process.memoryUsage.rss() > 0',
    'process.uptime() > 0', 'process.resourceUsage().maxRSS > 0', 'process.cpuUsage().user > 0', 'process.threadCpuUsage().user >= 0',
    'process.availableMemory() > 0',
    'performance.now() > 0', "performance.mark('a').name === 'a'", "performance.measure('b').name === 'b'", 'performance.eventLoopUtilization().idle >= 0',
    'performance.timerify((x) => x + 1)(2) === 3'].map((code): Case => [`assert.ok(${code})`, [SPENT]]),
]));

test('the times of a file, by whichever way it is asked for', () => check([
  ...['mtime', 'mtimeMs', 'ctime', 'ctimeMs', 'atime', 'atimeMs', 'birthtime', 'birthtimeMs', 'ino', 'dev', 'nlink', 'blocks', 'rdev', 'blksize']
    .map((key): Case => [`assert.ok(fs.statSync(FILE).${key} >= 0)`, [AGED]]),
  ...['mtimeNs', 'ctimeNs', 'atimeNs', 'birthtimeNs'].map((key): Case => [`assert.ok(fs.statSync(FILE, { bigint: true }).${key} >= 0n)`, [AGED]]),
  ['assert.ok(fs.statSync(FILE).mtime instanceof Date)', [AGED]],
  ['const s = fs.statSync(FILE); s.mtimeMs = 5; assert.equal(s.mtimeMs, 5)', [AGED]],
  ['assert.ok(fs.lstatSync(FILE).mtimeMs > 0)', [AGED]],
  ["assert.ok(fs.statSync('a file').mtimeMs > 0)", [AGED]],
  ['assert.ok(fs.statSync(Buffer.from(FILE)).mtimeMs > 0)', [AGED]],
  ["assert.ok(fs.statSync(require('url').pathToFileURL(FILE)).mtimeMs > 0)", [AGED]],
  ['fs.stat(FILE, (e, s) => assert.ok(s.mtimeMs > 0))', [AGED]],
  ['fs.lstat(FILE, {}, (e, s) => assert.ok(s.mtimeMs > 0))', [AGED]],
  ['fs.promises.stat(FILE).then((s) => assert.ok(s.mtimeMs > 0))', [AGED]],
  ['fs.promises.lstat(FILE).then((s) => assert.ok(s.mtimeMs > 0))', [AGED]],
  ['assert.ok(fs.fstatSync(fs.openSync(FILE)).mtimeMs > 0)', [OPEN]],
  ['fs.fstat(fs.openSync(FILE), (e, s) => assert.ok(s.mtimeMs > 0))', [OPEN]],
  ['fs.promises.open(FILE).then(async (f) => { assert.equal((await f.stat()).size, 12); await f.close(); })', []],
  ['fs.promises.open(FILE).then(async (f) => { assert.ok((await f.stat()).mtimeMs > 0); await f.close(); })', [OPEN]],
  ['(async () => { for (const _ of [1, 2]) { const f = await fs.promises.open(FILE); assert.ok((await f.stat()).mtimeMs > 0); await f.close(); } })()', [OPEN]],
  ['fs.watch(DIR).close()', [WATCH]],
  ['fs.watchFile(FILE, () => {}); fs.unwatchFile(FILE)', [WATCH]],
  ["const c = new AbortController(); fs.promises.watch(DIR, { signal: c.signal }).next().catch((e) => assert.equal(e.name, 'AbortError')); c.abort()", [WATCH]],
]));

// In a fixed world node draws from the seed: nothing is said, the same seed gives the same, another seed something else.
const DRAWN = ['Math.random()', "vm.runInContext('Math.random()', vm.createContext())", "crypto.randomBytes(40).toString('hex')",
  "crypto.prng(9).toString('hex')",
  'crypto.randomInt(1e9)', 'crypto.randomInt(5, 1e9)', 'crypto.randomUUID()', 'globalThis.crypto.randomUUID()',
  'String(crypto.randomFillSync(new Uint32Array(4), 1, 2))', 'String(globalThis.crypto.getRandomValues(new Uint16Array(4)))',
  'String(crypto.getRandomValues(new Uint8Array(9)))', "crypto.webcrypto.getRandomValues(Buffer.alloc(9)).toString('hex')",
  "await new Promise((d) => crypto.randomBytes(9, (e, b) => d(b.toString('hex'))))", 'await new Promise((d) => crypto.randomInt(7, 1e9, (e, n) => d(n)))',
  'await new Promise((d) => crypto.randomFill(new Uint8Array(9), 2, (e, b) => d(String(b))))'];
test('in a fixed world what node draws comes from the seed, and is as well formed as its own', async () => {
  const all = `(async () => { const out = [${DRAWN.join(', ')}]; process.on('exit', () => fs.writeSync(1, JSON.stringify(out))); })()`;
  const [a = '', b, c = ''] = await mapBounded(['one', 'one', 'two'], 3, (seed) => words(all, '', false, seed));
  const [said, one] = a.split(/(?<=\])(?=\[)/), two = c.split(/(?<=\])(?=\[)/)[1];
  assert.equal(said, '["ready"]', a);
  assert.equal(b, a);
  const parts = JSON.parse(one ?? '[]') as unknown[], others = JSON.parse(two ?? '[]') as unknown[];
  assert.equal(parts.length, DRAWN.length);
  assert.deepEqual(parts.filter((x, i) => x === others[i]), []);
  assert.equal(new Set(parts).size, parts.length);
  const form = await words(`const id = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
assert.match(crypto.randomUUID(), id); assert.match(globalThis.crypto.randomUUID(), id);
for (let i = 0; i < 1000; i++) { const n = crypto.randomInt(3, 6), r = Math.random(); assert.ok(n >= 3 && n < 6 && r >= 0 && r < 1); }
const b = crypto.randomFillSync(new Uint32Array(4), 1, 2); assert.equal(b[0] + b[3], 0); assert.ok(b[1] + b[2] > 0);
assert.equal(crypto.randomFillSync(new ArrayBuffer(5)).byteLength, 5); assert.equal(crypto.randomBytes(0).length, 0);
assert.throws(() => crypto.randomBytes(-1), /range/); assert.throws(() => crypto.randomInt(3, 1), /range/); performance.timeOrigin;`, '', false, 'one');
  assert.equal(form, '["ready"]');
});
test('in a fixed world an ed25519 pair comes from the seed and signs; so does another realm, however it was made', async () => {
  const code = `const pair = crypto.generateKeyPairSync('ed25519'), sig = crypto.sign(null, Buffer.from('a'), pair.privateKey);
assert.ok(crypto.verify(null, Buffer.from('a'), pair.publicKey, sig)); assert.equal(vm.runInNewContext('x + 1', { x: 1 }, 'name.js'), 2);
fs.writeSync(1, JSON.stringify([sig.toString('hex'), vm.runInNewContext('Math.random()'), new vm.Script('Math.random()').runInNewContext()]));`;
  const [a, b, c] = await mapBounded(['one', 'one', 'two'], 3, (seed) => words(code, '', false, seed));
  assert.match(a ?? '', /^\["[0-9a-f]{128}",0\.\d+,0\.\d+\]\["ready"\]$|^\["ready"\]\["[0-9a-f]{128}",0\.\d+,0\.\d+\]$/);
  assert.equal(b, a);
  assert.notEqual(c, a);
});
test('in a fixed world a key or a prime still counts as drawn: node makes it where no one can put the bytes', async () => {
  const kept = ["generateKeySync('hmac', { length: 64 })", 'generatePrimeSync(16)', "generateKeyPairSync('ec', { namedCurve: 'P-256' })"];
  const got = await mapBounded(kept, 3, (code) => words(`crypto.${code}`, '', false, 'one'));
  assert.deepEqual(got, kept.map(() => JSON.stringify(['ready', CHANCE])));
});

test('in a cage node reads the logical clock, timers advance it, Date and realms follow it, and statfs stays silent', async () => {
  const code = `(async () => {
    const timers = require('node:timers'), timersLater = require('node:timers/promises');
    assert.equal(performance.timeOrigin, 1700000000000);
    assert.equal(performance.now(), 1001);
    assert.equal(performance.now(), 1002);
    assert.equal(process.uptime(), 1.003);
    assert.equal(process.hrtime.bigint(), 1004000000n);
    assert.deepEqual(process.hrtime(), [1, 5000000]);
    assert.deepEqual(process.hrtime([1, 1000000]), [0, 5000000]);
    assert.equal(Date.now(), 1700000001000);
    assert.equal(Date.now(), 1700000001001);
    assert.match(Date(), /2023/);
    const d0 = new Date();
    assert.equal(d0.getTime(), 1700000001002);
    assert.equal(d0 instanceof Date, true);
    assert.equal(d0.constructor, Date);
    assert.equal(Date.prototype.constructor, Date);
    assert.equal(new Date(42).getTime(), 42);
    assert.equal(vm.runInNewContext('Date.now()', {}, { contextName: 'c', contextOrigin: 'o' }), 1700000001002);
    assert.equal(new vm.Script('Date.now()').runInNewContext({}, { contextName: 's' }), 1700000001003);
    assert.ok(fs.statfsSync('/').blocks > 0);
    const tArgs = await new Promise((r) => setTimeout((a, b) => r([a, b, performance.now()]), 5, 'x', 'y'));
    assert.deepEqual(tArgs, ['x', 'y', 1012]);
    const modT = await new Promise((r) => timers.setTimeout((v) => r([v, performance.now()]), 3, 'm'));
    assert.deepEqual(modT, ['m', 1016]);
    const ticks = await new Promise((r) => {
      const seen = [];
      const h = setInterval((tag) => { seen.push([tag, performance.now()]); if (seen.length === 2) { clearInterval(h); r(seen); } }, 4, 'k');
    });
    assert.deepEqual(ticks, [['k', 1021], ['k', 1026]]);
    const later = await timersLater.setTimeout(6, 'val');
    assert.equal(later, 'val');
    assert.equal(performance.now(), 1033);
    const sab = new Int32Array(new SharedArrayBuffer(4));
    assert.equal(Atomics.wait(sab, 0, 1, 50), 'not-equal');
    assert.equal(performance.now(), 1034);
    assert.equal(Atomics.wait(sab, 0, 0, 4), 'timed-out');
    assert.equal(performance.now(), 1039);
    assert.throws(() => setTimeout('', 1), /function/);
    for (let i = 0; i < 20; i++) assert.match(crypto.randomUUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const a1 = new Promise((r) => crypto.randomBytes(4, (e, b) => r(b.toString('hex'))));
    const s1 = crypto.randomBytes(4).toString('hex');
    const a1v = await a1;
    const s2 = crypto.randomBytes(4).toString('hex');
    assert.notEqual(a1v, s1);
    assert.notEqual(s1, s2);
  })().catch((e) => { console.error(e); process.exitCode = 1; })`;
  const got = await words(code, '', false, 'one', '1000-500-1700000000');
  assert.equal(got, '["ready"]');
  const exact32 = await words(`const a = crypto.randomBytes(32).toString('hex') + crypto.randomBytes(32).toString('hex');
    fs.writeSync(1, a);`, '', false, 'chunk32');
  const exact64 = await words(`fs.writeSync(1, crypto.randomBytes(64).toString('hex'));`, '', false, 'chunk32');
  assert.equal(exact32, exact64);
  const asyncKeep = await words(`(async () => {
    const p = new Promise((r) => crypto.randomBytes(4, (e, b) => r(b.toString('hex'))));
    const mid = crypto.randomBytes(4).toString('hex');
    const got = await p;
    const after = crypto.randomBytes(4).toString('hex');
    fs.writeSync(1, JSON.stringify([got, mid, after]));
  })()`, '', false, 'async-order');
  const syncOnly = await words(`fs.writeSync(1, JSON.stringify(crypto.randomBytes(4).toString('hex')));`, '', false, 'async-order');
  const [aOut] = asyncKeep.split('["ready"]');
  const [sOut] = syncOnly.split('["ready"]');
  assert.equal(JSON.parse(aOut ?? '[]')[0], JSON.parse(sOut ?? '""'));
});

test('what the hook cannot put itself in front of counts as looked at', async () => {
  const fixed = (owner: string, name: string): string =>
    `const o = ${owner}; Object.defineProperty(o, '${name}', { value: o.${name}, writable: false, configurable: false });`;
  const early = await mapBounded([['require("os")', 'uptime'], ['process', 'ppid'], ['Math', 'random']] as const, 3, ([o, n]) => words('', fixed(o, n)));
  assert.deepEqual(early, [MACHINE, NUMBER, RANDOM].map((w) => JSON.stringify([w, 'ready'])));
});
