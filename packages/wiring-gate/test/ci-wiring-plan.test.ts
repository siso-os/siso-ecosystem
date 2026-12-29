// Catches: a module that only its tests or only a hand-typed command use passing for a wired one inside a wired package; a door, a type, an
// unused import or a comment that vouches for it; and a module that runs being accused.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { KIT_ROOT, makeTmp, must, put } from '../../../test-support/support.ts';
import { buildCiWiringPlan, renderCiWiringPlan, scanModuleWiringDepth, type ModuleDepthReport, type ModuleWiring } from '../index.ts';

const long = (code: string): string => `${code}\n${'// filler\n'.repeat(101)}`;
const testOf = (path: string, name = 'it'): string =>
  `import { test } from 'node:test';\nimport { ${name} } from '${path}';\ntest('works', () => { ${name}(); });\n`;
const BASE = {
  'package.json': '{"name":"@x/repo","scripts":{}}',
  '.github/workflows/ci.yml': 'jobs:\n  a:\n    steps:\n      - run: node bin/gate.ts\n',
  'bin/gate.ts': "import { hot } from '../packages/a/index.ts';\nhot();\n",
  'bin/report.ts': "import { audited } from '../packages/a/index.ts';\naudited();\n",
  'packages/a/index.ts': "export { hot } from './hot.ts';\nexport { audited } from './audited.ts';\nexport { it as shelved, type Shape } from './shelf.ts';\n",
  'packages/a/hot.ts': long('export const hot = () => 1;'),
  'packages/a/audited.ts': long('export const audited = () => 1;'), 'packages/a/audited.test.ts': testOf('./audited.ts', 'audited'),
  'packages/a/shelf.ts': long('export interface Shape { a: 1 }\nexport const it = () => 1;'), 'packages/a/shelf.test.ts': testOf('./shelf.ts'),
};
function scan(t: TestContext, more: Record<string, string> = {}): ModuleDepthReport {
  const at = makeTmp(t, 'depth');
  put(at, { ...BASE, ...more });
  return scanModuleWiringDepth(at);
}
const row = (report: ModuleDepthReport, file: string): ModuleWiring => must(report.modules.find((m) => m.file === file), file);
const shelf = (t: TestContext, more: Record<string, string>): string => row(scan(t, more), 'packages/a/shelf.ts').status;

test('inside one wired package: a hot module, an audit-only one and one that only its test uses', (t) => {
  const report = scan(t);
  assert.deepEqual(report.modules.map((m) => [m.file, m.status, m.entrypoint]), [
    ['packages/a/audited.ts', 'AUDIT_ONLY_NO_HOTPATH', 'bin/report.ts'], ['packages/a/hot.ts', 'WIRED', 'bin/gate.ts'],
    ['packages/a/shelf.ts', 'MODULE_ORPHAN', 'bin/gate.ts']]);
  assert.deepEqual(row(report, 'packages/a/shelf.ts').tests, ['packages/a/shelf.test.ts']);
  assert.deepEqual(row(report, 'packages/a/audited.ts').callers, ['bin/report.ts']);
});

test('a type, an unused import, a comment, a string of code, a door by import and export, and another orphan are no callers', (t) => {
  const gate = BASE['bin/gate.ts'];
  for (const extra of ["import type { Shape } from '../packages/a/index.ts';\nexport const s: Shape = { a: 1 };\n",
    "import { type Shape } from '../packages/a/shelf.ts';\nexport const s: Shape = { a: 1 };\n",
    "import { shelved } from '../packages/a/index.ts';\n", "// import { it } from '../packages/a/shelf.ts'; it();\n",
    "import { hot as shelved } from '../packages/a/index.ts';\nshelved();\n"]) {
    assert.equal(shelf(t, { 'bin/gate.ts': `${extra}${gate}` }), 'MODULE_ORPHAN', extra);
  }
  assert.equal(shelf(t, { 'packages/a/index.ts': "import { it } from './shelf.ts';\nexport { hot } from './hot.ts';\nexport { it };\n",
      'bin/report.ts': '' }), 'MODULE_ORPHAN');
  const twin = scan(t, { 'packages/a/twin.ts': long("import { it } from './shelf.ts';\nexport const two = () => it();") });
  assert.deepEqual([row(twin, 'packages/a/shelf.ts').status, row(twin, 'packages/a/twin.ts').status], ['MODULE_ORPHAN', 'MODULE_ORPHAN']);
});

