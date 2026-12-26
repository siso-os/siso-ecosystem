// The wiring audit is there twice: in TypeScript (packages/fleet/bin/wiring-audit.ts) and in the engine. One small repo with a planted mistake or
// its clean twin in each package is given to both, and both must say what is written here. ONEPASS_BIN=<onepass> judges a fresh build, as
// the workflow that makes the binaries does; without it the pinned one is asked, or only the TypeScript while the source is ahead of the pin.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';
import { onePass } from './index.ts';

const MOCK_RULE = 'packages/lint/ast-grep/opt-in/rules/t3-mock-module.yml', RULES = 'packages/lint/ast-grep/rules/none.txt';
const FRAME: Readonly<Record<string, string>> = {
  'package.json': '{"version":"1.0.0","scripts":{"s":"node bin/run.ts","one":"node ./packages/named/script.ts # x"},'
    + '"bin":{"b":"packages/named/bin.ts"}}',
  'shape-budget.json': '{"schema":"siso.shape-budget/1","lineLength":200,"sourceLines":0,"enforceSourceLines":false,"overLong":{}}',
  'AGENTS.md': '', 'README.md': '', 'BEDROCK-STATUS.json': '{}', [RULES]: '', 'packages/lint/index.ts': 'export {};\n',
  'skills/s/SKILL.md': '# packages/named/heading.ts\n  node packages/named/skill.ts\n',
  '.github/workflows/w.yml': 'jobs:\n  # packages/named/remark.ts\n  a: node packages/named/flow.ts\n',
  'bin/siso.ts': 'export {};\n',
  'bin/siso-check.ts': "function steps() {\n  return [{ name: 'bench', cmd: [NODE, 'bin/bench.ts', '--check'] },\n"
    + "    { name: 'crater', cmd: [NODE, 'bin/crater.ts'] }, { name: 'wiring-audit', cmd: [NODE, 'bin/wiring-audit.ts'] }];\n}\n",
  'bin/bench.ts': '', 'bin/crater.ts': '', 'bin/wiring-audit.ts': '',
};
const blood = (name: string, more: string): string => `Package {\n    name: "${name}"\n${more}}\n`;

