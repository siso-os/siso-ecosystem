// Catches: a program on a warm process that answers other than in a new one. Old code after an edit, state that is left from the call before,
// a `finally` that runs after process.exit(), lost output, a wrong exit code, and a pool that hangs or loses its processes.
// Every program here runs twice, in a real `node` and on the pool, and both answers must be the same bytes.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, symlinkSync,
  unlinkSync, unwatchFile, utimesSync, watchFile, writeFileSync, writeSync,
} from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { isWarmJob, Refused, runWarm, WarmPool, type WarmOptions, type WarmResult } from './warm-spawn.ts';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'siso-warm-test-')));
const put = (file: string, text: string): string => {
  const path = join(home, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
put('package.json', '{"type":"module"}');
// Node's test runner tells its children things through the environment that no program here should get.
const env = { PATH: process.env['PATH'], HOME: home, LANG: 'C.UTF-8' };
const pool = new WarmPool(1, env);
after(async () => {
  await pool.close();
  rmSync(home, { recursive: true, force: true });
});

/** The answer of the pool, after it was found to be that of a real process. */
async function same(file: string, args: readonly string[] = [], options: WarmOptions = {}): Promise<WarmResult> {
  const all = { cwd: home, env, timeout: 30_000, ...options };
  const real = spawnSync(process.execPath, [file, ...args], { cwd: all.cwd, env: all.env, maxBuffer: Infinity, input: all.input ?? '' });
  assert.ok(await pool.ready(20_000), 'no warm process got ready');
  const warm = pool.run(file, args, all);
  assert.deepEqual([warm.status, String(warm.stdout), String(warm.stderr)], [real.status, String(real.stdout), String(real.stderr)]);
  return warm;
}
/** On the pool, and it could be used again after it. */
async function stays(file: string, args: readonly string[] = [], options: WarmOptions = {}): Promise<WarmResult> {
  const said = await same(file, args, options);
  assert.deepEqual([said.how, said.ended], ['warm', null]);
  return said;
}
/** On the pool, and its process ended with it: why. */
async function ends(file: string, args: readonly string[] = [], options: WarmOptions = {}): Promise<string> {
  const { how, ended } = await same(file, args, options);
  assert.equal(how, 'warm');
  return ended?.why ?? 'it stays';
}

test('arguments, folder, environment, input, both outputs, exit code, and a program that it starts', async () => {
  const file = put('all.ts', `
    import { spawnSync } from 'node:child_process'; import { readFileSync, writeSync } from 'node:fs';
    const input = readFileSync(0, 'utf8'), { main, filename, dirname, url } = import.meta;
    console.log(JSON.stringify({ argv: process.argv, cwd: process.cwd(), env: process.env, ppid: process.ppid, input, main, filename, dirname, url }));
    console.error('to the other'); writeSync(1, 'straight to 1\\n');
    spawnSync('sh', ['-c', 'echo from the shell; pwd; echo "$MINE" >&2; cat'], { stdio: 'inherit' });
    process.exitCode = Number(process.argv[2]);`);
  const other = realpathSync(mkdtempSync(join(home, 'other-')));
  await stays(file, ['3', 'two words', 'ü'], { input: 'line\n', env: { ...env, MINE: 'yes', ZONE: 'Asia/Tokyo' } });
  const said = await stays(file, ['0'], { cwd: other });
  assert.doesNotMatch(String(said.stdout), /MINE|Tokyo|line/);
});

test('a megabyte of output, and bytes that are no text', async () => {
  await stays(put('big.ts', `process.stdout.write('x'.repeat(1_000_000)); process.stdout.write(new Uint8Array([0, 255, 10, 128]));`));
});

test('an imported file changes to other text of the same length and the same date: the new one runs, also three imports down and by import()', async () => {
  const deep = put('deep.ts', `export const word: string = 'old1';`), date = statSync(deep);
  put('middle.ts', `export { word } from './deep.ts';`);
  put('data.json', '{"n":1}');
  const trap: unknown = await import(deep);
  const file = put('entry.ts', `
    import data from './data.json' with { type: 'json' }; import { word } from './middle.ts';
    const later: { word: string } = await import('./middle.ts');
    console.log(word, later.word, data.n);`);
  assert.equal(String((await stays(file)).stdout), 'old1 old1 1\n');
  writeFileSync(deep, `export const word: string = 'new2';`);
  utimesSync(deep, date.atime, date.mtime);
  put('data.json', '{"n":2}');
  assert.equal(statSync(deep).size, date.size);
  assert.equal(await import(deep), trap, 'a process that just imports again gets the old one: this is what the pool must not do');
  assert.equal(String((await stays(file)).stdout), 'new2 new2 2\n');
  // The name leads to another file.
  put('elsewhere.ts', `export const word = 'far';`);
  unlinkSync(join(home, 'middle.ts'));
  symlinkSync(join(home, 'elsewhere.ts'), join(home, 'middle.ts'));
  assert.equal(String((await stays(file)).stdout), 'far far 2\n');
  writeFileSync(file, `import { gone } from './middle.ts'; console.log(gone);`);
  assert.notEqual((await same(file)).status, 0);
  rmSync(join(home, 'middle.ts'));
  assert.notEqual((await same(file)).status, 0);
});

const PROBE = put('probe.ts', `
  import fs from 'node:fs'; import { EventEmitter } from 'node:events'; import { inspect } from 'node:util'; import { count } from './count.ts';
  console.log(JSON.stringify({
    count: count(), mine: Reflect.get(globalThis, 'mine') ?? null, array: Object.hasOwn(Array.prototype, 'mine'), parse: JSON.parse('1'),
    exists: fs.existsSync('/dev/null'), limit: EventEmitter.defaultMaxListeners, depth: inspect.defaultOptions.depth, trace: Error.stackTraceLimit,
    cwd: process.cwd(), env: process.env, listeners: process.listenerCount('SIGUSR2'), umask: process.umask(), title: process.title,
    exit: process.exitCode ?? null, argv: process.argv.length, execArgv: process.execArgv,
  }));`);
put('count.ts', `let n = 0; export const count = (): number => ++n;`);
const CHANGED_STATE = / -> /;
/** What a program can leave behind, or use up: the code, and what the pool must say about it. */
const LEFTOVERS: Readonly<Record<string, readonly [code: string, why: string | RegExp]>> = {
  'a global': [`globalThis.mine = 1;`, 'new mine'],
  'a changed prototype': [`Array.prototype.mine = 1;`, 'new mine'],
  'a name on a built-in class': [`Symbol.mine = 1;`, 'new mine'],
  'a changed built-in': [`import fs from 'node:fs'; fs.existsSync = () => false;`, 'changed existsSync'],
  'a changed getter': [`Object.defineProperty(process, 'title', { get: () => 'mine' });`, CHANGED_STATE],
  'a changed JSON': [`JSON.parse = () => 2;`, 'changed parse'],
  'a name for a name': [`delete Math.abs; Math.mine = 1;`, 'changed abs'],
  'an exit in a try with a changed built-in': [`import fs from 'node:fs'; fs.existsSync = () => false; process.exit(4);`, 'changed existsSync'],
  'a listener': [`process.on('SIGUSR2', () => {});`, /SIGUSR2 1/],
  'a timer without a claim': [`setTimeout(() => { console.log('late'); }, 30).unref();`, 'unref'],
  'a socket without a claim': [`import { Socket } from 'node:net'; new Socket().unref();`, 'unref'],
  'an open file': [`import { openSync } from 'node:fs'; openSync('/dev/null');`, CHANGED_STATE],
  'its output closed': [`import { closeSync } from 'node:fs'; closeSync(1);`, CHANGED_STATE],
  'the listener limit': [`import { EventEmitter } from 'node:events'; EventEmitter.defaultMaxListeners = 3;`, CHANGED_STATE],
  'the print options': [`import { inspect } from 'node:util'; inspect.defaultOptions.depth = 0;`, 'changed depth'],
  'the stack limit': [`Error.stackTraceLimit = 1;`, 'changed stackTraceLimit'],
  'a mask': [`process.umask(0o77);`, CHANGED_STATE],
  'a title': [`process.title = 'mine';`, CHANGED_STATE],
  'a lot of memory': [`export const all = new Uint8Array(750_000_000);`, 'too much memory'],
  'a file left open above a gap': [`import { closeSync, openSync } from 'node:fs'; const low = openSync('/dev/null'); openSync('/dev/null'); closeSync(low);`,
    CHANGED_STATE],
  'a changed fs.promises': [`import fs from 'node:fs'; fs.promises.readFile = async () => 'mine';`, 'changed readFile'],
  'a changed fs/promises': [`import fs from 'node:fs/promises'; fs.readFile = async () => 'mine';`, 'changed readFile'],
  'a setting of the shared agent': [`import http from 'node:http'; http.globalAgent.maxSockets = 1;`, 'changed maxSockets'],
  'a default of the shared agent': [`import https from 'node:https'; https.globalAgent.options.rejectUnauthorized = false;`, 'new rejectUnauthorized'],
  'a listener on the shared agent': [`import http from 'node:http'; http.globalAgent.on('mine', () => {});`, 'new mine'],
  'another shared agent': [`import http from 'node:http'; http.globalAgent = new http.Agent();`, 'changed globalAgent'],
  'a method of a built-in class': [`import http from 'node:http'; http.Server.prototype.listen = () => {};`, 'new listen'],
  'the DNS servers': [`import dns from 'node:dns'; dns.setServers(['127.0.0.1']);`, 'setServers'],
  'the DNS servers by promises': [`import { setServers } from 'node:dns/promises'; setServers(['127.0.0.1']);`, 'setServers'],
  'the DNS order': [`import { setDefaultResultOrder } from 'node:dns'; setDefaultResultOrder('ipv6first');`, 'setDefaultResultOrder'],
  'the lowest TLS version': [`import tls from 'node:tls'; tls.DEFAULT_MIN_VERSION = 'TLSv1.3';`, 'changed DEFAULT_MIN_VERSION'],
  'a singleton by Symbol.for()': [`globalThis[Symbol.for('mine')] = 1;`, 'new Symbol(mine)'],
  'a singleton in a part of Node': [`import fs from 'node:fs'; fs.promises[Symbol.for('mine')] = 1;`, 'new Symbol(mine)'],
  'a method of all typed arrays': [`Object.getPrototypeOf(Uint8Array.prototype).mine = 1;`, 'new mine'],
  'a method of all iterators': [`Object.getPrototypeOf(Object.getPrototypeOf([].values())).mine = 1;`, 'new mine'],
  'a changed RangeError': [`RangeError.prototype.name = 'mine';`, 'changed name'],
  'a changed date format': [`Intl.DateTimeFormat.prototype.mine = 1;`, 'new mine'],
  'another time zone': [`process.env.TZ = 'Asia/Tokyo'; console.log(new Date(0).getHours());`, 'changed TZ'],
  'a watcher without a claim': [`import { watch } from 'node:fs'; watch('.').unref();`, 'watch'],
  'a datagram socket without a claim': [`import { createSocket } from 'node:dgram'; createSocket('udp4').unref();`, 'unref'],
  // What Node keeps, or what a next call would share.
  'its number': [`console.log(process.pid > 1);`, 'pid'],
  'standard input as a stream': [`let all = ''; for await (const part of process.stdin) all += String(part); console.log(all.toUpperCase());`, 'stdin'],
  'a built-in by its name': [`console.log(typeof process.getBuiltinModule('node:fs'));`, 'getBuiltinModule'],
  'who gets uncaught errors': [`process.setUncaughtExceptionCaptureCallback(() => {});`, 'setUncaughtExceptionCaptureCallback'],
  'a signal after a time': [`AbortSignal.timeout(5);`, 'timeout'],
  'a flag of V8': [`import v8 from 'node:v8'; v8.setFlagsFromString('--stack-size=900');`, 'setFlagsFromString'],
  'a hook': [`import { createHook } from 'node:async_hooks'; createHook({});`, 'createHook'],
  'require()': [`import { createRequire } from 'node:module'; console.log(typeof createRequire(import.meta.url)('node:fs'));`, 'createRequire'],
  'where a package is': [`console.log(import.meta.resolve('box'));`, 'import.meta.resolve()'],
};
put('node_modules/box/package.json', '{"name":"box","main":"main.js"}');
put('node_modules/box/main.js', `let n = 0; exports.next = () => ++n;`);
for (const [name, [code, why]] of Object.entries(LEFTOVERS)) {
  test(`${name} is not there for the next program`, async () => {
    const said = await ends(put('leftover.js', code), [], { input: 'some words' });
    if (typeof why === 'string') assert.equal(said, why);
    else assert.match(said, why);
    await stays(PROBE);
  });
}
test('what is put back for every call: environment, folder, exit code, arguments, modules', async () => {
  const file = put('harmless.ts', `
    import { count } from './count.ts';
    count(); process.env['MINE'] = '1'; delete process.env['HOME']; process.chdir('/'); process.exitCode = 7; process.argv.push('more');`);
  assert.equal((await stays(file)).status, 7);
  await stays(PROBE);
});

test('process.exit(): nothing after it happens, whatever stands in the way', async () => {
  const mark = join(home, 'after-exit');
  const file = put('exit.ts', `
    import fs, { writeFileSync } from 'node:fs'; import { setTimeout as pause } from 'node:timers/promises';
    const never = (): void => { console.log('no'); process.stdout.write('no'); writeFileSync(${JSON.stringify(mark)}, 'no'); };
    const how = process.argv[2];
    console.log('before');
    if (how === 'deep') {
      try {
        try { process.exit(5); } catch (e) { never(); throw e; } finally { fs.writeFileSync(${JSON.stringify(mark)}, 'no'); }
      } catch { process.exit(6); }
    }
    if (how === 'swallowed') { try { process.exit(5); } catch { /* go on */ } never(); }
    if (how === 'later') { setImmediate(never); void Promise.resolve().then(never); process.exit(8); }
    if (how === 'awaited') process.exit(await Promise.resolve(9));
    if (how === 'code') { process.exitCode = 3; process.exit(); globalThis.mine = 1; }
    if (how === 'heard') { process.on('exit', (code) => { console.log('bye', code); process.exitCode = 11; }); process.exit(1); }
    if (how === 'heard at the end') process.on('exit', (code) => { console.log('bye', code); });
    if (how === 'in a timer') { setTimeout(() => { process.exit(12); }, 1); await pause(5000); }
    if (how === 'with a timer') { setTimeout(never, 1); process.exit(13); }
    console.log('the end');`);
  for (const how of ['deep', 'swallowed', 'awaited', 'code']) await stays(file, [how]);
  assert.equal(await ends(file, ['with a timer']), 'process.exit() with Timeout');
  assert.equal(await ends(file, ['heard']), 'process.exit() with something changed');
  assert.match(await ends(file, ['heard at the end']), CHANGED_STATE);
  for (const how of ['later', 'in a timer']) await ends(file, [how]);
  assert.equal(existsSync(mark), false);
  await stays(file, ['code']);
  await stays(PROBE);
});

/** On the pool and in a real process, without `same`: for words that hold a process number, or a line about who started the program. */
async function both(file: string, own: (text: string) => string): Promise<WarmResult> {
  assert.ok(await pool.ready(20_000));
  const real = spawnSync(process.execPath, [file], { cwd: home, env, encoding: 'utf8' }), warm = pool.run(file, [], { cwd: home, env });
  assert.deepEqual([warm.how, warm.status, String(warm.stdout), own(String(warm.stderr))], ['warm', real.status, real.stdout, own(real.stderr)]);
  return warm;
}
test('an uncaught error, a rejection and an await that nothing answers: the exit code and the words of the real one', async () => {
  // Below the program's own lines a stack tells who started it: Node there, the worker here.
  const own = (text: string): string => text.split('\n').filter((line) => !/^ {4}at .*(?:\bnode:|warm-spawn-worker\.ts)/.test(line)).join('\n');
  for (const code of [`console.log('a'); throw new TypeError('planted');`, `void Promise.reject(new TypeError('planted'));`]) {
    const { status, stderr, ended } = await both(put('throws.ts', code), own);
    assert.deepEqual([status, ended?.why], [1, 'an uncaught error']);
    assert.match(String(stderr), /TypeError: planted/);
  }
  assert.ok(await pool.ready(20_000));
  const { status, ended } = pool.run(put('waits.ts', `await new Promise(() => {});`), [], { cwd: home, env });
  assert.deepEqual([status, ended?.why], [13, 'unanswered await']);
  await stays(PROBE);
});
test('warnings are heard once, also those that this pool itself has caused', async () => {
  const own = (text: string): string => text.replaceAll(/node:\d+/g, 'node:1');
  const strip = put('strip.ts', `import { stripTypeScriptTypes as strip } from 'node:module'; console.log(strip('let a: 1'), strip('let b: 2'));`);
  const once = put('once.ts', `import { stripTypeScriptTypes as strip } from 'node:module'; console.log(strip('let a: 1'));`);
  for (const file of [strip, strip, once]) { // the second time its text comes from the process before
    const { stderr, ended } = await both(file, own);
    assert.match(String(stderr), /ExperimentalWarning/);
    assert.equal(ended?.why, 'stripTypeScriptTypes');
  }
  assert.equal((await both(put('warns.ts', `process.emitWarning('planted');`), own)).ended?.why, 'pid', 'a warning says the number of the process');
});

test('timers, streams and programs that are still running are waited for', async () => {
  await stays(put('async.ts', `
    import { execFile } from 'node:child_process'; import { promisify } from 'node:util';
    setTimeout(() => { console.log('timer'); process.exitCode = 4; }, 20);
    console.log((await promisify(execFile)('sh', ['-c', 'sleep 0.05; echo child'])).stdout);`));
});

test('a program that only holds the text of a loader hook runs warm: the name in it is none of its own', async () => {
  const text = ['', "import { registerHooks, syncBuiltinESMExports } from 'node:module';", 'syncBuiltinESMExports();', 'registerHooks({});', ''].join('\n');
  const file = put('holds-hooks.ts', `export const preload: string = \`${text}\`;\nconsole.log(preload.length);`);
  assert.equal((await same(file)).how, 'warm');
  assert.equal((await same(put('imports-it.ts', `import { preload } from './holds-hooks.ts'; console.log(preload);`))).how, 'warm');
});

test('a program that needs a process of its own gets one before anything of it has run', async () => {
  put('old/package.json', '{}');
  const mark = join(home, 'ran'), begin = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(mark)}, 'x');\n`;
  for (const [name, code, runs] of [
    ['hooks.ts', `${begin}import { registerHooks } from 'node:module';\nregisterHooks({});\nconsole.log('x');`, true],
    ['hooks-of-another.ts', `${begin}import { registerHooks as register } from 'node:module';\nregister({});\nconsole.log('x');`, true],
    ['runner.ts', `${begin}import { run } from 'node:test'; console.log(typeof run);`, true],
    ['named.ts', `${begin}import { pid } from 'node:process'; console.log(typeof pid);`, true],
    ['common.cjs', `console.log(typeof require);`, false], ['typo.ts', `const = 1;`, false], ['old/way.ts', `console.log(typeof require);`, false],
  ] as const) {
    rmSync(mark, { force: true });
    assert.match((await same(put(name, code))).how, /^needs its own/, name);
    if (runs) assert.equal(readFileSync(mark, 'utf8'), 'xx', 'once in the real process that this test starts, and once more: not on the warm one too');
  }
  const pipe = put('pipe.cjs', `process.stdout.write(process.argv.slice(2).join()); process.stdin.pipe(process.stdout);`);
  assert.equal((await same(pipe, ['a', 'b'], { input: 'x'.repeat(1_500_000) })).stdout.length, 1_500_003);
  // Without any package.json it is Node that finds out what kind of file this is.
  const alone = realpathSync(mkdtempSync(join(tmpdir(), 'siso-warm-alone-')));
  writeFileSync(join(alone, 'a.ts'), `console.log('alone');`);
  const { how } = await same(join(alone, 'a.ts'));
  rmSync(alone, { recursive: true });
  assert.match(how, /is not a module$/);
  const slow = pool.run(put('slow.cjs', `while (Date.now() > 0);`), [], { cwd: home, env, timeout: 200 });
  assert.deepEqual([slow.how.slice(0, 9), slow.status, slow.ended], ['needs its', null, null]);
  assert.throws(() => pool.run(PROBE, [], { cwd: join(home, 'nowhere'), env }), /ENOENT/);
  await stays(PROBE);
});
test('to import a part of Node leaves nothing behind, though Node loads some of them only then', async () => {
  assert.equal(await ends(put('number.ts', `if (process.pid < 0) console.log('never');`)), 'pid'); // so that a new one begins
  const parts = `assert async_hooks buffer child_process crypto dgram dns events fs fs/promises http http2 https module net os path perf_hooks process
    querystring readline stream string_decoder timers timers/promises tls tty url util v8 vm worker_threads zlib`.split(/\s+/);
  await stays(put('parts.ts', `${parts.map((name, i) => `import * as p${String(i)} from '${name}';`).join('\n')}\nconsole.log(typeof p0, typeof p9);`));
});
test('what is a module, and one module under all its names', async () => {
  put('deep/er/count.mjs', `const a = 1, b = 2, c = 3; export const no = a<b>(c); // two comparisons here, and a call with a type in TypeScript`);
  put('deep/er/kind.mts', `import { no } from './count.mjs'; export const kind: string = String(no);`);
  symlinkSync(join(home, 'count.ts'), join(home, 'deep/count-too.ts'));
  put('self.ts', `export const x = 1; void import('./self.ts').then((me) => { console.log(me.x); });`);
  await stays(put('deep/names.ts', `
    import { count } from '../count.ts'; import { count as too } from './count-too.ts'; import '../self.ts'; import { kind } from './er/kind.mts';
    import { renameSync, symlinkSync } from 'node:fs';
    console.log(count(), too(), kind, import.meta.resolve('./er/none.ts'), import.meta.resolve('node:fs'));
    // The name leads elsewhere now, and Node has looked it up already.
    renameSync('deep/count-too.ts', 'deep/count-old.ts'); symlinkSync('../self.ts', 'deep/count-too.ts');
    console.log(Object.keys(await import('./count-too.ts')));
    renameSync('deep/count-old.ts', 'deep/count-too.ts');`));
});
test('a new warm process begins with what the one before it had read', async () => {
  const known = (): string[] => readdirSync(join(pool.folder, 'kept')).map((name) => `${name} ${String(statSync(join(pool.folder, 'kept', name)).ino)}`);
  await stays(PROBE);
  const before = known();
  assert.equal(await ends(put('number.ts', `if (process.pid < 0) console.log('never');`)), 'pid');
  await stays(PROBE);
  assert.deepEqual(known().filter((one) => before.includes(one)), before, 'nothing was made again');
});

