// The race between the type checkers, run whole, with a few lines of shell (fixtures/bench) for each of them. What they answer is written in the
// files they are asked about, so every way they can differ is here, and what is printed about it is known beforehand.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ask } from './bench/checkers.ts';

const box = realpathSync(mkdtempSync(join(tmpdir(), 'types-race-test-')));
after(() => { rmSync(box, { recursive: true, force: true }); });
const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const RACE = at('./bin/types-race.ts');
const FAST = at('./bin/fast-typecheck.ts');

function write(path: string, text: string): string {
  mkdirSync(dirname(join(box, path)), { recursive: true });
  writeFileSync(join(box, path), text);
  return join(box, path);
}
function program(from: string, path: string): string {
  const to = write(path, '');
  copyFileSync(at(`fixtures/bench/${from}`), to);
  chmodSync(to, 0o755);
  return to;
}
for (const [name, folder] of [['@typescript/native', 'tsgo'], ['@typescript/next', 'next'], ['tsc-rs', 'tsc-rs'], ['tsrs', 'tsrs']] as const) {
  const exe = program('checker.sh', `programs/${folder}/tsc`);
  write(`node_modules/${name}/package.json`, '{ "type": "module", "version": "0.9.0" }');
  write(`node_modules/${name}/lib/getExePath.js`, `export default () => ${JSON.stringify(exe)};\n`);
}
const bloody = program('checker.sh', 'programs/bloody/tsc');
const time = program('time.sh', 'time');

interface Ran { readonly code: unknown; readonly out: string; readonly err: string }
function run(bin: string, args: readonly string[], cwd = box): Promise<Ran> {
  return new Promise((done) => {
    const TMPDIR = mkdtempSync(join(box, 'tmp-'));
    const NODE_OPTIONS = `${process.env['NODE_OPTIONS'] ?? ''} --require ${JSON.stringify(at('fixtures/bench/preload.cjs'))}`;
    const env = { ...process.env, NODE_OPTIONS, TMPDIR, COMPILER_STAND_INS: join(box, 'node_modules'), COMPILER_CLOCK: '1' };
    execFile(process.execPath, [bin, ...args], { env, cwd }, (error, out, err) => {
      assert.deepEqual(readdirSync(TMPDIR), [], 'nothing is left behind');
      done({ code: error === null ? 0 : error.code, out, err });
    });
  });
}

const ALL = 'tsgo, next, tsc-rs, tsc-rs-fast, tsrs, tsrs-fast, bloody';
const ONE = 'a.ts(1,1): error TS1: one';
const TWO = 'a.ts(2,1): error TS2: two';
const CASES: Readonly<Record<string, string>> = {
  'compiler/crash.ts': '// tsgo: panic: out of luck\n',
  'compiler/fine.ts': 'let a;\n',
  'compiler/green.ts': `// tsgo, next, tsc-rs-fast, tsrs, tsrs-fast, bloody: ${ONE}\n`,
  'compiler/later.ts': `// tsgo, tsrs, tsrs-fast, bloody: ${ONE}\n// next, tsc-rs, tsc-rs-fast: ${TWO}\n`,
  'compiler/lib.ts': '// tsgo, next, tsrs, tsrs-fast, bloody: bundled:///libs/lib.dom.d.ts(1,1): error TS3: x\n'
    + '// tsc-rs, tsc-rs-fast: ../node_modules/@tsc-rs/linux-x64/lib/lib.dom.d.ts(1,1): error TS3: x\n',
  'compiler/mind.ts': `// tsgo counts\n// next, tsc-rs, tsc-rs-fast, tsrs, tsrs-fast: a.ts(1,1): error TS7: 1\n// bloody: ${TWO}\n`,
  'compiler/notes.md': 'not a case\n',
  'compiler/only.js.ts': '// @filename: a.js\nlet a;\n',
  'conformance/deep/options.ts': `// @fooBar: 1\n// @gone: 1\n// @strict: true\n// ${ALL}: ${ONE}\n`,
  'conformance/deep/order.tsx': `// tsgo, next, tsc-rs, tsc-rs-fast, tsrs-fast, bloody: ${ONE}\n// ${ALL}: ${TWO}\n// tsrs: ${ONE}\n`,
  'conformance/project.ts': `// @filename: tsconfig.json\n{}\n// @filename: a.ts\n// ${ALL}: ${ONE}\n`,
  'conformance/red.ts': `// tsrs-fast: ${ONE}\n`,
  'conformance/stopped.ts': `// ${ALL}: ${ONE}\n// bloody ends: 101\n`,
};
for (const [path, text] of Object.entries(CASES)) write(`typescript/tests/cases/${path}`, text);