/** For each package: its files, what bin/run.ts does with it beside importing its door, and which of its files nothing runs. */
interface Case { readonly files: Readonly<Record<string, string>>; readonly run?: string; readonly dead: readonly string[] }
const CASES: Readonly<Record<string, Case>> = {
  named: {
    files: Object.fromEntries(['script', 'bin', 'heading', 'skill', 'remark', 'flow'].map((n) => [`${n}.ts`, ''])),
    dead: ['heading.ts', 'remark.ts'] },
  unused: { files: { 'pool.ts': 'export const pool = 1;\n' }, dead: ['pool.ts'] },
  'only-shown': { files: { 'index.ts': "export { seen } from './pool.ts';\n", 'pool.ts': 'export const seen = 1;\n' }, dead: ['pool.ts'] },
  'shown-and-used': {
    files: { 'index.ts': "export { used } from './pool.ts';\n", 'pool.ts': 'export const used = 1;\n' }, run: '$used();', dead: [] },
  renamed: {
    files: { 'index.ts': "export * from './middle.ts';\n", 'middle.ts': "export { inner as outer, type Kind } from './made.ts';\n",
      'made.ts': 'export const inner = 1;\nexport type Kind = 1;\n' }, run: 'outer();', dead: [] },
  'renamed-unused': {
    files: { 'index.ts': "export * from './middle.ts';\n", 'middle.ts': "export { within as without } from './made.ts';\n",
      'made.ts': 'export const within = 1;\n' },
    run: 'within();', dead: ['made.ts', 'middle.ts'] },
  'type-only': {
    files: { 'index.ts': "export type { Shape as Form } from './t.ts';\n", 't.ts': 'export interface Shape { a: 1 }\n' }, run: 'let x: Form;', dead: [] },
  kinds: {
    files: { 'index.ts': "export * from './a.ts';\nexport * from './b.ts';\nexport * from './c.ts';\nexport * from './d.ts';\n",
      'a.ts': 'export async function* walkAll() {}\n', 'b.ts': 'export declare abstract class Base {}\n',
      'c.ts': 'const one = 1;\nexport { one as\n  uno, };\n', 'd.ts': "const lost = 1;\nexport { lost } from './e.ts';\n", 'e.ts': '' },
    run: 'walkAll(Base, uno);', dead: ['d.ts', 'e.ts'] },
  circle: {
    files: { 'index.ts': "export * from './left.api.ts';\n", 'left.api.ts': "export * from './right.api.ts';\nexport * from './leaf.ts';\n",
      'right.api.ts': "export * from './left.api.ts';\nexport const right = 1;\n", 'leaf.ts': 'export const leaf = 1;\n' }, run: 'leaf();', dead: [] },
  'shown-from-nowhere': {
    files: { 'index.ts': "export * from './middle.ts';\n", 'middle.ts': "export { ghost } from './gone.ts';\n" }, run: 'ghost();', dead: [] },
  'odd-list': { files: { 'index.ts': "export * from './x.ts';\n", 'x.ts': 'export { type as\n  Strange };\n' }, run: 'as(Strange);', dead: ['x.ts'] },
  remarks: { files: { 'index.ts': "// './x.ts'\n/* import './x.ts';\n */ const s = 'it\\'s'; // packages/remarks/x.ts\n", 'x.ts': '' }, dead: ['x.ts'] },
  'odd-quote': { files: { 'index.ts': "const re = /it's/; // './x.ts'\n", 'x.ts': '' }, dead: [] },
  'broken-quote': { files: { 'index.ts': "const re = /'\\\n/; // './x.ts\n", 'x.ts': '' }, dead: ['x.ts'] },
  neighbour: { files: { 'index.ts': "run('x.ts', './deep/y.ts');\n", 'x.ts': '', 'deep/y.ts': '' }, dead: [] },
  ending: {
    files: { 'far/only-here.ts': '', 'one/twice.ts': '', 'two/twice.ts': '' }, run: "f('far/only-here.ts', 'twice.ts');",
    dead: ['one/twice.ts', 'two/twice.ts'] },
  'made-path': {
    files: { 'gate-a.ts': '', 'gate-b.ts': '', 'gate-c.mjs': '' },
    run: "for (const g of ['gate-a', \"gate-c\"]) f(`packages/made-path/${g}.ts`);", dead: ['gate-b.ts', 'gate-c.mjs'] },
  tested: { files: { 'x.ts': 'export const x = 1;\n', 'x.test.ts': "import { x } from './x.ts';\n", 'test/y.ts': "import '../x.ts';\n" }, dead: ['x.ts'] },
  island: {
    files: { 'a.ts': "import './b.ts';\n", 'b.ts': "import './c.ts';\n", 'c.ts': '', 'm.ts': '', 'z.ts': "import './m.ts';\n",
      'p.ts': "import './q.ts';\n", 'q.ts': "import './p.ts';\n" }, dead: ['a.ts', 'p.ts', 'z.ts'] },
  'no-modules': { files: { 'deep/index.ts': '', 'x.api.ts': '', 'x.fixture.ts': '', 'x.d.ts': '', 'test-util.ts': '' }, dead: [] },
  asked: {
    files: { 'index.ts': "const a = await import(\n  './a.ts');\nconst b = require ( \"./b.cjs\" );\nconst t = `import './t.ts'`;\n",
      'a.ts': '', 'b.cjs': '', 't.ts': '' }, dead: [] },
  let: { files: { 'x.ts': '', 'y.ts': '' }, dead: ['y.ts'] },
  tools: {
    files: { 'workspace.blood': '', 'fast/package.blood': blood('fast', '    entry: "fast.main"\n'),
      'slow/package.blood': blood('slow', '    entry: "slow.main"\n'),
      'part/package.blood': blood('part', '    entry: "part.main"\n    deps: [Dep { name: "shared" }]\n'),
      'shared/package.blood': blood('lib', ''),
      'index.ts': "f('slow');\n" }, run: "f(\"fast\", 'shared', slow);", dead: ['slow'] },
};
/** A package that nothing runs answers for itself, not for its modules; an allowance may name a module that is not there. */
const consumer = 'o/r:src/x.ts';
const REST = { 'packages/alone/index.ts': '', 'packages/alone/x.ts': '', 'wiring-allowlist.json': JSON.stringify({
  'let/x.ts': { consumer }, 'let/gone.ts': { consumer }, 'nobody/x.ts': { consumer }, nobody: { consumer }, 'let/index.ts': {} }) };
