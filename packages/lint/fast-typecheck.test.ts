import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { fakeBin, makeTmp, must, put, ROOT, runTs } from '../../test-support/harness.ts';
import { fastTypecheck, findCompilers, verifyParity, type CompilerKind, type TypecheckResult } from './index.ts';

const CONFIG = { compilerOptions: { target: 'es2023', module: 'nodenext', strict: true, types: [] }, include: ['src'] };
const RED = "import { one } from './one.js';\nexport const word: string = one;\n", GREEN = RED.replace(': string', ': number');
/** A project with this repository's own compilers, both of them real. */
function project(t: TestContext, two = GREEN) {
  const dir = makeTmp(t, 'fast-typecheck'), config = join(dir, 'tsconfig.json');
  put(dir, { 'tsconfig.json': CONFIG, 'package-lock.json': { lockfileVersion: 3 }, 'src/one.ts': 'export const one = 1;\n', 'src/two.ts': two });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return { dir, config, kept: () => readdirSync(join(dir, '.out/typecheck')) };
}
const names = (r: Pick<TypecheckResult, 'diagnostics'>): string[] => r.diagnostics.map((d) => `${d.file} ${d.code}`);

describe('fast-typecheck', { concurrency: 2 }, () => {
  test('the compilers here are found, Go first, each with its version', async () => {
    const all = await findCompilers(ROOT, { ...process.env, PATH: '/usr/bin:/bin' });
    assert.deepEqual(all.map((c) => c.kind), ['go', 'js']);
    for (const c of all) assert.equal(Number.parseInt(c.version, 10) >= 7, c.kind === 'go', c.version);
  });

  test('tsgo is taken from .bin and from PATH; one that does not say its version is a fault, and none at all is one', async (t) => {
    const dir = makeTmp(t, 'fast-typecheck-find'), path = join(dir, 'path'), env = { PATH: `${path}${delimiter}/usr/bin${delimiter}/bin` };
    put(dir, { 'tsconfig.json': CONFIG });
    await assert.rejects(fastTypecheck(join(dir, 'tsconfig.json'), { env }), /no TypeScript compiler from/);
    assert.equal((await verifyParity(join(dir, 'tsconfig.json'), { env })).state, 'not-measured');
    const onPath = fakeBin(path, 'tsgo', 'echo Version 7.0.0-dev.1');
    assert.deepEqual(await findCompilers(dir, env), [{ path: onPath, byNode: false, version: '7.0.0-dev.1', kind: 'go' }]);
    const near = fakeBin(join(dir, 'node_modules/.bin'), 'tsgo', 'echo Version 7.0.0-dev.2');
    mkdirSync(join(dir, 'a/b'), { recursive: true });
    assert.deepEqual((await findCompilers(join(dir, 'a/b'), env)).map((c) => c.path), [near, onPath], 'from a folder below, too');
    const half = await verifyParity(join(dir, 'tsconfig.json'), { env });
    assert.ok(half.state === 'not-measured');
    assert.match(half.reason, /no JavaScript compiler/);
    fakeBin(path, 'tsgo', 'exit 1');
    await assert.rejects(findCompilers(dir, env), /does not say its version/);
  });

  for (const kind of ['go', 'js'] satisfies CompilerKind[]) {
    test(`${kind}: the second check answers from what the first kept, and says the same`, async (t) => {
      const p = project(t, RED), run = () => fastTypecheck(p.config, { compiler: kind });
      const cold = await run(), file = must(cold.cache).file;
      assert.deepEqual([cold.ok, cold.compiler.kind, must(cold.cache).start, names(cold)], [false, kind, 'cold', ['src/two.ts TS2322']]);
      const warm = await run();
      assert.deepEqual([warm.ok, warm.cache, warm.diagnostics], [false, { start: 'warm', file }, cold.diagnostics]);
      t.diagnostic(`${kind} ${cold.compiler.version}: cold ${cold.durationMs.toFixed(0)} ms, warm ${warm.durationMs.toFixed(0)} ms`);
      // No clock: the kept error gets another number, and a check that reads it says that number.
      const text = readFileSync(file, 'utf8');
      assert.equal(text.split('"code":2322').length, 2);
      writeFileSync(file, text.replace('"code":2322', '"code":2399'));
      assert.deepEqual(names(await run()), ['src/two.ts TS2399'], 'it was read, not worked out again');
      // A file that changed is read anew, and what was kept of it is gone.
      put(p.dir, { 'src/two.ts': GREEN });
      assert.deepEqual([(await run()).exit, (await run()).exit], [0, 0]);
      put(p.dir, { 'src/one.ts': "export const one = 'x';\n" });
      assert.deepEqual(names(await run()), ['src/two.ts TS2322'], 'an error that another file brings is found');
      assert.deepEqual(readdirSync(dirname(file)), ['kept.tsbuildinfo'], 'no copy is left');
    });

    test(`${kind}: PLANTED: what is kept is damaged, and the error is found all the same`, async (t) => {
      const p = project(t), first = await fastTypecheck(p.config, { compiler: kind }), file = must(first.cache).file;
      assert.equal(first.ok, true);
      put(p.dir, { 'src/two.ts': RED });
      for (const bytes of ['', 'nonsense', '{}', readFileSync(file, 'utf8').slice(0, 300)]) {
        writeFileSync(file, bytes);
        assert.deepEqual(names(await fastTypecheck(p.config, { compiler: kind })), ['src/two.ts TS2322'], JSON.stringify(bytes.slice(0, 20)));
      }
    });
  }

  test('another tsconfig.json, one it extends, another lockfile and another compiler each start anew', async (t) => {
    const p = project(t, 'export const f = (x) => x;\n'), run = (compiler: CompilerKind = 'go') => fastTypecheck(p.config, { compiler });
    const starts: string[] = [], files = new Set<string>();
    const step = async (compiler?: CompilerKind) => {
      const r = await run(compiler), c = must(r.cache);
      starts.push(c.start);
      files.add(c.file);
      return r;
    };
    assert.deepEqual(names(await step()), ['src/two.ts TS7006']);
    await step();
    put(p.dir, { 'tsconfig.json': { ...CONFIG, compilerOptions: { ...CONFIG.compilerOptions, strict: false } } });
    assert.equal((await step()).ok, true, 'the answer is that of the new config');
    const extending = { extends: './base', ...CONFIG, compilerOptions: { module: 'nodenext', types: [] } };
    put(p.dir, { 'base.json': { compilerOptions: { strict: false } }, 'tsconfig.json': extending });
    assert.equal((await step()).ok, true);
    put(p.dir, { 'base.json': { compilerOptions: { strict: true } } });
    assert.equal((await step()).ok, false);
    put(p.dir, { 'package-lock.json': { lockfileVersion: 3, name: 'x' } });
    await step();
    await step('js');
    assert.deepEqual([starts, files.size, p.kept().length], [['cold', 'warm', 'cold', 'cold', 'cold', 'cold', 'cold'], 6, 6]);
    put(p.dir, { 'tsconfig.json': CONFIG, 'package-lock.json': { lockfileVersion: 3 } });
    assert.equal(must((await run()).cache).start, 'warm', 'the first config again finds what it left');
  });

  test('checks at once share a folder and none spoils another', async (t) => {
    const p = project(t, RED), [a, b, c] = await Promise.all([fastTypecheck(p.config), fastTypecheck(p.config), fastTypecheck(p.config)]);
    for (const r of [a, b, c]) assert.deepEqual(names(r), ['src/two.ts TS2322']);
    assert.deepEqual(readdirSync(dirname(must(a.cache).file)), ['kept.tsbuildinfo']);
    assert.equal(must((await fastTypecheck(p.config)).cache).start, 'warm');
  });

  test('the ceiling: JavaScript dies at it and that is no answer; for Go it is a wish, and is called one', async (t) => {
    const p = project(t, RED), small = join(p.dir, 'small');
    const js = await fastTypecheck(p.config, { compiler: 'js', memoryMb: 1500 }), go = await fastTypecheck(p.config, { compiler: 'go', memoryMb: 1500 });
    assert.deepEqual([js.memory, go.memory], [{ mb: 1500, by: '--max-old-space-size', hard: true }, { mb: 1500, by: 'GOMEMLIMIT', hard: false }]);
    await assert.rejects(fastTypecheck(p.config, { compiler: 'js', memoryMb: 12, cacheDir: small }), /broke off/);
    assert.ok(existsSync(small));
    assert.deepEqual(readdirSync(small, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsbuildinfo')), [], 'and it keeps nothing');
    await assert.rejects(fastTypecheck(p.config, { memoryMb: 0 }), /memoryMb is a whole number above 0/);
    const dir = makeTmp(t, 'fast-typecheck-env');
    put(dir, { 'tsconfig.json': CONFIG });
    fakeBin(join(dir, 'node_modules/.bin'), 'tsgo',
      '[ "$1" = --version ] && { echo Version 7.0.0; exit 0; }\necho "a.ts(1,1): error TS1: $GOMEMLIMIT"; exit 2');
    assert.match((await fastTypecheck(join(dir, 'tsconfig.json'), { env: { PATH: '/usr/bin:/bin' }, memoryMb: 64 })).output, /64MiB/);
  });

  test('PLANTED: a compiler that breaks, or says green and names an error, or red and names none, is no answer', async (t) => {
    const dir = makeTmp(t, 'fast-typecheck-broken'), config = join(dir, 'tsconfig.json'), env = { PATH: '/usr/bin:/bin' };
    put(dir, { 'tsconfig.json': CONFIG });
    for (const body of ['exit 3', 'exit 1', 'kill -9 $$', 'echo "a.ts(1,1): error TS2322: x"; exit 0']) {
      fakeBin(join(dir, 'node_modules/.bin'), 'tsgo', `[ "$1" = --version ] && { echo Version 7.0.0; exit 0; }\n${body}`);
      await assert.rejects(fastTypecheck(config, { env }), /broke off/, body);
    }
    await assert.rejects(fastTypecheck(join(dir, 'none.json'), { env }), /no .*none\.json/);
  });

  test('the command: 0 when green, 1 for type errors or two answers, 2 when nothing was checked', (t) => {
    const p = project(t, RED), run = (...args: string[]) => runTs('packages/lint/bin/siso-typecheck.ts', args, { cwd: p.dir });
    const red = run('--json');
    assert.equal(red.status, 1, red.stderr);
    assert.match(red.stdout, /^\{"ok":false,.*"start":"cold".*"code":"TS2322"/);
    assert.match(run().stdout, /error TS2322: .*\nFAIL typecheck: TypeScript 7\S* \(go\), warm, \d+ ms\n$/);
    const both = run('--parity');
    assert.deepEqual([both.status, /^same: 7\S* and 6\S*, exit 2 and 2\n$/.test(both.stdout)], [0, true], both.stdout + both.stderr);
    put(p.dir, { 'src/two.ts': GREEN });
    assert.deepEqual([run('--compiler', 'js', '--memory-mb', '1500').status, run('-p', 'none.json').status, run('--compiler', 'x').status], [0, 2, 2]);
  });

  test('both compilers say the same of a green project and of a planted error, and a difference is named', async (t) => {
    const green = await verifyParity(project(t).config);
    assert.ok(green.state === 'same', JSON.stringify(green));
    assert.deepEqual([green.go.exit, green.js.exit, green.go.cache], [0, 0, null]);
    const red = await verifyParity(project(t, `${RED}export const f = (x) => x;\nmissing();\n`).config);
    assert.ok(red.state === 'same', JSON.stringify(red));
    assert.deepEqual(names(red.go), ['src/two.ts TS2322', 'src/two.ts TS7006', 'src/two.ts TS2304']);
    assert.deepEqual([red.go.exit, red.js.exit], [2, 2]);

    // PLANTED: a tsgo that sees one error of two, and one that sees none.
    const p = makeTmp(t, 'fast-typecheck-differ'), config = join(p, 'tsconfig.json');
    put(p, { 'tsconfig.json': CONFIG, 'src/one.ts': 'export const one = 1;\n', 'src/two.ts': `${RED}missing();\n` });
    mkdirSync(join(p, 'node_modules'));
    symlinkSync(join(ROOT, 'node_modules/typescript'), join(p, 'node_modules/typescript'), 'dir');
    const lying = async (body: string) => {
      fakeBin(join(p, 'node_modules/.bin'), 'tsgo', `[ "$1" = --version ] && { echo Version 7.0.0; exit 0; }\n${body}`);
      const r = await verifyParity(config, { env: { PATH: '/usr/bin:/bin' } });
      assert.ok(r.state === 'different', r.state);
      return [r.onlyGo, r.onlyJs];
    };
    assert.deepEqual(await lying('echo "src/two.ts(2,14): error TS2322: x"; exit 2'), [[], ['src/two.ts TS2304']]);
    assert.deepEqual(await lying('exit 0'), [[], ['src/two.ts TS2304', 'src/two.ts TS2322']]);
    assert.deepEqual(await lying('echo "src/one.ts(1,1): error TS1: x"; exit 2'), [['src/one.ts TS1'], ['src/two.ts TS2304', 'src/two.ts TS2322']]);
  });
});
