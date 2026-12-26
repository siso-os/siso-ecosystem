// Catches: a package that only an export, a comment, a path filter or another unused package vouches for, an unused module or tool that a
// used neighbour hides, and an allowance without an end.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../../../test-support/support.ts';
import { audit } from './wiring-audit.ts';

const TODAY = '2026-12-25', FLOW = '.github/workflows/verify.yml';
/** A repo where a workflow runs bin/run.ts, which imports pkg a, which imports pkg b. */
const CHAIN = {
  'package.json': '{"scripts":{},"exports":{"./only-shown":"./packages/only-shown/index.ts","./all/*":"./packages/*/index.ts"}}',
  'bin/siso.ts': '', 'bin/siso-check.ts': '', 'AGENTS.md': '', 'BEDROCK-STATUS.json': '{}', 'README.md': '', 'skills/x/SKILL.md': '',
  [FLOW]: 'jobs:\n  a:\n    steps:\n      - run: node ./bin/run.ts --all\n',
  'bin/run.ts': "import { a } from '../packages/a/index.ts';\na();\n",
  'packages/a/index.ts': "export { a } from './deep/a.ts';\n",
  'packages/a/deep/a.ts': "import { b } from '../../b/index.ts';\nexport const a = b;\n",
  'packages/b/index.ts': 'export const b = () => 1;\n',
};
function repo(t: TestContext, more: Record<string, string> = {}): string {
  const at = makeTmp(t, 'wiring');
  put(at, { ...CHAIN, ...more });
  return at;
}
const orphans = (root: string): string[] => audit(root, TODAY).filter((f) => f.code === 'WIRING_ORPHAN_PACKAGE').map((f) => f.file);
const allowed = (t: TestContext, entry: unknown, consumers?: string, name = 'lone'): string[] => {
  const root = repo(t, { 'packages/lone/index.ts': 'export {};\n', 'wiring-allowlist.json': JSON.stringify({ [name]: entry }) });
  return audit(root, TODAY, consumers).filter((f) => /ALLOWANCE|ORPHAN/.test(f.code)).map((f) => `${f.file} ${f.detail}`);
};

test('a chain from a workflow through a script and a package to the next package is wired', (t) => {
  assert.deepEqual(orphans(repo(t)), []);
});

test('an export calls nothing, by its name or by a pattern', (t) => {
  assert.deepEqual(orphans(repo(t, { 'packages/only-shown/index.ts': 'export {};\n' })), ['packages/only-shown']);
});

test('one orphan cannot vouch for another, nor can a script that nothing runs', (t) => {
  assert.deepEqual(orphans(repo(t, {
    'packages/dead/index.ts': "import '../dead-too/index.ts';\n", 'packages/dead-too/index.ts': "import '../dead/index.ts';\n",
    'bin/never.ts': "import '../packages/idle/index.ts';\n", 'packages/idle/index.ts': 'export {};\n',
  })), ['packages/dead', 'packages/dead-too', 'packages/idle']);
});

test('a test, a comment, a path filter and a missing file are no callers', (t) => {
  assert.deepEqual(orphans(repo(t, {
    [FLOW]: `${CHAIN[FLOW]}      # packages/c/x.ts\n      - run: node --test packages/c/x.test.ts\n    paths: ['packages/c/**']\n`,
    'bin/siso.ts': '// packages/c/x.ts\n/** packages/c/x.ts\n * packages/c/x.ts */\n',
    'packages/a/a.test.ts': "import '../c/index.ts';\n", 'packages/a/old.ts': "// import '../c/index.ts';\nimport '../c/gone.ts';\n",
    'packages/c/index.ts': 'export {};\n',
  })), ['packages/c']);
});

test('package.json, siso-check and the siso dispatcher each start a chain', (t) => {
  const pkg = (n: string): Record<string, string> => ({ [`packages/${n}/index.ts`]: 'export {};\n' });
  assert.deepEqual(orphans(repo(t, {
    'package.json': '{"scripts":{"s":"node packages/s/index.ts"},"bin":{"b2":"./packages/b2/index.ts"}}',
    'bin/siso-check.ts': "const cmd = ['packages/k/index.ts'];\n", 'bin/siso.ts': "run('packages/d/index.ts');\n",
    ...pkg('s'), ...pkg('b2'), ...pkg('k'), ...pkg('d'),
  })), []);
});

