import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, makeTmp, put, runTs } from '../test-support/support.ts';
import { scaffold } from './siso-scaffold-slice.ts';

const bin = (name: string): string => join(KIT_ROOT, 'node_modules/.bin', name);

test('a stamped slice has a door, a pure core and a test; its test passes and every wall is green on it', (t) => {
  const repo = makeTmp(t, 'slice');
  // The contract without its own tests and its plug: they import packages this temp tree does not have.
  cpSync(join(KIT_ROOT, 'packages/contract'), join(repo, 'packages/contract'), { recursive: true, filter: (src) => !src.endsWith('.test.ts') && !src.endsWith('/app.ts') });
  put(repo, { 'gates.config.json': { layout: { slices: ['packages/*'], processRoots: [], sharedRoots: ['packages/*'] }, audit: { doctrineFiles: [], productGlobs: ['packages/**'] }, roles: { allow: ['packages/contract/**'] } } });
  const r = scaffold(repo, 'packages', 'order-book');
  assert.deepEqual(r, { ok: true, files: ['packages/order-book/order-book.core.ts', 'packages/order-book/order-book.api.ts', 'packages/order-book/order-book.test.ts', 'packages/order-book/no-app.txt'] });
  assert.match(readFileSync(join(repo, 'packages/order-book/order-book.api.ts'), 'utf8'), /export \{ planOrderBook \} from '\.\/order-book\.core\.ts';/);
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT'];
  const tests = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'packages/order-book/order-book.test.ts'], { cwd: repo, encoding: 'utf8', env });
  assert.equal(tests.status, 0, tests.stdout + tests.stderr);
  assert.match(tests.stdout, /# pass 2\n# fail 0/);
  const gates = runTs('packages/gates/bin/siso-gates.ts', ['--repo', repo, '--only', 'slice-layout,float-money,capability-not-role,poteto-audit', '--fail-below', 'T3'], { cwd: repo });
  assert.equal(gates.status, 0, gates.stdout + gates.stderr);
  const files = r.ok ? r.files.filter((f) => f.endsWith('.ts')).map((f) => join(repo, f)) : [];
  const ox = spawnSync(bin('oxlint'), ['-c', join(KIT_ROOT, 'packages/lint/oxlint.json'), '--deny-warnings', ...files], { encoding: 'utf8' });
  assert.equal(ox.status, 0, ox.stdout + ox.stderr);
  const sg = spawnSync(bin('ast-grep'), ['scan', '--error', '-c', join(KIT_ROOT, 'sgconfig.yml'), ...files], { cwd: KIT_ROOT, encoding: 'utf8' });
  assert.equal(sg.status, 0, sg.stdout + sg.stderr);
});

test('refuses an existing slice and a name that is not kebab-case; usage errors exit 2', (t) => {
  const repo = makeTmp(t, 'slice-refuse');
  assert.deepEqual(scaffold(repo, 'packages', 'Bad_Name'), { ok: false, error: '"Bad_Name" is not kebab-case (a-z, 0-9, single dashes)' });
  assert.equal(scaffold(repo, 'packages', 'pay').ok, true);
  assert.deepEqual(scaffold(repo, 'packages', 'pay'), { ok: false, error: 'packages/pay already exists' });
  const cli = 'bin/siso-scaffold-slice.ts';
  assert.equal(runTs(cli, ['pay', '--repo', repo]).status, 1);
  assert.equal(runTs(cli, [], { cwd: repo }).status, 2);
  assert.equal(existsSync(join(repo, 'packages/pay/pay.core.ts')), true);
});

test('--rubric adds a done-list whose every line names the command that checks it; the CLI takes the flag', (t) => {
  const repo = makeTmp(t, 'slice-rubric');
  const r = scaffold(repo, 'packages', 'refund-queue', { rubric: true });
  assert.ok(r.ok);
  const stamped = ['RUBRIC.md', 'no-app.txt', 'refund-queue.api.ts', 'refund-queue.core.ts', 'refund-queue.test.ts'];
  assert.deepEqual(r.files.toSorted(), stamped.map((f) => `packages/refund-queue/${f}`));
  const items = readFileSync(join(repo, 'packages/refund-queue/RUBRIC.md'), 'utf8').split('\n').filter((l) => l.startsWith('- [ ] '));
  assert.ok(items.length >= 6, `${items.length} rubric items`);
  for (const item of items) assert.match(item, /\(`(?:npm (?:test|run [a-z:-]+)|node --test)[^`]*`/, `every item names its check: ${item}`);
  assert.ok(items.some((i) => i.includes('npm run ctx packages/refund-queue')), 'the rubric points at the one-page context');
  const cli = runTs('bin/siso-scaffold-slice.ts', ['ledger', '--repo', repo, '--rubric']);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(existsSync(join(repo, 'packages/ledger/RUBRIC.md')), true);
  assert.doesNotMatch(cli.stdout, /RUBRIC\.md.*--fast|--fast.*RUBRIC\.md/, 'the next-step check gets only .ts files');
  assert.equal(scaffold(repo, 'packages', 'plain').ok && existsSync(join(repo, 'packages/plain/RUBRIC.md')), false, 'no rubric unless asked');
});