test('every way to use a module wires it', (t) => {
  const uses: Record<string, string>[] = [
    { 'bin/gate.ts': "import { shelved } from '../packages/a/index.ts';\nshelved();\n" },
    { 'bin/gate.ts': "import * as a from '../packages/a/index.ts';\na.shelved();\n" },
    { 'bin/gate.ts': "const { shelved } = await import('../packages/a/index.ts');\nshelved();\n" },
    { 'bin/gate.ts': "import { shelved } from '@x/repo/a';\nshelved();\n",
      'package.json': '{"name":"@x/repo","scripts":{},"exports":{"./a":"./packages/a/index.ts"}}' },
    { 'bin/gate.ts': "import { hot } from '../packages/a/hot.ts';\nhot();\n",
      'packages/a/hot.ts': long("export const hot = () => new Worker(new URL('./shelf.ts', import.meta.url));") },
    { 'bin/gate.ts': "import { spawnSync } from 'node:child_process';\nspawnSync('node', ['packages/a/shelf.ts']);\n" },
    { 'bin/gate.ts': "const quote = /['\"`]/;\nimport { shelved } from '../packages/a/index.ts';\nif (quote.test('')) shelved();\n" },
    { 'bin/gate.ts': "import { shelved } from '../packages/a/index.ts';\nconsole.log(`a ${shelved()} b`);\n" },
    { '.github/workflows/ci.yml': 'jobs:\n  a:\n    steps:\n      - run: node packages/a/shelf.ts\n' },
    { 'apps/web/main.ts': "import { shelved } from '../../packages/a/index.ts';\nshelved();\n" },
  ];
  for (const more of uses) assert.equal(shelf(t, more), 'WIRED', JSON.stringify(more));
});

test('a type-only file is used by a type import; short files, doors and tests are not listed', (t) => {
  const report = scan(t, {
    'packages/a/types.ts': long('export interface Big { a: 1 }'), 'packages/a/short.ts': 'export const s = 1;\n',
    'packages/a/door.ts': long("export { hot } from './hot.ts';"),
    'packages/a/x.api.ts': long('export const x = 1;'), 'packages/a/hot.ts': long("import type { Big } from './types.ts';\nexport const hot = (b?: Big) => b;"),
  });
  assert.equal(row(report, 'packages/a/types.ts').status, 'WIRED');
  assert.deepEqual(report.modules.map((m) => m.file), ['packages/a/audited.ts', 'packages/a/hot.ts', 'packages/a/shelf.ts', 'packages/a/types.ts']);
});

test('the plan places each finding by cost and proof, the same way each time', (t) => {
  const tool = (name: string, code: string, tested = true): Record<string, string> => ({
    [`bin/siso-${name}.ts`]: `import { it } from '../packages/${name}/index.ts';\nit();\n`,
    [`packages/${name}/index.ts`]: `${code}\nexport const it = () => 1;\n`,
    ...(tested ? { [`packages/${name}/it.test.ts`]: testOf('./index.ts') } : {}) });
  const more = { ...tool('quick', ''), ...tool('heavy', "import { spawnSync } from 'node:child_process';\nexport const go = () => spawnSync('ls');"),
    ...tool('web', "export const go = () => fetch('http://localhost');"), ...tool('bare', '', false) };
  const plan = buildCiWiringPlan(scan(t, more));
  assert.deepEqual(plan.steps.map((s) => [s.target, s.finding, s.action, s.entrypoint]), [
    ['packages/a/audited.ts', 'AUDIT_ONLY_NO_HOTPATH', 'wire_pr', 'bin/report.ts'], ['packages/a/shelf.ts', 'MODULE_ORPHAN', 'wire_pr', 'bin/gate.ts'],
    ['packages/quick', 'CLI_ONLY_NO_CI', 'wire_pr', 'bin/siso-quick.ts'], ['packages/heavy', 'CLI_ONLY_NO_CI', 'wire_trunk', 'bin/siso-heavy.ts'],
    ['packages/web', 'CLI_ONLY_NO_CI', 'wire_nightly', 'bin/siso-web.ts'], ['packages/bare', 'CLI_ONLY_NO_CI', 'merge_or_retire', 'bin/siso-bare.ts']]);
  assert.deepEqual(plan.counts, { wire_pr: 3, wire_trunk: 1, wire_nightly: 1, merge_or_retire: 1 });
  assert.equal(renderCiWiringPlan(plan, 'json'), renderCiWiringPlan(buildCiWiringPlan(scan(t, more)), 'json'));
  assert.match(renderCiWiringPlan(plan, 'markdown'), /^6 to wire or retire: 3 wire_pr.*\n\n\| Target/);
});

test('this repo: the scan reads it, names real files, and its own modules are not orphans', () => {
  const ran = spawnSync(process.execPath, ['packages/wiring-gate/bin/siso-unwired-audit.ts', '--plan', '--json'],
      { cwd: KIT_ROOT, encoding: 'utf8', timeout: 120_000 });
  assert.equal(ran.status, 0, ran.stderr);
  const report = scanModuleWiringDepth(KIT_ROOT), plan = buildCiWiringPlan(report);
  assert.equal(ran.stdout, renderCiWiringPlan(plan, 'json'));
  assert.ok(report.counts.WIRED > 200, `${report.counts.WIRED} wired modules`);
  assert.equal(row(report, 'packages/wiring-gate/unwired-ferraris.ts').status, 'WIRED');
  assert.equal(row(report, 'packages/wiring-gate/src/ci-wiring-plan.ts').status, 'WIRED');
  for (const file of ['packages/fleet/polyglot-passport.ts', 'packages/fleet/speculative-train.ts'])
      assert.equal(row(report, file).status, 'AUDIT_ONLY_NO_HOTPATH');
  assert.equal(plan.steps.length, report.cliOnly.length + report.counts.AUDIT_ONLY_NO_HOTPATH + report.counts.MODULE_ORPHAN);
});
