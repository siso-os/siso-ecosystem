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
writeFileSync(ear, `const fs = require('fs'), { existsSync, writeSync } = fs, words = [];
fs.existsSync = (p) => { if (!String(p).startsWith('/.proved-skip/')) return existsSync(p); words.push(p.slice(14)); return false; };
if (require('worker_threads').isMainThread) process.on('exit', () => writeSync(1, JSON.stringify(words)));`);

/** What the hook says while `code` runs, in the order it says it; `before` runs ahead of the hook. Code that is not true ends the run red. */
function words(code: string, before = '', esm = false): Promise<string> {
  const name = join(dir, `${String(++made)}${esm ? '.mjs' : '.cjs'}`), first = `${name}.first.cjs`;
  const own = esm ? '' : "const assert = require('assert'), fs = require('fs'), os = require('os'), vm = require('vm'), crypto = require('crypto');" +
    `const threads = require('worker_threads'), FILE = ${JSON.stringify(file)}, DIR = ${JSON.stringify(dir)};\n`;
  writeFileSync(first, before);
  writeFileSync(name, own + code);
  const args = ['--disable-warning=ExperimentalWarning', '--require', ear, '--require', first, '--require', HOOK, name];
  return new Promise((done) => {
    execFile(process.execPath, args, { cwd: dir, env: { PATH: process.env['PATH'], TZ: 'UTC' }, timeout: 60_000 }, (error, out, err) => {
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

test('what the hook cannot put itself in front of counts as looked at', async () => {
  const fixed = (owner: string, name: string): string =>
    `const o = ${owner}; Object.defineProperty(o, '${name}', { value: o.${name}, writable: false, configurable: false });`;
  const early = await mapBounded([['require("os")', 'uptime'], ['process', 'ppid'], ['Math', 'random']] as const, 3, ([o, n]) => words('', fixed(o, n)));
  assert.deepEqual(early, [MACHINE, NUMBER, RANDOM].map((w) => JSON.stringify([w, 'ready'])));
});