const repo = join(box, 'repo');
write('repo/tsconfig.json', '{}\n');
write('repo/a.ts', 'export interface Row {\n  readonly id: string;\n  readonly n: number;\n}\nexport function name(row: Row): string {\n  return row.id;\n}\n');
write('repo/b.ts', 'export const b = 1;\n');
write('repo/node_modules/x/index.d.ts', '');
write('repo/.gitignore', 'node_modules\n');
for (const line of ['init -q', 'add .', '-c user.name=a -c user.email=a@example.com -c commit.gpgsign=false commit -qm one']) {
  execFileSync('git', ['-C', repo, ...line.split(' ')]);
}

write('bad/a.ts', `// tsgo: ${ONE}\n`);
const typescript = ['--typescript', join(box, 'typescript')];
const [parity, half, race, wrong, checked, broken] = await Promise.all([
  run(RACE, ['parity', ...typescript, '--bloody', bloody]),
  run(RACE, ['parity', ...typescript, '--shard', '2/2', '--show', '1']),
  run(RACE, ['repo', repo, '--rounds', '2', '--planted', '12', '--show', '4', '--bloody', bloody, '--time', time]),
  run(RACE, ['repo']),
  run(FAST, [], repo),
  run(FAST, ['-p', 'other.json', '--bloody', bloody], join(box, 'bad')),
]);

/** What it prints, kept beside the stand-ins and read by a person before it was. */
const printed = (name: string): string => readFileSync(at(`fixtures/bench/${name}.txt`), 'utf8');
/** Cases are asked about side by side, so which is told first is chance. */
const inAnyOrder = (text: string): readonly string[] => text.split('\n').toSorted();

test('every way a checker can differ from the referee is told apart, and a case that is not what it was written for is a failure', () => {
  assert.deepEqual(inAnyOrder(parity.out), inAnyOrder(printed('types-parity')));
  assert.deepEqual({ code: parity.code, err: parity.err }, { code: 1, err: '' });
});

test('a shard asks about its own part, and leaves our own cases to the first', () => {
  assert.deepEqual(inAnyOrder(half.out), inAnyOrder(printed('types-parity-half')));
  assert.deepEqual({ code: half.code, err: half.err }, { code: 0, err: '' });
});

test('in a repo everybody takes turns, and then each planted mistake is asked about and taken away again', () => {
  assert.equal(race.out, printed('types-repo'));
  assert.deepEqual({ code: race.code, err: race.err }, { code: 0, err: '' });
});

test('it says what it can be asked, and leaves nothing behind when it is asked something else', () => {
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /Error: say parity, or repo <dir>/);
});

test('the command says who checked, and why when it was not the fast one', () => {
  assert.deepEqual(checked, { code: 0, out: '', err: 'checked by tsc-rs 0.9.0\n' });
  assert.equal(broken.err, `checked by tsgo, because of the fast one: ${bloody} is not the bloody-tsc 0.2.2 that was measured\n`);
  assert.deepEqual([broken.code, broken.out], [2, `${ONE}\n`]);
});

test('a checker is asked with its own words last, all it says is kept, and a crash is not an answer', async () => {
  const shell = (code: string): Promise<unknown> => ask({ name: 'sh', exe: '/bin/sh', args: ['last'] }, ['-c', code, 'sh', 'first'], box);
  assert.deepEqual(await shell('echo "$1 $2"; pwd -P; echo "to stderr" >&2; exit 3'), { code: 3, text: `first last\n${box}\nto stderr\n` });
  assert.deepEqual(await shell('echo "see (bundled:///libs/lib.es5.d.ts and /a/node_modules/@typescript/x/lib/lib.dom.d.ts"'),
    { code: 0, text: 'see (<lib>/lib.es5.d.ts and <lib>/lib.dom.d.ts\n' });
  assert.deepEqual(await shell('echo "x"; echo "fatal error: stack"; exit 2'), { code: null, text: 'x\nfatal error: stack\n' });
  const clocks = (): number => process.getActiveResourcesInfo().filter((each) => each === 'Timeout').length;
  const before = clocks();
  await assert.rejects(ask({ name: 'gone', exe: join(box, 'gone'), args: [] }, [], box), /ENOENT/);
  assert.equal(clocks(), before, 'no clock is left running for a program that never started');
});
