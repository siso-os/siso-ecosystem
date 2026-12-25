// `siso-ast-grep.ts scan` finds what `ast-grep scan` finds with the same words, or lets it read everything.
//   TZ=UTC node --test packages/gates/v2/sg-door.test.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveBin } from './lint-owners.ts';
import { lostIn, toRead } from './sg-door.ts';

const KIT = fileURLToPath(new URL('../../../', import.meta.url)), DOOR = join(KIT, 'packages/gates/bin/siso-ast-grep.ts');
const BAD = 'try { go(); } catch { }\n', GOOD = 'export const a = 1;\n', CONFIG = ['-c', join(KIT, 'sgconfig.yml')];
function repoOf(t: TestContext, files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'sg-door-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A', '-f'], { cwd: dir });
  return dir;
}
const TREE = { '.gitignore': 'built\n', 'src/bad.ts': BAD, 'src/good.ts': GOOD, 'src/page.html': `<script lang="ts">${BAD}</script>\n`, 'src/notes.md': BAD,
  'src/old.mjs': BAD, 'src/view.jsx': BAD, 'src/fixtures/a.ts': BAD, 'src/.hidden/a.ts': BAD, 'built/a.ts': BAD, 'src/built/a.ts': BAD, 'other/bad.ts': BAD };
const same = (cwd: string, args: readonly string[]): string => {
  const run = (bin: string, ...first: string[]) => spawnSync(bin, [...first, 'scan', ...args], { cwd, encoding: 'utf8' });
  const itself = run(resolveBin(KIT, 'ast-grep')), door = run(process.execPath, DOOR), lines = (s: string): string[] => s.split('\n').toSorted();
  assert.deepEqual([door.status, lines(door.stdout)], [itself.status, lines(itself.stdout)], args.join(' '));
  return /siso-ast-grep: (.*)/.exec(door.stderr)?.[1] ?? door.stderr;
};

test('the same words give the same findings and the same exit code, from fewer files', (t) => {
  const cwd = repoOf(t, TREE), short = ['--report-style', 'short'];
  assert.match(same(cwd, [...CONFIG, ...short, '--globs', '!**/fixtures/**', 'src', 'other']), /^5 of 7 file/);
  assert.match(same(cwd, [...CONFIG, ...short]), /^6 of 8 file/);
  assert.match(same(cwd, ['src/good.ts', ...CONFIG, ...short, 'src/bad.ts', 'src/fixtures/a.ts', '--globs', '!**/fixtures/**']), /^2 of 3 file/);
  assert.match(same(cwd, [...CONFIG, 'src/good.ts']), /^0 of 1 file/);
});

test("PLANTED: a mistake that ast-grep does not see, for its parser fails in that file, is said by the engine, and the exit code is red", (t) => {
  const loop = 'while (n-- > 0) { try { return await fetch(url, { signal }); } catch (e) { await sleep(200); } }\n';
  const lost = 'export function f(using?: string): object {\n  return { ...(using === undefined ? {} : { using }) };\n}\n'; // that name does it
  const cwd = repoOf(t, { 'src/lost.ts': lost, 'src/bad.ts': loop }), args = ['scan', ...CONFIG, '--report-style', 'short'];
  const door = (): { status: number | null; own: string[] } => {
    const r = spawnSync(process.execPath, [DOOR, ...args, 'src'], { cwd, encoding: 'utf8' });
    return { status: r.status, own: r.stdout.split('\n').filter((l) => l.includes('found by the engine')) };
  };
  assert.deepEqual(door(), { status: 1, own: [] }, 'nothing is there yet, and what ast-grep says itself is said once');
  writeFileSync(join(cwd, 'src/lost.ts'), `${lost}\n${loop}`);
  rmSync(join(cwd, 'src/bad.ts'));
  execFileSync('git', ['add', '-A'], { cwd });
  const line = lost.split('\n').length + 1, itself = spawnSync(resolveBin(KIT, 'ast-grep'), [...args, 'src'], { cwd, encoding: 'utf8' });
  assert.deepEqual([itself.status, itself.stdout], [0, ''], 'ast-grep alone calls it clean');
  const { status, own } = door();
  assert.equal(status, 1);
  assert.equal(own.length, 1, own.join('\n'));
  assert.ok(own[0]?.startsWith(`src/lost.ts:${String(line)}:1: error[ban-handrolled-retry-loop]: `), own[0]);
});