test('an allowance is a day at most 14 days away', (t) => {
  assert.deepEqual(allowed(t, { reviewBy: '2027-01-08' }), []);
  assert.deepEqual(allowed(t, { reviewBy: TODAY }), []);
  assert.deepEqual(allowed(t, { reviewBy: '2027-01-09' }), ['wiring-allowlist.json lone: reviewBy is more than 14 days away']);
  assert.deepEqual(allowed(t, { reviewBy: '2026-12-24' }), ['wiring-allowlist.json lone: reviewBy has passed: wire the package or delete it']);
  for (const reviewBy of ['2026-02-30', '2026-13-01', 'soon', 'x2027-01-01', '2027-01-01x', 20270101, null]) {
    assert.deepEqual(allowed(t, { reviewBy }), ['wiring-allowlist.json lone: reviewBy is not a date'], String(reviewBy));
  }
});

test('an allowance is one of the two kinds, for a package that is there, and its day counts for a wired package too', (t) => {
  const consumer = 'o/r:src/x.ts', neither = ['wiring-allowlist.json lone: needs one of consumer and reviewBy'];
  assert.deepEqual(allowed(t, {}), neither);
  assert.deepEqual(allowed(t, { consumer, reviewBy: TODAY }), neither);
  assert.deepEqual(allowed(t, { consumer: 'o/r:.agents/x.ts' }), []);
  assert.deepEqual(allowed(t, { consumer }, undefined, 'gone'),
    ['packages/lone nothing that runs imports it (an export is no caller): wire it, or name its consumer or reviewBy in wiring-allowlist.json',
      'wiring-allowlist.json gone: no such package']);
  assert.ok(allowed(t, { reviewBy: '2026-12-24' }, undefined, 'a').includes('wiring-allowlist.json a: reviewBy has passed: wire the package or delete it'));
});

test('a consumer is a path in another repo, and --consumers looks for it', (t) => {
  const bad = ['siso-os/siso-ecosystem:bin/siso.ts', 'r:src/x.ts', 'o/r', 'o/r:', 'o/r:/etc/x', 'o/r:../x', 'o/r:a/../../x', 'o/r:a b', '/o/r:x', 7];
  for (const consumer of bad) {
    assert.deepEqual(allowed(t, { consumer }), ['wiring-allowlist.json lone: consumer is not <owner>/<another repo>:<path>'], String(consumer));
  }
  const consumers = makeTmp(t, 'consumers');
  put(consumers, { 'r/src/x.ts': '' });
  assert.deepEqual(allowed(t, { consumer: 'o/r:src/gone.ts' }), [], 'CI cannot see the other repo');
  assert.deepEqual(allowed(t, { consumer: 'o/r:src/x.ts' }, consumers), []);
  assert.deepEqual(allowed(t, { consumer: 'o/r:src/gone.ts' }, consumers), ['wiring-allowlist.json lone: consumer is not there: o/r:src/gone.ts']);
  const root = repo(t, { 'packages/lone/index.ts': '', 'wiring-allowlist.json': '{"lone":{"consumer":"o/r:src/gone.ts"}}' });
  const cli = (...more: string[]): string => spawnSync(process.execPath, [join(KIT_ROOT, 'packages/fleet/bin/wiring-audit.ts'), '--strict-wiring', ...more],
    { encoding: 'utf8', timeout: 60_000 }).stdout;
  assert.match(cli('--consumers', consumers, root), /consumer is not there: o\/r:src\/gone\.ts/);
  assert.doesNotMatch(cli(root), /ALLOWANCE/);
});

const modules = (root: string): string[] => audit(root, TODAY).filter((f) => f.code === 'WIRING_ORPHAN_MODULE').map((f) => f.file);
/** What is unwired in packages/a, which bin/run.ts runs, once these files are in it. */
const inA = (t: TestContext, more: Record<string, string>): string[] => modules(repo(t, more));

test('the foundation builder runs the app.ts of every pack, and nothing else in it', (t) => {
  const packs = { 'packages/new/app.ts': "import { own } from './own.ts';\nown();\n", 'packages/new/own.ts': 'export const own = () => 1;\n',
    'packages/new/idle.ts': 'export const idle = 1;\n', 'packages/a/app.ts': 'export default 1;\n' };
  const built = { 'package.json': '{"scripts":{"foundation":"node bin/foundation.mjs"}}', 'bin/foundation.mjs': '' };
  assert.deepEqual(orphans(repo(t, packs)), ['packages/new'], 'without the builder nobody runs them');
  assert.deepEqual(modules(repo(t, packs)), ['packages/a/app.ts']);
  assert.deepEqual(orphans(repo(t, { ...packs, ...built })), []);
  assert.deepEqual(modules(repo(t, { ...packs, ...built })), ['packages/new/idle.ts']);
});

