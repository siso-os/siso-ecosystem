// Catches: a program on a warm process that answers other than in a new one. Old code after an edit, state that is left from the call before,
// a `finally` that runs after process.exit(), lost output, a wrong exit code, and a pool that hangs or loses its processes.
// Every program here runs twice, in a real `node` and on the pool, and both answers must be the same bytes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, unwatchFile, utimesSync, watchFile,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { Refused, runWarm, WarmPool, type WarmOptions, type WarmResult } from './warm-spawn.ts';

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
function same(file: string, args: readonly string[] = [], options: WarmOptions = {}): WarmResult {
  const all = { cwd: home, env, ...options };
  const real = spawnSync(process.execPath, [file, ...args], { cwd: all.cwd, env: all.env, ...(all.input === undefined ? {} : { input: all.input }) });
  assert.ok(pool.ready(60_000), 'no warm process got ready');
  const warm = pool.run(file, args, all);
  assert.deepEqual([warm.status, String(warm.stdout), String(warm.stderr)], [real.status, String(real.stdout), String(real.stderr)]);
  return warm;
}
/** On the pool, and it could be used again after it. */
function stays(file: string, args: readonly string[] = [], options: WarmOptions = {}): WarmResult {
  const said = same(file, args, options);
  assert.deepEqual([said.how, said.ended], ['warm', null]);
  return said;
}

test('arguments, folder, environment, input, both outputs, exit code, and a program that it starts', () => {
  const file = put('all.ts', `
    import { spawnSync } from 'node:child_process'; import { readFileSync, writeSync } from 'node:fs';
    const input = readFileSync(0, 'utf8'), { main, filename, dirname, url } = import.meta;
    console.log(JSON.stringify({ argv: process.argv, cwd: process.cwd(), env: process.env, input, main, filename, dirname, url }));
    console.error('to the other'); writeSync(1, 'straight to 1\\n');
    spawnSync('sh', ['-c', 'echo from the shell; pwd; echo "$MINE" >&2; cat'], { stdio: 'inherit' });
    process.exitCode = Number(process.argv[2]);`);
  const other = realpathSync(mkdtempSync(join(home, 'other-')));
  stays(file, ['3', 'two words', 'ü'], { input: 'line\n', env: { ...env, MINE: 'yes', TZ: 'Asia/Tokyo' } });
  const said = stays(file, ['0'], { cwd: other });
  assert.doesNotMatch(String(said.stdout), /MINE|Tokyo|line/);
});