test('what this pool itself needs of Node does not show', async () => {
  await stays(put('flags.ts', `import vm from 'node:vm'; console.log(Object.keys(vm).join(), process.execArgv, process.env['NODE_OPTIONS']);`));
  const names = put('module.ts', `import { SourceTextModule } from 'node:vm'; console.log(typeof SourceTextModule);`);
  assert.match((await same(names)).how, /^needs its own/);
});

test('the same file with another ?query is another module', async () => {
  put('kind.ts', `import { name } from './name.ts'; export const at = import.meta.url.split('/').at(-1), own = {}; export { name };`);
  put('name.ts', `export const name = {};`);
  const file = put('query.ts', `import * as a from './kind.ts'; import * as b from './kind.ts?b';
    const c = await import('./kind.ts?' + 'c'), again = await import('./kind.ts?b');
    console.log(a.at, b.at, c.at, a.own === b.own, b.own === c.own, again.own === b.own, a.name === c.name);`);
  for (let i = 0; i < 2; i++) await stays(file);
});

test('import() of a package, a missing file or a file with a slip: all modules stay one of a kind, and the words are the same', async () => {
  put('shared.ts', `let n = 0; export const up = (): number => ++n;`);
  put('uses-box.ts', `import { next } from 'box'; import { up } from './shared.ts'; next(); up(); export const seen = (): number => up() * 10 + next();`);
  put('beside.ts', `export const fine = 1; console.log('beside');`);
  put('slip.ts', `import { fine } from './beside.ts'; import { nothing } from './shared.ts'; console.log('ran', nothing, fine);`);
  const file = put('imports.ts', `
    import { up } from './shared.ts';
    up();
    console.log((await import('./uses-box.ts')).seen(), up(), (await import('box')).next(), (await import('./data.json', { with: { type: 'json' } })).default);
    for (const name of ['./missing.ts', 'no-such-package', './slip.ts', './slip.ts', './beside.ts']) {
      try { console.log(await import(name)); } catch (e) { console.log(name, e.name, e.code, e.message, e.stack.split('\\n')[0]); }
    }`);
  put('data.json', '{"n":3}');
  for (let i = 0; i < 2; i++) assert.equal(await ends(file), 'import(box)');
  assert.match(String((await same(file)).stdout), /^32 4 3 \{ n: 3 \}\n/);
  // Node remembers what it did not find.
  assert.equal(await ends(put('misses.ts', `await import('./missing.ts').catch(() => { console.log('not there'); });`)), 'import(./missing.ts)');
  await stays(PROBE);
});