test('an unused module is found inside a package that is wired, behind a door too', (t) => {
  const pool = { 'packages/a/pool.ts': 'export const pool = 1;\n' };
  const shown = { 'packages/a/index.ts': `${CHAIN['packages/a/index.ts']}export { pool } from './pool.ts';\n` };
  assert.deepEqual(modules(repo(t)), []);
  assert.deepEqual(orphans(repo(t, pool)), [], 'the package itself counts as wired');
  assert.deepEqual(inA(t, pool), ['packages/a/pool.ts']);
  assert.deepEqual(inA(t, { ...pool, ...shown }), ['packages/a/pool.ts'], 'a door calls nothing');
  const tested = { 'packages/a/a.test.ts': "import { pool } from './index.ts';\n// packages/a/pool.ts\n" };
  assert.deepEqual(inA(t, { ...pool, ...shown, ...tested }), ['packages/a/pool.ts']);
  assert.deepEqual(inA(t, { ...pool, 'packages/a/pool.api.ts': "export * from './pool.ts';\n" }), ['packages/a/pool.ts']);
});

test('whoever takes its name through a door calls a module, by any kind of import', (t) => {
  const door = (list: string): Record<string, string> => ({
    'packages/a/pool.ts': 'export async function made() {}\nconst inner = 1;\nexport { inner as outer };\nexport type Size = number;\n',
    'packages/a/pool.api.ts': `export ${list} from './pool.ts';\n`,
    'packages/a/index.ts': `${CHAIN['packages/a/index.ts']}export * from './pool.api.ts';\n`,
  });
  const run = (more: string): Record<string, string> => ({ 'bin/run.ts': `${CHAIN['bin/run.ts']}${more}\n` });
  for (const [list, use] of [
    ['*', "import { made } from '../packages/a/index.ts';"], ['*', "import { outer as o } from '../packages/a/index.ts';"],
    ['type { Size }', "import type { Size } from '../packages/a/index.ts';"],
    ['{ made as begin, type Size }', "(await import('../packages/a/index.ts')).begin();"],
    ['{ made }', "import * as all from '../packages/a/index.ts';\nall.made();"], ['{ made }', "const { made } = require('../packages/a/pool.api.ts');"],
  ] as const) assert.deepEqual(inA(t, { ...door(list), ...run(use) }), [], `${list} ${use}`);
  assert.deepEqual(inA(t, { ...door('{ made as begin }'), ...run("import { a as made } from '../packages/a/index.ts';") }), ['packages/a/pool.ts']);
  assert.deepEqual(inA(t, { ...door('*'), ...run('const inner = 2;') }), ['packages/a/pool.ts'], 'its own name inside is not the one it shows');
});

test('two doors that show each other end', (t) => {
  assert.deepEqual(inA(t, {
    'packages/a/x.api.ts': "export * from './y.api.ts';\nexport { late } from './late.ts';\n", 'packages/a/y.api.ts': "export * from './x.api.ts';\n",
    'packages/a/late.ts': 'export const late = 1;\n', 'packages/a/deep/a.ts': `${CHAIN['packages/a/deep/a.ts']}import { late } from '../x.api.ts';\n`,
  }), []);
});

test('a path runs a module: whole, as a neighbour, by the end only it has, from a script or a skill, or made from a quoted word', (t) => {
  const tool = { 'packages/a/bin/tool.ts': 'export {};\n' }, deep = CHAIN['packages/a/deep/a.ts'], run = CHAIN['bin/run.ts'];
  const same = { 'packages/b/bin/tool.ts': 'export {};\n' };
  for (const more of [
    { 'package.json': '{"scripts":{"s":"node ./packages/a/bin/tool.ts"}}' }, { 'package.json': '{"scripts":{},"bin":{"b":"./packages/a/bin/tool.ts"}}' },
    { [FLOW]: `${CHAIN[FLOW]}      - run: node "$KIT/packages/a/bin/tool.ts"\n` }, { 'skills/x/SKILL.md': 'node $FLEET/packages/a/bin/tool.ts\n' },
    { 'bin/run.ts': `${run}join(ROOT, 'packages/a/bin/tool.ts');\n` }, { 'packages/a/deep/a.ts': `${deep}join('..', 'bin/tool.ts');\n` },
    { 'bin/run.ts': `${run}if (sub === 'tool') go(\`packages/a/bin/\${sub}.ts\`);\n` },
  ]) assert.deepEqual(inA(t, { ...tool, ...more }), [], JSON.stringify(more));
  for (const more of [
    { [FLOW]: `${CHAIN[FLOW]}      # node packages/a/bin/tool.ts\n` }, { 'bin/run.ts': `${run}// packages/a/bin/tool.ts\n` },
    { 'bin/run.ts': `${run}if (sub === 'fool') go(\`packages/a/bin/\${sub}.ts\`);\n` }, { 'packages/a/bin/tool.ts': "const me = 'packages/a/bin/tool.ts';\n" },
  ]) assert.deepEqual(inA(t, { ...tool, ...more }), ['packages/a/bin/tool.ts'], JSON.stringify(more));
  assert.deepEqual(inA(t, { ...tool, ...same, 'bin/run.ts': `${run}'tool.ts';\n` }), ['packages/a/bin/tool.ts', 'packages/b/bin/tool.ts'], 'which of the two?');
  assert.deepEqual(inA(t, { ...tool, ...same, 'packages/a/bin/go.ts': "'tool.ts';\n", 'bin/run.ts': `${run}'bin/go.ts';\n` }), ['packages/b/bin/tool.ts']);
});

