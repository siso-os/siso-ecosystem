// every-input must refuse a planted bug with the input that shows it, and be red on what it cannot read, on a claim it
// cannot settle in time and on nothing to prove. The proofs need the pinned tools: `node bin/siso.ts every-input --fetch`.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { mapBounded } from '../contract/contract.api.ts';
import { contractFiles, everyInput, everyInputMain, fetchTools, keepProofs, pins, proveFile, toolsDir, toolsReady, type Pin } from './every-input.ts';

const ROOT = resolve(import.meta.dirname, '../..');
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
  assert.ok((good?.ms ?? -1) >= 0 && (good?.ms ?? 0) < 60_000);
  const planted = HALF_UP.replace('return (', 'return numerator === 7777777777775000n && denominator === 10000n ? q : (');
  const [bad] = await proveFile(repo, put('one.ts', planted));
  assert.equal(bad?.status, 'broken');
  assert.ok(bad?.detail.startsWith('one.ts:4 halfUp Refuted'), bad?.detail);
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
  assert.ok((got[0]?.ms ?? 0) >= 1400 && (got[0]?.ms ?? 0) < 60_000);
  const { verdicts } = await everyInput(repo, ['slow.ts'], 1500);
  assert.deepEqual(verdicts.map((v) => v.status), ['out-of-time', 'proved']);
});

test('out of time also ends the solver the prover started, and starting up is not counted', async (t) => {
  const stuck = join(repo, 'stuck'), pidFile = join(repo, 'solver.pid');
  mkdirSync(join(stuck, 'src'), { recursive: true });
  writeFileSync(join(stuck, 'src/parse.ts'), `import { setTimeout as sleep } from 'node:timers/promises';
await sleep(600);
export const parse = () => [{ name: 'stuck', line: 1 }];\n`);
  writeFileSync(join(stuck, 'src/check.ts'), `import { spawnSync } from 'node:child_process';
export const check = () => spawnSync('/bin/sh', ['-c', 'echo $$ > ${pidFile}; exec /bin/sleep 60']);\n`);
  const got = await proveFile(repo, put('any.ts', HALF_UP), 500, stuck);
  assert.deepEqual(got.map((v) => [v.name, v.status]), [['stuck', 'out-of-time']]);
  const pid = Number(readFileSync(pidFile, 'utf8')), alive = (): boolean => { try { return process.kill(pid, 0); } catch { return false; } };
  t.after(() => { if (alive()) process.kill(pid, 'SIGKILL'); });
  for (let i = 0; i < 100 && alive(); i++) await sleep(20);
  assert.equal(alive(), false, 'the solver is still running');
});

test('a prover or a solver that is not there proves nothing', async () => {
  const rule = put('same.ts', under(['ensures result === x'], 'export const same = (x: boolean): boolean => x;'));
  const empty = join(repo, 'no-prover');
  const [gone] = await proveFile(repo, rule, 20_000, empty);
  assert.equal(gone?.status, 'cannot-read');
  assert.match(gone?.detail ?? '', /^the prover stopped \(exit 1\): [^]*parse\.ts/);
  const unsolved = join(repo, 'no-solver');
  mkdirSync(unsolved);
  for (const d of ['src', 'node_modules']) symlinkSync(join(toolsDir(), d), join(unsolved, d));
  const [none] = await proveFile(repo, rule, 20_000, unsolved);
  assert.deepEqual([none?.status, none?.name], ['cannot-read', 'same']);
  assert.match(none?.detail ?? '', /Z3 unavailable/);
});

test("the prover is a stranger's code: it is not handed this process's environment, where the secrets are", async (t) => {
  process.env['PLANTED_TOKEN'] = 'planted';
  t.after(() => { delete process.env['PLANTED_TOKEN']; });
  const nosy = join(repo, 'nosy');
  mkdirSync(join(nosy, 'src'), { recursive: true });
  writeFileSync(join(nosy, 'src/check.ts'), 'export const check = 0;\n');
  writeFileSync(join(nosy, 'src/parse.ts'), 'export const parse = () => { throw new Error(Object.keys(process.env).join()); };\n');
  const [seen] = await proveFile(repo, put('any.ts', HALF_UP), 20_000, nosy);
  assert.match(seen?.detail ?? '', /\bZ3\b/);
  assert.doesNotMatch(seen?.detail ?? '', /PLANTED_TOKEN|\bHOME\b|\bPATH\b/);
});

test('a proof is kept by content: the same file costs nothing, a changed constant it imports is proved again', async () => {
  put('limit.ts', 'export const LIMIT = 5;\n');
  put('uses.ts', `import { LIMIT } from './limit.ts';\n${under(['ensures result <= 5'], 'export const cap = (x: boolean): number => (x ? LIMIT : 0);')}`);
  assert.equal((await everyInput(repo, ['uses.ts'])).kept, 0);
  assert.equal((await everyInput(repo, ['uses.ts'])).kept, 1);
  assert.ok(existsSync(join(repo, '.out', 'every-input.json')));
  put('limit.ts', 'export const LIMIT = 6;\n');
  const changed = await everyInput(repo, ['uses.ts']);
  assert.deepEqual([changed.kept, changed.verdicts[0]?.status], [0, 'broken']);
});