test('what only a process of its own can do, after the program has begun: an error, not an answer', async () => {
  for (const [asked, code] of Object.entries({
    registerHooks: `import { registerHooks } from 'node:module'; if (Date.now() > 0) { registerHooks({}); }`,
    syncBuiltinESMExports: `import { syncBuiltinESMExports as sync } from 'node:module'; if (Date.now() > 0) { sync(); }`,
    unref: `setImmediate(() => { console.log('a real process never says this'); }).unref();`,
    'import\\(./hooks.ts\\)': `await import('./hooks.ts');`, 'import\\(./named.ts\\)': `await import('./named.ts');`,
  })) {
    assert.ok(await pool.ready(20_000));
    const file = put('late.ts', code), ended = String(pool.started);
    assert.throws(() => pool.run(file, [], { cwd: home, env }), (error) => error instanceof Refused && error.name === 'Refused' && error.ended === ended
      && new RegExp(`late.ts asked for ${asked} after it had begun`).test(error.message));
  }
  await stays(PROBE);
});

test('a warm process that is killed or takes too long: no exit code, and the next program runs', async () => {
  assert.ok(await pool.ready(20_000));
  const killed = pool.run(put('killed.ts', `import { execSync } from 'node:child_process'; execSync('kill -9 $PPID');`), [], { cwd: home, env });
  assert.deepEqual([killed.status, killed.ended?.why], [null, 'it was killed']);
  assert.ok(await pool.ready(20_000));
  const slow = pool.run(put('slow.ts', `while (Date.now() > 0);`), [], { cwd: home, env, timeout: 200 });
  assert.deepEqual([slow.status, slow.ended?.why], [null, 'timeout']);
  // One that is killed while it is free, and nobody has heard of it yet.
  assert.ok(await pool.ready(20_000));
  const name = String(pool.started), said = openSync(join(pool.folder, name, 'said'), 'r');
  process.kill(Number(readFileSync(join(pool.folder, name, 'pid'), 'utf8')), 'SIGKILL');
  assert.equal(readSync(said, Buffer.alloc(1)), 0, 'the end of its pipe: it is gone');
  closeSync(said);
  const { status, how, ended } = pool.run(PROBE, [], { cwd: home, env });
  assert.deepEqual([status, how, ended], [0, 'nobody free', { name, why: 'it was gone' }]);
  await stays(PROBE);
});