test('a dead island gives one name, whether something in it is on top or it is a ring', (t) => {
  assert.deepEqual(inA(t, {
    'packages/a/z-top.ts': "import './c-low.ts';\n", 'packages/a/c-low.ts': "import './b-lower.ts';\n", 'packages/a/b-lower.ts': 'export {};\n',
    'packages/a/ring-1.ts': "import './ring-2.ts';\n", 'packages/a/ring-2.ts': "import './ring-1.ts';\n",
  }), ['packages/a/ring-1.ts', 'packages/a/z-top.ts']);
});

test('what is there for tests is no module, and an unwired or allowed package answers for its own', (t) => {
  assert.deepEqual(inA(t, { 'packages/a/x.fixture.ts': '', 'packages/a/test-util.ts': '', 'packages/a/x.d.ts': '', 'packages/a/test/x.ts': '' }), []);
  assert.deepEqual(inA(t, { 'packages/lone/index.ts': '', 'packages/lone/x.ts': '' }), []);
  const dead = { 'packages/a/x.ts': '', 'packages/a/y.ts': '' };
  const allow = (key: string): Record<string, string> => ({ 'wiring-allowlist.json': `{"${key}":{"reviewBy":"${TODAY}"}}` });
  assert.deepEqual(inA(t, { ...dead, ...allow('a') }), []);
  assert.deepEqual(inA(t, { ...dead, ...allow('a/x.ts') }), ['packages/a/y.ts']);
});

test('an allowance for a module has the same clock, and names a module that is there', (t) => {
  assert.deepEqual(allowed(t, { reviewBy: '2026-12-24' }, undefined, 'lone/index.ts').at(-1),
    'wiring-allowlist.json lone/index.ts: reviewBy has passed: wire the package or delete it');
  for (const name of ['lone/gone.ts', '../bin/run.ts']) {
    assert.deepEqual(allowed(t, { reviewBy: TODAY }, undefined, name).at(-1), `wiring-allowlist.json ${name}: no such module`);
  }
});

test('a Blood tool needs somebody outside its package who asks for it by name, though the package is wired', (t) => {
  const pkg = (name: string, more = ''): string => `Package {\n    name: "${name}"\n${more}}\n`, main = '    entry: "x.main"\n';
  const tools = {
    'packages/a/workspace.blood': 'Workspace {}\n', 'packages/a/asked/package.blood': pkg('asked', main), 'packages/a/idle/package.blood': pkg('idle', main),
    'packages/a/lib/package.blood': pkg('lib'), 'packages/a/cli/package.blood': pkg('cli', `${main}    deps: [Dep { name: "lib" }]\n`),
    'packages/a/deep/a.ts': `${CHAIN['packages/a/deep/a.ts']}const TOOLS = ['idle'];\n`, 'packages/a/a.test.ts': "run('idle');\n",
    'packages/b/never.ts': "run('idle');\n", 'bin/run.ts': `${CHAIN['bin/run.ts']}run('asked'); run("lib"); // run('idle')\n`,
  };
  assert.deepEqual(inA(t, tools), ['packages/a/idle', 'packages/b/never.ts']);
  const { 'packages/a/workspace.blood': _, ...alone } = tools;
  assert.deepEqual(inA(t, alone), ['packages/b/never.ts'], 'without a workspace the package is the tool');
});
