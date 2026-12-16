import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { codes, tempTree } from './test-util.ts';
import { checkReachability, checkReachabilityAt, parseSpecifiers, resolveSpecifier } from './wire-reachability-gate.ts';

const wired = new Map<string, string>([
  ['bin/server.ts', "import { start } from '../app/main.ts';\nstart();\n"],
  ['app/main.ts', "export { mail } from './adapters/mail.ts';\nexport async function start() { await import('./jobs/nightly.ts'); }\n"],
  ['app/adapters/mail.ts', "import './metal/smtp.js';\nexport const mail = 1;\n"],
  ['app/adapters/metal/smtp.ts', 'export const smtp = 1;\n'],
  ['app/jobs/nightly.ts', "import { util } from '../lib';\nexport const nightly = util;\n"],
  ['app/lib/index.ts', 'export const util = 1;\n'],
  ['app/adapters/mail.test.ts', "import { mail } from './mail.ts';\n"],
]);

describe('wire-reachability-gate', () => {
  test('parses static, re-export, side-effect, dynamic and require specifiers, ignoring comments', () => {
    const src = [
      "import a from './a.ts';",
      "export * from './b.ts';",
      "import './c.ts';",
      "const d = await import('./d.ts');",
      "const e = require('./e.js');",
      "// import z from './commented.ts';",
      "/* import y from './blocked.ts'; */",
    ].join('\n');
    assert.deepEqual(parseSpecifiers(src).toSorted(), ['./a.ts', './b.ts', './c.ts', './d.ts', './e.js']);
  });

  test('resolves .js to .ts, bare paths to index files, and ignores packages', () => {
    const files = new Set(['src/a.ts', 'src/lib/index.ts']);
    assert.equal(resolveSpecifier('src/b.ts', './a.js', files), 'src/a.ts');
    assert.equal(resolveSpecifier('src/b.ts', './lib', files), 'src/lib/index.ts');
    assert.equal(resolveSpecifier('src/b.ts', 'node:fs', files), undefined);
  });

  test('passes when every guarded module is reached from a root', () => {
    const r = checkReachability(wired, { roots: ['bin/server.ts'] });
    assert.deepEqual(codes(r), []);
    assert.equal(r.ok, true);
    assert.equal(r.stats['orphans'], 0);
    assert.equal(r.stats['guarded'], 3);
  });

  test('fails on a built-but-unwired adapter (planted fault)', () => {
    const tree = new Map(wired);
    tree.set('app/adapters/storage.ts', 'export const put = 1;\n');
    const r = checkReachability(tree, { roots: ['bin/server.ts'] });
    assert.equal(r.ok, false);
    assert.deepEqual(codes(r), ['ORPHAN_MODULE']);
    assert.equal(r.findings[0]?.subject, 'app/adapters/storage.ts');
  });

  test('a module reached only from its own test is still an orphan', () => {
    const tree = new Map(wired);
    tree.set('app/jobs/poller.ts', 'export const poll = 1;\n');
    tree.set('app/jobs/poller.test.ts', "import { poll } from './poller.ts';\n");
    assert.deepEqual(codes(checkReachability(tree, { roots: ['bin/server.ts'] })), ['ORPHAN_MODULE']);
  });

  test('fails closed on no roots, a missing root and a test root', () => {
    assert.ok(codes(checkReachability(wired, { roots: [] })).includes('NO_ROOTS'));
    assert.ok(codes(checkReachability(wired, { roots: ['bin/gone.ts'] })).includes('ROOT_MISSING'));
    assert.ok(codes(checkReachability(wired, { roots: ['app/adapters/mail.test.ts'] })).includes('ROOT_IS_TEST'));
  });

  test('waivers need a reason and must not go stale', () => {
    const tree = new Map(wired);
    tree.set('app/metal/spare.ts', 'export const spare = 1;\n');
    const ok = checkReachability(tree, { roots: ['bin/server.ts'], waivers: [{ path: 'app/metal/spare.ts', reason: 'kept for the next quarter rollout' }] });
    assert.equal(ok.ok, true);
    const thin = checkReachability(tree, { roots: ['bin/server.ts'], waivers: [{ path: 'app/metal/spare.ts', reason: 'x' }] });
    assert.deepEqual(codes(thin), ['ORPHAN_MODULE', 'WAIVER_NO_REASON']);
    const stale = checkReachability(wired, { roots: ['bin/server.ts'], waivers: [{ path: 'app/adapters/mail.ts', reason: 'no longer true at all' }] });
    assert.deepEqual(codes(stale), ['WAIVER_STALE']);
  });

  test('custom guarded dirs, and a soft warning when nothing is guarded', () => {
    const r = checkReachability(wired, { roots: ['bin/server.ts'], guardedDirs: ['ports'] });
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), ['NOTHING_GUARDED']);
  });

  const disk = tempTree({
    'bin/cli.ts': "import '../src/adapters/live.ts';\n",
    'src/adapters/live.ts': 'export {};\n',
    'src/adapters/dead.ts': 'export {};\n',
    'node_modules/pkg/adapters/x.ts': 'export {};\n',
  });
  after(() => disk.cleanup());

  test('reads a real tree from disk and skips node_modules', () => {
    const r = checkReachabilityAt(disk.dir, { roots: ['bin/cli.ts'] });
    assert.deepEqual(r.findings.map((f) => f.subject), ['src/adapters/dead.ts']);
  });
});