test('nobody free, and an environment that Node reads at its start: a real process, the same answer', async () => {
  assert.ok(await pool.ready(20_000));
  const inner = put('inner.ts', `
    import { runWarm } from ${JSON.stringify(join(import.meta.dirname, 'warm-spawn.ts'))};
    const said = runWarm(process.argv[2] ?? '', ${JSON.stringify(PROBE)}, []);
    console.log(said.how, said.status);`);
  const busy = pool.run(inner, [pool.folder], { cwd: home, env });
  assert.equal(String(busy.stdout), 'nobody free 0\n', 'the only one runs this very program');
  assert.ok(await pool.ready(20_000));
  assert.equal(runWarm(pool.folder, PROBE, [], { cwd: home, env: { ...env, NODE_OPTIONS: '--no-warnings' } }).how, 'other environment');
  assert.equal(runWarm(pool.folder, PROBE, [], { cwd: home, env: { ...env, LANG: 'de_DE.UTF-8' } }).how, 'other environment');
  const clock = put('clock.ts', `console.log(new Date(0).getHours(), Intl.DateTimeFormat().resolvedOptions().timeZone, process.env['TZ']);`);
  const zoned = runWarm(pool.folder, clock, [], { cwd: home, env: { ...env, TZ: 'Asia/Tokyo' } });
  assert.deepEqual([zoned.how, String(zoned.stdout)], ['other environment', '9 Asia/Tokyo Asia/Tokyo\n'], 'TZ is not one of the values set for a call');
  // Another process that knows the folder.
  const other = spawnSync(process.execPath, [inner, pool.folder], { cwd: home, env, encoding: 'utf8' });
  assert.equal(other.stdout, 'warm 0\n', other.stderr);
  await stays(PROBE);
});