test('PLANTED: a mistake under a line without a semicolon that ast-grep reads on from, and marks no error, is said by the engine', (t) => {
  const ends = {
    arrow: 'export const f = (a: string): string[] => { return [a] }',
    'as-const': 'export const x = { a: 1 } as const', postfix: 'let i = 0\ni++',
  };
  const bad = "\n\n['admin', 'staff'].includes(u.role);\n", args = ['scan', ...CONFIG, '--report-style', 'short', 'src'];
  const cwd = repoOf(t, Object.fromEntries(Object.entries(ends).map(([n, end]) => [`src/${n}.ts`, end + bad])));
  const itself = spawnSync(resolveBin(KIT, 'ast-grep'), args, { cwd, encoding: 'utf8' });
  assert.deepEqual([itself.status, itself.stdout], [0, ''], 'ast-grep alone calls them clean');
  const r = spawnSync(process.execPath, [DOOR, ...args], { cwd, encoding: 'utf8' }), own = r.stdout.split('\n').filter((l) => l !== '').toSorted();
  assert.equal(r.status, 1);
  assert.deepEqual(own.map((l) => l.replace(/ [^ ].*(?=\()/, ' ')), ['arrow.ts:3', 'as-const.ts:3', 'postfix.ts:4'].map((at) =>
    `src/${at}:1: (found by the engine: ast-grep's parser misreads this file)`));
  assert.ok(own.every((l) => l.includes('error[v2-role-list]: ')), own.join('\n'));
});

test('a file counts as misread where ast-grep reads on over the end of a statement, and nowhere else', (t) => {
  const arrow = 'const f = (a: string) => { return a }', misread = {
    'arrow-index': `${arrow}\n[1].at(0)`, 'arrow-call': `${arrow}\n(u as string).trim()`, 'arrow-operator': `${arrow}\n+u`,
    'as-index': 'const x = u as const\n[1].at(0)',
    'satisfies-call': 'const x = [1] satisfies B\n(u)', 'postfix-call': 'i++\n(u)',
  };
  const well = {
    ends: `${arrow};\n[1].at(0);\n(u as string).trim();\n+u`, brackets: '((a) => a)(1); (x as B).y; (i++).toFixed(); ((a) => a) || 1',
    choices: 'const f = a ? () => 1 : () => 2; const g = a || (() => 1); const h = b as C[]; g(i++)',
  };
  const all = { ...misread, ...well }, cwd = repoOf(t, Object.fromEntries(Object.entries(all).map(([n, text]) => [`${n}.ts`, `${text}\n`])));
  const names = (o: Record<string, string>): string[] => Object.keys(o).map((n) => `${n}.ts`).toSorted();
  assert.deepEqual([...lostIn(resolveBin(KIT, 'ast-grep'), cwd, names(all))].toSorted(), names(misread));
});

test('what it does not know is all for ast-grep to read, and it says what that was', async (t) => {
  const cwd = repoOf(t, TREE), why = async (...args: string[]): Promise<string> => { const r = await toRead(cwd, args); return 'why' in r ? r.why : 'known'; };
  for (const [args, said] of [
    [[...CONFIG, '--json', 'src'], /^--json/], [[...CONFIG, '--globs', '*.ts', 'src'], /^--globs/], [[...CONFIG, 'src/.hidden'], /hidden folder/],
    [[...CONFIG, 'src/built'], /ignored folder/], [[...CONFIG, 'gone.ts'], /^gone\.ts is no file/], [[...CONFIG, '..'], /^\.\. is no/],
  ] as const) {
    assert.match(await why(...args), said);
    if (args.at(-1) !== '..') assert.match(same(cwd, args), /^ast-grep reads everything: /);
  }
  mkdirSync(join(cwd, 'rules'));
  writeFileSync(join(cwd, 'rules/a.yml'), 'id: a\nlanguage: typescript\nseverity: error\nmessage: a\nrule:\n  pattern: go()\n');
  const js = 'languageGlobs:\n  typescript: ["*.mjs", "*.cjs", "*.js", "*.mts", "*.cts"]\n', own = 'ruleDirs:\n  - rules\n';
  for (const [text, said] of [[own + js, /^known$/], [own, /JavaScript/], [js, /no ruleDirs/], [`${own + js}utilDirs:\n  - utils\n`, /"- utils" in the config/],
    [`${own}${js}  tsx: ["*.ts"]\n`, /"tsx/]] as const) {
    writeFileSync(join(cwd, 'sgconfig.yml'), text);
    assert.match(await why('src'), said, text);
  }
  writeFileSync(join(cwd, 'sgconfig.yml'), own + js);
  assert.match(same(cwd, ['src']), /^5 of 7 file/);
  const below = await toRead(join(cwd, 'src'), ['-c', '../sgconfig.yml', 'bad.ts']);
  assert.match('why' in below ? below.why : 'known', /above this folder/);
  writeFileSync(join(cwd, 'rules/b.yml'), 'id: b\nlanguage: html\nrule:\n  kind: element\n');
  assert.match(await why('src'), /b\.yml: language "html"/);
  rmSync(join(cwd, 'rules/b.yml'));
  mkdirSync(join(cwd, 'src/inner'));
  execFileSync('git', ['init', '-q'], { cwd: join(cwd, 'src/inner') });
  writeFileSync(join(cwd, 'src/inner/a.ts'), GOOD);
  assert.match(await why('src'), /src\/inner\/ is a repository of its own/);
  writeFileSync(join(cwd, '.ignore'), '');
  assert.match(await why(), /\.ignore/);
});