test('planted: a kept file torn half way costs its proofs again, once; two runs at once both keep theirs', async () => {
  const cache = join(repo, '.out', 'every-input.json');
  const same = (name: string): string => put(`${name}.ts`, under(['ensures result === x'], `export const ${name} = (x: boolean): boolean => x;`));
  const files = [same('left'), same('right')];
  await everyInput(repo, files);
  for (const damaged of [readFileSync(cache, 'utf8').slice(0, 90), 'null', '']) {
    writeFileSync(cache, damaged);
    const both = await mapBounded(files, files.length, (f) => everyInput(repo, [f]));
    assert.deepEqual(both.map((r) => [r.kept, r.verdicts[0]?.status]), [[0, 'proved'], [0, 'proved']]);
    const written = statSync(cache).ino;
    assert.equal((await everyInput(repo, files)).kept, 2);
    assert.equal(statSync(cache).ino, written, 'nothing new was proved, so nothing is written');
  }
  rmSync(cache);
  mkdirSync(cache); // what cannot be read at all is said, not taken for empty
  await assert.rejects(everyInput(repo, files), /EISDIR.* read/);
  rmSync(cache, { recursive: true });
});

test('four processes that keep proofs at the same moment lose none, and nobody ever reads half a file', async () => {
  const cache = join(repo, 'race', 'every-input.json'), each = 25;
  keepProofs(cache, { first: [] });
  const code = `const { keepProofs } = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'packages/formal/every-input.ts')).href)});
    for (let i = 0; i < ${each}; i++) keepProofs(${JSON.stringify(cache)}, { [process.argv[1] + i]: [] });`;
  const ends = await Promise.all(['a', 'b', 'c', 'd'].map(async (who) => {
    const [status] = await once(spawn(process.execPath, ['--input-type=module', '-e', code, who], { stdio: 'inherit' }), 'exit') as [number];
    return status;
  }));
  assert.deepEqual(ends, [0, 0, 0, 0]);
  assert.equal(Object.keys(Object(JSON.parse(readFileSync(cache, 'utf8')))).length, 4 * each + 1);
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
  const cli = spawnSync(process.execPath, [join(ROOT, 'bin/siso.ts'), 'every-input'], { cwd: own, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^proved {2}rule\.ts:4 {2}same {2}\d+ ms\nevery-input: 1 proved, 0 not, 1 unchanged, \d+ ms\n$/);
});

test('--fetch alone only fetches; a tree that cannot be listed is exit 2, never a pass', (t) => {
  const bare = mkdtempSync(join(tmpdir(), 'every-input-bare-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  const child = join(ROOT, 'packages/formal/every-input.ts');
  const run = (...args: string[]) => spawnSync(process.execPath, [child, ...args], { cwd: bare, encoding: 'utf8' });
  assert.equal(run('--fetch').status, 0);
  const lost = run();
  assert.equal(lost.status, 2);
  assert.match(lost.stderr, /^every-input: git grep failed/);
});

test("the verify step proves Bedrock's own rules", () => {
  const kept = join(ROOT, '.out', 'every-input.json');
  rmSync(kept, { force: true });
  const args = [join(ROOT, 'bin/siso-check.ts'), '--only', 'every-input', '--repo', ROOT, '--no-cache'];
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(readFileSync(kept, 'utf8'), /"name":"mayApply"[^}]*"status":"proved"/);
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
  accessSync(join(dir, 'z3'), constants.X_OK);
  assert.equal(existsSync(join(dir, 'prover.tgz')), false);
  const half = join(repo, 'half');
  mkdirSync(half);
  writeFileSync(join(half, 'z3'), '');
  assert.equal(toolsReady(half), false);
  assert.throws(() => fetchTools(half, from), /ENOTEMPTY|EEXIST/);
  for (const host of ['darwin-arm64', 'linux-x64', 'linux-arm64']) {
    const real = pins(host);
    for (const p of [real.prover, real.parser, real.solver]) assert.match(p.sha256, /^[0-9a-f]{64}$/);
    assert.match(real.solver.url, /\/z3-4\.15\.4-(arm64|x64)-(osx|glibc)-[\d.]+\.zip$/);
    assert.match(`${real.prover.url} ${real.parser.url}`, /ts-prove\/archive\/[0-9a-f]{40}\.tar\.gz .*typescript-5\.9\.3\.tgz$/);
  }
  assert.throws(() => pins('plan9-mips'), /no pinned Z3 for plan9-mips/);
});