test('a program with a pool of its own: no open files are left, one that does not start is said once, and it can end or close', async () => {
  const file = put('own-pool.ts', `
    import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'; import { join } from 'node:path';
    import { WarmPool } from ${JSON.stringify(join(import.meta.dirname, 'warm-spawn.ts'))};
    const files = () => readdirSync('/dev/fd').length;
    await new WarmPool(1).close(); // what Node opens for its first child stays
    const none = files(), pool = new WarmPool(1), ready = await pool.ready(20_000), one = files();
    for (const file of ['probe.ts', 'global.js', 'probe.ts']) { pool.run(file); await pool.ready(20_000); }
    console.log(ready, one - none, files() - one, pool.started);
    const pid = Number(readFileSync(join(pool.folder, '2', 'pid'), 'utf8'));
    await pool.close();
    try { process.kill(pid, 0); } catch (error) { console.log(error.code); }
    console.log(files() - none, existsSync(pool.folder));
    const broken = new WarmPool(2);
    for (const name of ['1', '2']) rmSync(join(broken.folder, name, 'jobs'));
    console.log(await broken.ready(20_000), broken.started, files() - none);
    await broken.close();
    try { new WarmPool(1, { NODE_OPTIONS: '' }); } catch (error) { console.log(error.message); }
    new WarmPool(1);`);
  put('global.js', 'globalThis.mine = 1;');
  const { status, stdout, stderr } = spawnSync(process.execPath, [file], { cwd: home, env, encoding: 'utf8', timeout: 60_000 });
  assert.deepEqual([stdout.split('\n'), status], [[
    'true 1 0 2', 'ESRCH', '0 false', 'false 2 0', 'warm-spawn: with NODE_OPTIONS or NODE_V8_COVERAGE every program needs a process of its own', '',
  ], 0], stderr);
  assert.equal(stderr.match(/^warm-spawn: a warm process did not start\n[^]*?ENOENT/gm)?.length, 2, stderr);
});

