// SPDX-License-Identifier: MIT
// Catches: a test running other code than Node would (a stale, cut-short or wrongly stripped file), a stack trace or a syntax
// error that reads differently with strip-cache.ts, a second process stripping a file the first one kept, or a planted mistake
// that is red for its types.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { buildSchemataPatch, schemataEnv } from '../truth/index.ts';
import { childEnv, startFast, startFlags } from './exec.ts';
import { stripOnceFlag } from './strip-cache.ts';

const self = join(import.meta.dirname, 'strip-cache.ts');
const flag = stripOnceFlag(self);
const old = Number(process.versions.node.split('.')[0]) < 24;
const dir = mkdtempSync(join(tmpdir(), 'strip-cache-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });
writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
const put = (name: string, source: string): void => { writeFileSync(join(dir, name), source); };
let caches = 0;
const cache = (): string => { const path = join(dir, `cache-${++caches}`); mkdirSync(path); return path; };
const kept = (at: string): string[] => {
  const folder = join(at, `stripped-${process.version}`);
  return readdirSync(folder).map((name) => join(folder, name));
};
interface Run { readonly status: number | null; readonly stdout: string; readonly stderr: string }

/** One node run in `dir`: with the preload when `at` (its cache folder) is given, else as Node alone. */
function node(file: string, at?: string, ...flags: string[]): Run {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ['NODE_OPTIONS', 'NODE_COMPILE_CACHE', 'NODE_TEST_CONTEXT']) delete env[name];
  if (at !== undefined) Object.assign(env, { NODE_OPTIONS: flag, NODE_COMPILE_CACHE: at });
  const { status, stdout, stderr } = spawnSync(process.execPath, [...flags, file], { cwd: dir, encoding: 'utf8', env });
  return { status, stdout, stderr };
}
/** The same run three ways: Node alone, first with an empty cache, then from it. All must agree. */
function same(file: string, ...flags: string[]): Run & { readonly at: string } {
  const at = cache();
  const plain = node(file, undefined, ...flags);
  assert.deepEqual(node(file, at, ...flags), plain, 'the run that fills the cache');
  assert.deepEqual(node(file, at, ...flags), plain, 'the run that reads it');
  return { ...plain, at };
}

put('shape.ts', `import type { Stats } from 'node:fs'
export interface Shape<T extends object = {}> { of: T; stats?: Stats }
export const named = <T,>(of: T, é = '🎥' as string): string => \`\${é} \${JSON.stringify(of satisfies unknown)}\`
export class Room { #live: boolean = true; get live(): boolean { return this.#live } }
export function fails(this: void, why?: string): never { throw new Error(why ?? 'planted') }
`);

test('a file runs as it does under Node alone, and the second process takes it from the cache', () => {
  put('main.ts', "import { Room, named, type Shape } from './shape.ts'\nconst s: Shape<{ a: number }> = { of: { a: 1 } }\n"
    + 'console.log(named(s.of), new Room().live, import.meta.filename)\n');
  const { stdout, stderr, at } = same('main.ts');
  assert.match(stdout, /^🎥 {"a":1} true .*main\.ts\n$/);
  assert.equal(stderr, '', 'no warning of its own');
  assert.equal(kept(at).length, 2, 'both files are kept');
  for (const file of kept(at)) writeFileSync(file, readFileSync(file, 'utf8').replace('🎥', '🎬'));
  assert.match(node('main.ts', at).stdout, /^🎬/, 'read from the cache, not stripped again');
});

test('a mistake planted from memory runs as TypeScript, so only what it does can make a test red', () => {
  put('charge.ts', 'export const charge = (amount: number): number => amount\n');
  put('pays.ts', "import { charge } from './charge.ts'\nconst paid: number = charge(5)\nconsole.log(paid)\n");
  const patch = join(dir, 'patch.json'), hit = join(dir, 'hit'), planted = 'export const charge = (amount: number): number => amount + 1\n';
  writeFileSync(patch, JSON.stringify(buildSchemataPatch(join(dir, 'charge.ts'), planted, hit)));
  const env = schemataEnv({ ...process.env, NODE_OPTIONS: flag, NODE_COMPILE_CACHE: cache() }, patch);
  const { status, stdout, stderr } = spawnSync(process.execPath, ['pays.ts'], { cwd: dir, encoding: 'utf8', env });
  assert.deepEqual([status, stdout, stderr.includes('SyntaxError')], [0, '6\n', false], stderr);
  assert.equal(readFileSync(hit, 'utf8'), '1', 'the planted source was the one that ran');
});

test('a warning the program gives itself is still shown, in the run that strips', () => {
  put('warns.ts', "const said: string = 'planted warning'\nprocess.emitWarning(said)\n");
  const { status, stderr } = node('warns.ts', cache());
  assert.equal(status, 0);
  assert.match(stderr, /Warning: planted warning/);
  assert.doesNotMatch(stderr, /ExperimentalWarning/);
});

test('a module a test replaced stays replaced', () => {
  put('mocks.mjs', "import { mock } from 'node:test'\nmock.module('./shape.ts', { namedExports: { named: () => 'the stand-in' } })\n"
    + "const { named } = await import('./shape.ts')\nconsole.log(named(1))\n");
  assert.equal(same('mocks.mjs', '--no-warnings', '--experimental-test-module-mocks').stdout, 'the stand-in\n');
});

test('a stack trace names the same file, line and column', () => {
  put('throws.ts', "import { fails } from './shape.ts'\ntype Unused = { a: string }\n\nfails('from line four' as string)\n");
  const { status, stderr } = same('throws.ts');
  assert.equal(status, 1);
  assert.match(stderr, /at fails \(.*shape\.ts:5:\d+\)\n.*throws\.ts:4:1/);
});

test('a changed file is stripped again, and a kept file cut short is not used', () => {
  const at = cache();
  put('moves.ts', 'const a: number = 1\nconsole.log(a)\n');
  assert.equal(node('moves.ts', at).stdout, '1\n');
  put('moves.ts', 'const a: number = 2\nconsole.log(a)\n');
  assert.equal(node('moves.ts', at).stdout, '2\n');
  for (const file of kept(at)) writeFileSync(file, readFileSync(file, 'utf8').slice(0, 20));
  assert.equal(node('moves.ts', at).stdout, '2\n');
});

test('what Node cannot strip fails as it does under Node alone, and nothing is kept of it', () => {
  put('enum.ts', 'enum Colour { Red }\nconsole.log(Colour.Red)\n');
  const { status, stderr, at } = same('enum.ts');
  assert.equal(status, 1);
  assert.match(stderr, /ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
  assert.throws(() => kept(at), /ENOENT/);
});

test('a cache folder that cannot be written costs a strip, not the run', () => {
  put('plain.ts', 'const a: number = 3\nconsole.log(a)\n');
  assert.equal(node('plain.ts', '/dev/null/none').stdout, '3\n');
});

test('every test process on Node 22 starts with it, once, and the file prints the same flag for any other repository', () => {
  const options = childEnv(childEnv({}))['NODE_OPTIONS'] ?? '';
  assert.equal(options.split(flag).length - 1, old ? 1 : 0);
  assert.ok(startFlags(22).endsWith(` ${flag}`), startFlags(22));
  assert.equal(startFlags(24), '', 'Node 24 keeps the stripped text itself');
  assert.deepEqual(node(self), { status: 0, stdout: `${flag}\n`, stderr: '' });
});

test('start flags go in once, after the caller\'s own options, and none leave the environment as it was', () => {
  const after = (own: string | undefined, flags: string): string | undefined => {
    const env: NodeJS.ProcessEnv = own === undefined ? {} : { NODE_OPTIONS: own };
    startFast(env, flags);
    return env['NODE_OPTIONS'];
  };
  assert.equal(after(undefined, '--a --b'), '--a --b');
  assert.equal(after('--own', '--a --b'), '--own --a --b');
  assert.equal(after('--own --a --b', '--a --b'), '--own --a --b');
  assert.deepEqual([after(undefined, ''), after('--own', '')], [undefined, '--own']);
  assert.equal(childEnv({ NODE_OPTIONS: '--own' }, '--fast')['NODE_OPTIONS'], '--own --fast');
});
