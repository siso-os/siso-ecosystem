// Catches: a package that only an export, a comment, a path filter or another unused package vouches for, and an allowance without an end.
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
