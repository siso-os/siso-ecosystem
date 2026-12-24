// every-input must refuse a planted bug with the input that shows it, and be red on what it cannot read, on a claim it
// cannot settle in time and on nothing to prove. The proofs need the pinned tools: `node bin/siso.ts every-input --fetch`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import { contractFiles, everyInput, everyInputMain, fetchTools, pins, proveFile, toolsReady, type Pin } from './every-input.ts';

const repo = mkdtempSync(join(tmpdir(), 'every-input-'));
after(() => rmSync(repo, { recursive: true, force: true }));
before(() => assert.ok(toolsReady(), 'the pinned prover is not here: run `node bin/siso.ts every-input --fetch`'));

/** A function under a contract. The tags are data here, so this file holds no contract of its own. */
const under = (tags: readonly string[], code: string): string => ['/**', ...tags.map((t) => ` * @${t}`), ' */', code, ''].join('\n');
const put = (name: string, text: string): string => { writeFileSync(join(repo, name), text); return name; };

const HALF_UP = under(
  ['requires denominator > 0n && numerator >= 0n', 'ensures 2n * denominator * result <= 2n * numerator + denominator',
    'ensures 2n * numerator + denominator < 2n * denominator * (result + 1n)'],
  `export function halfUp(numerator: bigint, denominator: bigint): bigint {
  const q = numerator / denominator;
  return (numerator % denominator) * 2n >= denominator ? q + 1n : q;
}`);

test('a right rounding rule is proved; wrong at one amount in the trillions, it is refused with that amount', async () => {
  const [good] = await proveFile(repo, put('good.ts', HALF_UP));
  assert.deepEqual([good?.status, good?.name, good?.line], ['proved', 'halfUp', 6]);
  const planted = HALF_UP.replace('return (', 'return numerator === 7777777777775000n && denominator === 10000n ? q : (');
  const [bad] = await proveFile(repo, put('one.ts', planted));
  assert.equal(bad?.status, 'broken');
  assert.match(bad?.detail ?? '', /Counterexample numerator=7777777777775000n, denominator=10000n, result=777777777777n/);
});

test('NaN, the input nobody tries, is named', async () => {
  const [bad] = await proveFile(repo, put('nan.ts', under(['ensures result >= 1'],
    'export const width = (limit: number): number => Math.max(1, limit);')));
  assert.equal(bad?.status, 'broken');
  assert.match(bad?.detail ?? '', /limit=NaN/);
});

test('what the prover cannot read is red with its reason, and so is a named file with nothing to prove', async () => {
  put('regex.ts', under(['ensures result > 0'], 'export function r(x: string): number {\n  return /a/.test(x) ? 1 : 2;\n}'));
  put('plain.ts', 'export const one = 1;\n');
  put('stray.ts', `${under(['ensures result > 0'], '')}export const one = 1;\n`);
  const { verdicts } = await everyInput(repo, ['regex.ts', 'plain.ts', 'stray.ts', 'gone.ts']);
  assert.deepEqual(verdicts.map((v) => [v.file, v.status]),
    [['regex.ts', 'cannot-read'], ['plain.ts', 'cannot-read'], ['stray.ts', 'cannot-read'], ['gone.ts', 'cannot-read']]);
  assert.match(verdicts[0]?.detail ?? '', /Unsupported CallExpression/);
  assert.match(verdicts[1]?.detail ?? '', /nothing would be proved/);
});

test('out of time is red and says so, and the next function is still proved', async () => {
  const slow = under(['requires Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)', 'ensures result === a * (b * c)'],
    'export function slow(a: number, b: number, c: number): number {\n  return (a * b) * c;\n}');
  const next = under(['ensures result === x'], 'export const same = (x: boolean): boolean => x;');
  const got = await proveFile(repo, put('slow.ts', slow + next), 1500);
  assert.deepEqual(got.map((v) => [v.name, v.status]), [['slow', 'out-of-time'], ['same', 'proved']]);
  assert.match(got[0]?.detail ?? '', /no answer in 1500 ms/);
});

test('a proof is kept by content: the same file costs nothing, a changed constant it imports is proved again', async () => {
  put('limit.ts', 'export const LIMIT = 5;\n');
  put('uses.ts', `import { LIMIT } from './limit.ts';\n${under(['ensures result <= 5'], 'export const cap = (x: boolean): number => (x ? LIMIT : 0);')}`);
  assert.equal((await everyInput(repo, ['uses.ts'])).kept, 0);
  assert.equal((await everyInput(repo, ['uses.ts'])).kept, 1);
  put('limit.ts', 'export const LIMIT = 6;\n');
  const changed = await everyInput(repo, ['uses.ts']);
  assert.deepEqual([changed.kept, changed.verdicts[0]?.status], [0, 'broken']);
});

test('with no file named, every tracked file with a contract is taken, and the exit says whether all were proved', async (t) => {
  const own = mkdtempSync(join(tmpdir(), 'every-input-repo-'));
  t.after(() => rmSync(own, { recursive: true, force: true }));
  t.mock.method(process.stdout, 'write', () => true);
  assert.equal(spawnSync('git', ['init', '-q', own]).status, 0);
  writeFileSync(join(own, 'rule.ts'), under(['ensures result === x'], 'export const same = (x: boolean): boolean => x;'));
  writeFileSync(join(own, 'other.ts'), 'export const one = 1;\n');
  assert.equal(spawnSync('git', ['-C', own, 'add', '.']).status, 0);
  assert.deepEqual(contractFiles(own), ['rule.ts']);
  assert.equal(await everyInputMain([], own), 0);
  assert.equal(await everyInputMain(['other.ts'], own), 1);
});

test('a tool is taken only when its sha256 is the pinned one', () => {
  const src = join(repo, 'src-tools'), dir = join(repo, 'tools');
  for (const d of ['prover/top/src', 'parser/package', 'z3/top/bin']) mkdirSync(join(src, d), { recursive: true });
  writeFileSync(join(src, 'prover/top/src/parse.ts'), '');
  writeFileSync(join(src, 'parser/package/index.js'), '');
  for (const f of ['z3', 'libz3.dylib', 'libz3.so']) writeFileSync(join(src, 'z3/top/bin', f), f);
  assert.equal(spawnSync('tar', ['-czf', join(src, 'prover.tgz'), '-C', join(src, 'prover'), 'top']).status, 0);
  assert.equal(spawnSync('tar', ['-czf', join(src, 'parser.tgz'), '-C', join(src, 'parser'), 'package']).status, 0);
  assert.equal(spawnSync('zip', ['-qr', join(src, 'z3.zip'), 'top'], { cwd: join(src, 'z3') }).status, 0);
  const pin = (f: string): Pin => ({ url: pathToFileURL(join(src, f)).href, sha256: createHash('sha256').update(readFileSync(join(src, f))).digest('hex') });
  const from = { prover: pin('prover.tgz'), parser: pin('parser.tgz'), solver: pin('z3.zip') };
  assert.throws(() => fetchTools(dir, { ...from, solver: { ...from.solver, sha256: '0'.repeat(64) } }), /sha256 is .* pinned 0000/);
  assert.equal(existsSync(dir), false);
  fetchTools(dir, from);
  assert.ok(toolsReady(dir) && existsSync(join(dir, 'node_modules/ts-parser/index.js')));
  assert.throws(() => pins('plan9-mips'), /no pinned Z3 for plan9-mips/);
});