const WANT = [
  ...Object.entries(CASES).flatMap(([name, c]) => c.dead.map((f) => `WIRING_ORPHAN_MODULE packages/${name}/${f}`)),
  'WIRING_ORPHAN_PACKAGE packages/alone',
  'WIRING_ALLOWANCE wiring-allowlist.json let/gone.ts: no such module', 'WIRING_ALLOWANCE wiring-allowlist.json nobody/x.ts: no such module',
  'WIRING_ALLOWANCE wiring-allowlist.json nobody: no such package', 'WIRING_ALLOWANCE wiring-allowlist.json let/index.ts: needs one of consumer and reviewBy',
].toSorted();

function tree(t: TestContext): string {
  const repo = makeTmp(t, 'wiring-twins');
  put(repo, { ...FRAME, ...REST, [MOCK_RULE]: '' });
  copyFileSync(join(KIT_ROOT, MOCK_RULE), join(repo, MOCK_RULE));
  for (const [name, c] of Object.entries(CASES)) {
    put(repo, { [`packages/${name}/index.ts`]: '', ...Object.fromEntries(Object.entries(c.files).map(([f, s]) => [`packages/${name}/${f}`, s])) });
  }
  const doors = ['lint', ...Object.keys(CASES)].map((n) => `import '../packages/${n}/index.ts';\n`);
  put(repo, { 'bin/run.ts': [...doors, ...Object.values(CASES).map((c) => `${c.run ?? ''}\n`)].join('') });
  const me = ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-c', 'commit.gpgsign=false'];
  for (const a of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'one'], ['update-ref', 'refs/remotes/origin/main', 'HEAD']]) {
    const r = spawnSync('git', [...me, ...a], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  return repo;
}
const short = (code: string, file: string, detail: string): string => (code === 'WIRING_ALLOWANCE' ? `${code} ${file} ${detail}` : `${code} ${file}`);
function typescript(repo: string): string[] {
  const r = spawnSync(process.execPath, [join(KIT_ROOT, 'packages/fleet/bin/wiring-audit.ts'), repo, '--strict-wiring'], { encoding: 'utf8', timeout: 60_000 });
  const found = JSON.parse(r.stdout) as { code: string; file: string; detail: string }[];
  return found.map((f) => short(f.code, f.file, f.detail)).toSorted();
}
const native = (out: string): string[] => out.split('\n').flatMap((l) => {
  const [, file = '', code = '', detail = ''] = /^wiring-audit (\S+):\d+ (\S+) (.*)$/.exec(l) ?? [];
  return code === '' ? [] : [short(code, file, detail)];
}).toSorted();

/** The build to judge, or the pinned one, or null while the source is ahead of its pin. */
async function engine(): Promise<string | null> {
  const build = process.env['ONEPASS_BIN'];
  if (build !== undefined) return resolve(build);
  const got = await onePass(KIT_ROOT, null);
  if ('bin' in got) return got.bin;
  assert.ok(got.stale, got.why);
  return null;
}

test('the TypeScript audit names every module nothing runs, and no other', (t) => {
  assert.deepEqual(typescript(tree(t)), WANT);
});

const bin = await engine();
if (bin !== null) {
  test('the engine names the same', (t) => {
    const r = spawnSync(bin, ['check'], { cwd: tree(t), encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(native(r.stdout), WANT);
  });

  test('the engine that waits for edits sees a module lose its caller, though no import changed', { timeout: 60_000 }, async (t) => {
    const repo = tree(t);
    const child = spawn(bin, ['serve'], { cwd: repo, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    t.after(() => { child.kill(); });
    assert.equal((await lines.next()).value, 'ready');
    const edit = async (file: string, text: string): Promise<string[]> => {
      const said: string[] = [];
      writeFileSync(join(repo, file), text);
      child.stdin.write(`${file}\n`);
      for (let l = await lines.next(); l.done !== true && !l.value.startsWith('done '); l = await lines.next()) said.push(l.value);
      return native(said.join('\n'));
    };
    assert.deepEqual(await edit('packages/shown-and-used/pool.ts', 'export const other = 1;\n'), [...WANT].toSorted(), 'the door still names it');
    assert.deepEqual(await edit('packages/neighbour/index.ts', "run('x.ts');\n"), [...WANT, 'WIRING_ORPHAN_MODULE packages/neighbour/deep/y.ts'].toSorted());
    const tool = 'packages/tools/shared/package.blood';
    assert.deepEqual(await edit(tool, blood('lib', '    entry: "lib.main"\n')),
      [...WANT, 'WIRING_ORPHAN_MODULE packages/neighbour/deep/y.ts', 'WIRING_ORPHAN_MODULE packages/tools/shared'].toSorted());
    child.stdin.end();
    await once(child, 'exit');
  });
}