test('a megabyte of output, and bytes that are no text', () => {
  stays(put('big.ts', `process.stdout.write('x'.repeat(1_000_000)); process.stdout.write(new Uint8Array([0, 255, 10, 128]));`));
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
  assert.equal(String(stays(file).stdout), 'old1 old1 1\n');
  writeFileSync(deep, `export const word: string = 'new2';`);
  utimesSync(deep, date.atime, date.mtime);
  put('data.json', '{"n":2}');
  assert.equal(statSync(deep).size, date.size);
  assert.equal(await import(deep), trap, 'a process that just imports again gets the old one: this is what the pool must not do');
  assert.equal(String(stays(file).stdout), 'new2 new2 2\n');
  // The name leads to another file.
  put('elsewhere.ts', `export const word = 'far';`);
  unlinkSync(join(home, 'middle.ts'));
  symlinkSync(join(home, 'elsewhere.ts'), join(home, 'middle.ts'));
  assert.equal(String(stays(file).stdout), 'far far 2\n');
  writeFileSync(file, `import { gone } from './middle.ts'; console.log(gone);`);
  assert.notEqual(same(file).status, 0);
  rmSync(join(home, 'middle.ts'));
  assert.notEqual(same(file).status, 0);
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
const LEFTOVERS: Readonly<Record<string, string>> = {
  'a global': `globalThis.mine = 1;`,
  'a changed prototype': `Array.prototype.mine = 1;`,
  'a changed built-in': `import fs from 'node:fs'; fs.existsSync = () => false;`,
  'a changed JSON': `JSON.parse = () => 2;`,
  'an exit in a try with a changed built-in': `import fs from 'node:fs'; fs.existsSync = () => false; process.exit(4);`,
  'a listener': `process.on('SIGUSR2', () => {});`,
  'a timer without a claim': `setTimeout(() => { console.log('late'); }, 30).unref();`,
  'an open file': `import { openSync } from 'node:fs'; openSync('/dev/null');`,
  'its output closed': `import { closeSync } from 'node:fs'; closeSync(1);`,
  'the listener limit': `import { EventEmitter } from 'node:events'; EventEmitter.defaultMaxListeners = 3;`,
  'the print options': `import { inspect } from 'node:util'; inspect.defaultOptions.depth = 0;`,
  'the stack limit': `Error.stackTraceLimit = 1;`, 'a mask': `process.umask(0o77);`, 'a title': `process.title = 'mine';`,
};
for (const [name, code] of Object.entries(LEFTOVERS)) {
  test(`${name} is not there for the next program`, () => {
    const said = same(put('leftover.js', code));
    assert.equal(said.how, 'warm');
    assert.notEqual(said.ended, null, 'the process should not have been used again');
    stays(PROBE);
  });
}
test('what is put back for every call: environment, folder, exit code, arguments, modules', () => {
  const file = put('harmless.ts', `
    import { count } from './count.ts';
    count(); process.env['MINE'] = '1'; delete process.env['HOME']; process.chdir('/'); process.exitCode = 7; process.argv.push('more');`);
  assert.equal(stays(file).status, 7);
  stays(PROBE);
});

test('process.exit(): nothing after it happens, whatever stands in the way', () => {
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
    if (how === 'code') { process.exitCode = 3; process.exit(); }
    if (how === 'heard') { process.on('exit', (code) => { console.log('bye', code); process.exitCode = 11; }); process.exit(1); }
    if (how === 'heard at the end') process.on('exit', (code) => { console.log('bye', code); });
    if (how === 'in a timer') { setTimeout(() => { process.exit(12); }, 1); await pause(5000); }
    if (how === 'with a timer') { setTimeout(never, 1); process.exit(13); }
    console.log('the end');`);
  for (const how of ['deep', 'swallowed', 'awaited', 'code']) stays(file, [how]);
  for (const how of ['later', 'heard', 'heard at the end', 'in a timer', 'with a timer']) assert.equal(same(file, [how]).how, 'warm');
  assert.equal(existsSync(mark), false);
});

test('an uncaught error, a rejection and an await that nothing answers: the exit code and the words of the real one', () => {
  assert.ok(pool.ready(60_000));
  const throws = put('throws.ts', `console.log('a'); throw new TypeError('planted');`);
  const rejects = put('rejects.ts', `void Promise.reject(new TypeError('planted'));`);
  for (const file of [throws, rejects]) {
    const real = spawnSync(process.execPath, [file], { cwd: home, env, encoding: 'utf8' }), warm = pool.run(file, [], { cwd: home, env });
    assert.deepEqual([warm.how, warm.status, String(warm.stdout)], ['warm', real.status, real.stdout]);
    // Below the program's own lines a stack tells who started it: Node there, the worker here.
    const own = (text: string): string => text.split('\n').filter((line) => !/^ {4}at .*(?:\bnode:|warm-spawn-worker\.ts)/.test(line)).join('\n');
    assert.equal(own(String(warm.stderr)), own(real.stderr));
    assert.ok(pool.ready(60_000));
  }
  assert.equal(pool.run(put('waits.ts', `await new Promise(() => {});`), [], { cwd: home, env }).status, 13);
  stays(PROBE);
});

test('timers, streams and programs that are still running are waited for', () => {
  stays(put('async.ts', `
    import { execFile } from 'node:child_process'; import { promisify } from 'node:util';
    setTimeout(() => { console.log('timer'); process.exitCode = 4; }, 20);
    console.log((await promisify(execFile)('sh', ['-c', 'sleep 0.05; echo child'])).stdout);`));
});

test('standard input as a stream', () => {
  const file = put('stdin.ts', `let all = ''; for await (const part of process.stdin) all += String(part); console.log(all.toUpperCase());`);
  assert.equal(same(file, [], { input: 'some words' }).how, 'warm');
  stays(PROBE);
});

test('a program that needs a process of its own gets one before anything of it has run', () => {
  const mark = join(home, 'ran'), begin = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(mark)}, 'x');\n`;
  for (const [name, code, runs] of [
    ['hooks.ts', `${begin}import { registerHooks } from 'node:module';\nregisterHooks({});\nconsole.log('x');`, true],
    ['runner.ts', `${begin}import { run } from 'node:test'; console.log(typeof run);`, true],
    ['named.ts', `${begin}import { pid } from 'node:process'; console.log(typeof pid);`, true],
    ['common.cjs', `console.log(typeof require);`, false], ['typo.ts', `const = 1;`, false],
  ] as const) {
    rmSync(mark, { force: true });
    assert.match(same(put(name, code)).how, /^needs its own/, name);
    if (runs) assert.equal(readFileSync(mark, 'utf8'), 'xx', 'once in the real process that this test starts, and once more: not on the warm one too');
  }
});

test('what this pool itself needs of Node does not show', () => {
  stays(put('flags.ts', `import vm from 'node:vm'; console.log(Object.keys(vm).join(), process.execArgv, process.env['NODE_OPTIONS']);`));
  assert.match(same(put('module.ts', `import { SourceTextModule } from 'node:vm'; console.log(typeof SourceTextModule);`)).how, /^needs its own/);
  const file = put('strip.ts', `import { stripTypeScriptTypes as strip } from 'node:module'; console.log(strip('let a: 1'), strip('let b: 2'));`);
  const real = spawnSync(process.execPath, [file], { cwd: home, env, encoding: 'utf8' });
  assert.ok(pool.ready(60_000));
  const warm = pool.run(file, [], { cwd: home, env }), own = (text: string): string => text.replace(/node:\d+/, 'node:1');
  assert.deepEqual([warm.how, String(warm.stdout), own(String(warm.stderr))], ['warm', real.stdout, own(real.stderr)]);
  assert.match(real.stderr, /ExperimentalWarning/);
});

test('the same file with another ?query is another module', () => {
  put('kind.ts', `import { name } from './name.ts'; export const at = import.meta.url.split('/').at(-1), own = {}; export { name };`);
  put('name.ts', `export const name = {};`);
  stays(put('query.ts', `import * as a from './kind.ts'; import * as b from './kind.ts?b';
    const c = await import('./kind.ts?' + 'c'), again = await import('./kind.ts?b');
    console.log(a.at, b.at, c.at, a.own === b.own, b.own === c.own, again.own === b.own, a.name === c.name);`));
});

test('import() of a package, a missing file or a file with a slip: all modules stay one of a kind, and the words are the same', () => {
  put('node_modules/box/package.json', '{"name":"box","main":"main.js"}');
  put('node_modules/box/main.js', `let n = 0; exports.next = () => ++n;`);
  put('shared.ts', `let n = 0; export const up = (): number => ++n;`);
  put('uses-box.ts', `import { next } from 'box'; import { up } from './shared.ts'; next(); up(); export const seen = (): number => up() * 10 + next();`);
  put('slip.ts', `import { nothing } from './shared.ts'; console.log('ran', nothing);`);
  const file = put('imports.ts', `
    import { up } from './shared.ts';
    up();
    console.log((await import('./uses-box.ts')).seen(), up(), (await import('box')).next(), (await import('./data.json', { with: { type: 'json' } })).default);
    for (const name of ['./missing.ts', 'no-such-package', './slip.ts']) {
      try { await import(name); } catch (e) { console.log(name, e.name, e.code, e.message); }
    }`);
  put('data.json', '{"n":3}');
  for (let i = 0; i < 2; i++) assert.match(same(file).ended?.why ?? '', /^import\(box\)$/);
  assert.match(String(same(file).stdout), /^32 4 3 \{ n: 3 \}\n/);
  stays(PROBE);
});

test('hooks that are set after the program has begun: an error, not an answer', () => {
  assert.ok(pool.ready(60_000));
  const file = put('late.ts', `import { registerHooks } from 'node:module'; if (Date.now() > 0) { registerHooks({}); }`);
  assert.throws(() => pool.run(file, [], { cwd: home, env }), Refused);
  stays(PROBE);
});

test('a warm process that is killed or takes too long: no exit code, and the next program runs', () => {
  assert.ok(pool.ready(60_000));
  const killed = pool.run(put('killed.ts', `import { execSync } from 'node:child_process'; execSync('kill -9 $PPID');`), [], { cwd: home, env });
  assert.deepEqual([killed.status, killed.ended?.why], [null, 'it was killed']);
  assert.ok(pool.ready(60_000));
  const slow = pool.run(put('slow.ts', `while (Date.now() > 0);`), [], { cwd: home, env, timeout: 200 });
  assert.deepEqual([slow.status, slow.ended?.why], [null, 'timeout']);
  stays(PROBE);
});

test('nobody free, and an environment that Node reads at its start: a real process, the same answer', () => {
  assert.ok(pool.ready(60_000));
  const inner = put('inner.ts', `
    import { runWarm } from ${JSON.stringify(join(import.meta.dirname, 'warm-spawn.ts'))};
    const said = runWarm(process.argv[2] ?? '', ${JSON.stringify(PROBE)}, []);
    console.log(said.how, said.status);`);
  const busy = pool.run(inner, [pool.folder], { cwd: home, env });
  assert.equal(String(busy.stdout), 'nobody free 0\n', 'the only one runs this very program');
  assert.ok(pool.ready(60_000));
  assert.equal(runWarm(pool.folder, PROBE, [], { cwd: home, env: { ...env, NODE_OPTIONS: '--no-warnings' } }).how, 'other environment');
  assert.equal(runWarm(pool.folder, PROBE, [], { cwd: home, env: { ...env, LANG: 'de_DE.UTF-8' } }).how, 'other environment');
  // Another process that knows the folder.
  const other = spawnSync(process.execPath, [inner, pool.folder], { cwd: home, env, encoding: 'utf8' });
  assert.equal(other.stdout, 'warm 0\n', other.stderr);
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