test('a pool that is closed, or whose owner is gone, while its processes still start: nothing is left', async () => {
  const early = new WarmPool(2, env);
  await early.close();
  assert.equal(existsSync(early.folder), false);
  const owner = put('owner.ts', `
    import { WarmPool } from ${JSON.stringify(join(import.meta.dirname, 'warm-spawn.ts'))};
    process.stdout.write(new WarmPool(1).folder); process.exit(0);`);
  const folder = spawnSync(process.execPath, [owner], { cwd: home, env, encoding: 'utf8' }).stdout;
  assert.match(folder, /siso-warm-/);
  // The process that was left alone comes up, finds nobody and removes the folder: that is the last thing it does.
  await new Promise<void>((gone) => {
    watchFile(folder, { interval: 20 }, ({ nlink }) => {
      if (nlink !== 0) return;
      unwatchFile(folder);
      gone();
    });
  });
});

test('the worker by itself: it hands back what is no job, and leaves with the whole folder when nobody is left to ring', async () => {
  const around = mkdtempSync(join(home, 'alone-')), at = join(around, '1'), worker = join(import.meta.dirname, 'warm-spawn-worker.ts');
  mkdirSync(at);
  execFileSync('mkfifo', [join(at, 'jobs'), join(at, 'said')]);
  writeFileSync(join(at, 'job.json'), '{}');
  const bell = openSync(join(at, 'jobs'), constants.O_RDWR), said = new Socket({ fd: openSync(join(at, 'said'), constants.O_RDWR) });
  writeSync(bell, '!');
  const flags = ['--experimental-vm-modules', '--experimental-import-meta-resolve'];
  const child = spawn(process.execPath, [...flags, worker, at], { env, stdio: 'ignore' }), gone = once(child, 'exit');
  const [words] = await Promise.race([once(said, 'data'), gone]) as unknown[];
  closeSync(bell);
  said.destroy();
  assert.equal(String(words), 'cold - Error: not a job\n');
  assert.deepEqual(await gone, [0, null]);
  assert.equal(existsSync(around), false);
});

