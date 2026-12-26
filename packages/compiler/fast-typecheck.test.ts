import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { argumentsFor, caseOf, codesIn } from './cases.core.ts';
import { bloodyTsc, fastChecker, fastTypecheck, slowChecker, type Checked, type Checker } from './fast-typecheck.ts';

const box = mkdtempSync(join(tmpdir(), 'fast-typecheck-test-'));
after(() => { rmSync(box, { recursive: true, force: true }); });
const here = fileURLToPath(import.meta.url);
const slow = await slowChecker(here);
const fast = await fastChecker(here);

function project(name: string, files: Readonly<Record<string, string>>): string {
  const dir = join(box, name);
  for (const [path, text] of Object.entries({ 'tsconfig.json': '{ "compilerOptions": { "strict": true, "types": [] } }', ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const good = project('good', { 'a.ts': 'export const a: number = 1;\n' });
const bad = project('bad', { 'a.ts': "export const a: number = 'x';\n" });
const ERROR = "a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\n";
const NOTICED = "planted.ts(2,68): error TS2322: Type 'string' is not assignable to type 'number'.";

/** A checker that is a few lines of shell: what it says to the planted mistake, and what it says to the project. */
function pretend(name: string, toPlanted: string, toProject: string): Checker {
  const exe = join(box, name);
  writeFileSync(exe, `#!/bin/sh\ncase "$*" in *planted.ts*) ${toPlanted};; esac\n${toProject}\n`, { mode: 0o755 });
  return { name, exe, args: [] };
}
const sees = `echo "${NOTICED}"; exit 2`;
const real = pretend('real', sees, 'echo "asked: $*"; exit 1');

test('the measured checker is the one installed here, and it says what the compiler behind it says', async () => {
  assert.ok(typeof fast !== 'string', 'the measured checker is not installed');
  await assert.rejects(fastTypecheck({ cwd: good }), /^Error: no TypeScript 7 here/);
  for (const [cwd, code, output] of [[good, 0, ''], [bad, 2, ERROR]] as const) {
    assert.deepEqual(await fastTypecheck({ cwd, fast, slow: real }), { code, output, by: fast.name, why: null });
    assert.deepEqual(await fastTypecheck({ cwd, fast: 'told not to', slow }), { code, output, by: 'tsgo', why: 'told not to' });
  }
});

test('a checker that gives a reason to doubt it is not heard', async () => {
  const asked = { code: 1, output: 'asked: --noEmit --pretty false -p tsconfig.json\n', by: 'real' };
  const doubt = async (fake: Checker | string, patience = 60_000): Promise<Checked> => fastTypecheck({ cwd: bad, fast: fake, slow: real, patience });
  for (const [fake, why] of [
    ['tsc-rs is 0.8.0, and only 0.9.0 was measured', 'tsc-rs is 0.8.0, and only 0.9.0 was measured'],
    [pretend('blind', 'exit 0', 'exit 0'), 'it did not notice a planted mistake'],
    [pretend('vague', 'echo "error TS2322"; exit 2', 'exit 0'), 'it did not notice a planted mistake'],
    [{ name: 'gone', exe: join(box, 'nowhere'), args: [] }, 'it was stopped before it answered'],
    [pretend('talks', sees, 'echo "warning"; exit 0'), 'it says all is well and yet has something to say'],
    [pretend('panics', sees, 'echo "thread main panicked"; exit 101'), 'it ended with 101'],
    [pretend('mute', sees, 'exit 2'), 'it ended with 2 and named no error'],
    [pretend('killed', sees, 'kill -9 $$'), 'it was stopped before it answered'],
  ] as const) assert.deepEqual(await doubt(fake), { ...asked, why });
  // A program that is not there leaves no clock running, or Node would wait for it.
  const clocks = (): number => process.getActiveResourcesInfo().filter((each) => each === 'Timeout').length;
  const before = clocks();
  await doubt({ name: 'gone', exe: join(box, 'nowhere'), args: [] });
  assert.equal(clocks(), before);
  // It must answer in time as well: here it never does.
  assert.equal((await doubt(pretend('sleeps', sees, 'exec sleep 600'), 2000)).why, 'it was stopped before it answered');
  // What it is told in the environment does not reach it.
  process.env['TSRS_FAST'] = '1';
  assert.deepEqual(await doubt(pretend('env', sees, 'test -z "$TSRS_FAST" && exit 0; exit 3')), { code: 0, output: '', by: 'env', why: null });
  delete process.env['TSRS_FAST'];
  // A download is heard only if it is the file that was measured.
  const other = pretend('other', sees, 'exit 0').exe;
  assert.equal(bloodyTsc(other), `${other} is not the bloody-tsc 0.2.2 that was measured`);
  assert.equal(bloodyTsc(join(box, 'nowhere')), `there is no ${join(box, 'nowhere')}`);
  await assert.rejects(fastTypecheck({ cwd: bad, fast: 'no', slow: pretend('dies', sees, 'kill -9 $$') }), /dies did not finish/);
});

test('what the measured checker learnt is kept for each project, in a file no other checker is given', async () => {
  assert.ok(typeof fast !== 'string' && fast.keeps === 'tsc-rs');
  const says = { ...pretend('says', sees, 'echo "error TS1: $*"; exit 1'), keeps: 'tsc-rs' };
  const plain = '--noEmit --pretty false -p';
  const told = async (given: Partial<Parameters<typeof fastTypecheck>[0]>): Promise<string> =>
    (await fastTypecheck({ cwd: good, fast: says, slow: real, ...given })).output.trim();
  const kept = (name: string): string => ` --incremental --tsBuildInfoFile .out/tsc-rs/${name}.tsbuildinfo`;
  assert.equal(await told({}), `error TS1: ${plain} tsconfig.json${kept('tsconfig.json')}`);
  assert.equal(await told({ project: './web/tsconfig.json' }), `error TS1: ${plain} ./web/tsconfig.json${kept('web%2Ftsconfig.json')}`);
  assert.equal(await told({ incremental: false }), `error TS1: ${plain} tsconfig.json`);
  // The one behind it, and a port whose notes were never measured, are not told to keep any.
  assert.equal(await told({ fast: 'no' }), `asked: ${plain} tsconfig.json`);
  assert.equal(await told({ fast: { name: 'other', exe: says.exe, args: [] } }), `error TS1: ${plain} tsconfig.json`);
});

test('the command keeps what was learnt unless it is told not to', () => {
  const { exe } = pretend('command', sees, 'echo "error TS1: $*"; exit 1');
  const cwd = project('command-line', {
    'node_modules/tsc-rs/package.json': '{ "type": "module", "version": "0.9.0" }',
    'node_modules/tsc-rs/lib/getExePath.js': `export default () => ${JSON.stringify(exe)};\n`,
  });
  const command = (...args: readonly string[]): string =>
    spawnSync(process.execPath, [fileURLToPath(new URL('bin/fast-typecheck.ts', import.meta.url)), ...args], { cwd, encoding: 'utf8' }).stdout.trim();
  const plain = 'error TS1: --noEmit --pretty false -p tsconfig.json';
  assert.equal(command(), `${plain} --incremental --tsBuildInfoFile .out/tsc-rs/tsconfig.json.tsbuildinfo`);
  assert.equal(command('--no-incremental'), plain);
});

test('a mistake is found, found again and gone again when the checker starts from what it learnt', async () => {
  assert.ok(typeof fast !== 'string');
  const cwd = project('kept', { 'a.ts': 'export const a: number = 1;\n', 'b.ts': "import { a } from './a.ts';\nexport const b: number = a;\n",
    'tsconfig.json': '{ "compilerOptions": { "strict": true, "types": [], "module": "nodenext", "noEmit": true, "allowImportingTsExtensions": true } }' });
  const notes = join(cwd, '.out/tsc-rs/tsconfig.json.tsbuildinfo');
  const ask = async (incremental = true): Promise<Checked> => fastTypecheck({ cwd, fast, slow: real, incremental });
  const fine = { code: 0, output: '', by: fast.name, why: null };
  const inB = { ...fine, code: 2, output: "b.ts(2,14): error TS2322: Type 'string' is not assignable to type 'number'.\n" };
  assert.deepEqual(await ask(false), fine);
  assert.equal(existsSync(notes), false);
  assert.deepEqual(await ask(), fine);
  assert.equal(existsSync(notes), true);
  // The mistake shows in a file that was not touched.
  writeFileSync(join(cwd, 'a.ts'), "export const a: string = 'x';\n");
  for (const _ of [1, 2]) assert.deepEqual(await ask(), inB);
  writeFileSync(notes, readFileSync(notes, 'utf8').slice(0, 200));
  assert.deepEqual(await ask(), inB);
  writeFileSync(join(cwd, 'a.ts'), 'export const a: number = 2;\n');
  assert.deepEqual(await ask(), fine);
  // Notes it cannot write are its own trouble, not a mistake in the project.
  chmodSync(notes, 0o444);
  writeFileSync(join(cwd, 'a.ts'), 'export const a: number = 3 + 1;\nexport const more = a;\n');
  assert.equal((await ask()).why, 'it could not write its build info');
});

test('the hard cases: each is what it says it is, for the measured checker and for the one behind it', async () => {
  const cases = new URL('fixtures/types/', import.meta.url);
  const names = readdirSync(cases).toSorted();
  assert.equal(names.length, 34);
  assert.ok(names.every((name) => /^\d\d-[\w-]+\.tsx?\.txt$/.test(name)));
  // All of them are asked about on every run of compiler-bench.yml. Here a few, so that the repo's own two compilers are seen to agree.
  for (const name of ['01-generic-inference.ts', '20-overloads.ts', '27-deep-recursion.ts', '31-paths-and-json.ts', '32-no-errors.ts']) {
    const found = caseOf(name, readFileSync(new URL(`${name}.txt`, cases), 'utf8'));
    const { flags } = argumentsFor(found);
    const files = Object.fromEntries(found.files.map(({ path, text }) => [path, text]));
    const lib = { compilerOptions: { strict: true, types: [], ...Object.fromEntries([...flags].filter(([key]) => key !== 'project')) } };
    const cwd = project(name, { ...(flags.has('project') ? {} : { 'tsconfig.json': JSON.stringify(lib) }), ...files });
    const [one, other] = [await fastTypecheck({ cwd, fast, slow: real }), await fastTypecheck({ cwd, fast: 'no', slow })];
    assert.deepEqual({ name, by: one.by, codes: codesIn(one.output), output: one.output, code: one.code },
      { name, by: 'tsc-rs 0.9.0', codes: [...found.expect ?? []].toSorted(), output: other.output, code: other.code });
  }
});