test('a job is a job only when every part of it is there', () => {
  const job = { file: '/a.ts', args: ['b'], cwd: '/', env: { C: 'd' }, ppid: 1 };
  assert.equal(isWarmJob(job), true);
  const wrong = [{ file: 1 }, { args: 'b' }, { args: [1] }, { cwd: null }, { env: null }, { env: { C: 1 } }, { ppid: '1' }];
  assert.deepEqual([null, ...wrong.map((part) => ({ ...job, ...part }))].filter(isWarmJob), []);
});

test('a pool made with a time zone runs every program in it', async (t) => {
  const zone = { ...env, TZ: 'Asia/Tokyo' }, tokyo = new WarmPool(1, zone);
  t.after(() => tokyo.close());
  const clock = put('clock.ts', `console.log(new Date(0).getHours(), Intl.DateTimeFormat().resolvedOptions().timeZone, process.env['TZ']);`);
  for (let i = 0; i < 2; i++) {
    assert.ok(await tokyo.ready(20_000));
    const { how, ended, stdout } = tokyo.run(clock, [], { cwd: home, env: zone });
    assert.deepEqual([how, ended, String(stdout)], ['warm', null, '9 Asia/Tokyo Asia/Tokyo\n']);
  }
  assert.equal(tokyo.run(clock, [], { cwd: home, env }).how, 'other environment');
});

test("the repo's own large commands load no test runner, and so run warm", async () => {
  const repo = join(import.meta.dirname, '../..');
  for (const args of [['bin/siso-kit.ts'], ['bin/siso-ci.ts', 'status']]) {
    assert.ok(await pool.ready(20_000));
    const { how } = pool.run(join(repo, args[0] ?? ''), args.slice(1), { cwd: repo, env });
    assert.equal(how, 'warm', args.join(' '));
  }
});
