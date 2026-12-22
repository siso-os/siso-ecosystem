import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { steps } from '../../bin/siso-check.ts';
import { judge, parseAllowlist } from './mock-ratchet.ts';

const CLI = fileURLToPath(new URL('./mock-ratchet.ts', import.meta.url));

describe('mock-ratchet judge', () => {
  test('a frozen file passes; a new one, a fixed-but-listed one and a grown list each fail', () => {
    assert.deepEqual(judge(['a.test.ts'], ['a.test.ts'], ['a.test.ts']), []);
    assert.match(judge(['a.test.ts', 'b.test.ts'], ['a.test.ts'], null).join('\n'), /^b\.test\.ts: new whole-module mock/);
    assert.match(judge([], ['a.test.ts'], null).join('\n'), /^a\.test\.ts: no longer mocks a module; delete it/);
    const grown = judge(['a.test.ts', 'b.test.ts'], ['a.test.ts', 'b.test.ts'], ['a.test.ts']).join('\n');
    assert.match(grown, /b\.test\.ts: added to the allowlist; it only shrinks/);
  });

  test('the allowlist must be { files: string[] }', () => {
    assert.deepEqual(parseAllowlist('{"files":["x.test.ts"]}'), ['x.test.ts']);
    assert.throws(() => parseAllowlist('["x.test.ts"]'), /files/);
    assert.throws(() => parseAllowlist('{"files":[1]}'), /files/);
  });
});

describe('mock-ratchet on a real repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mock-ratchet-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (rel: string, text: string): void => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  const git = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const run = (...args: string[]): { status: number | null; out: string } => {
    const r = spawnSync(process.execPath, [CLI, '--repo', dir, '--allowlist', 'mocks.json', ...args], { encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  test('freezes old debt, fails a new vi.mock, and fails an allowlist that grew since the base', () => {
    git('init', '-q');
    put('src/old.test.ts', "vi.mock('./db', () => ({ query: vi.fn() }));\n");
    put('src/real.test.ts', "test('x', () => { assert.ok(true); });\n");
    assert.equal(run().status, 1, 'an unlisted mock fails before the freeze');
    assert.equal(run('--write').status, 0);
    git('add', '.');
    git('commit', '-qm', 'freeze');
    assert.deepEqual(run('--base', 'HEAD'), { status: 0, out: 'mock-ratchet: ok, 1 mocking file(s), 1 allowed\n' });

    put('src/new.test.ts', "jest.mock('../billing');\n");
    const fresh = run('--base', 'HEAD');
    assert.equal(fresh.status, 1);
    assert.match(fresh.out, /src\/new\.test\.ts: new whole-module mock/);

    assert.equal(run('--write').status, 0, 'rewriting the list by hand or by --write ...');
    const grown = run('--base', 'HEAD');
    assert.equal(grown.status, 1, '... is caught against the base');
    assert.match(grown.out, /src\/new\.test\.ts: added to the allowlist; it only shrinks/);
  });

  test('the step verify runs compares with the last release: a mock and its entry in one commit are red', () => {
    const step = steps('.').find((s) => s.name === 'mock-ratchet');
    assert.ok(step, 'verify runs mock-ratchet');
    const [node = '', script = '', ...args] = step.cmd;
    assert.deepEqual(args, ['--repo', '.', '--base', 'trunk']);
    const wired = (): { status: number | null; out: string } => {
      const r = spawnSync(node, [fileURLToPath(new URL(`../../${script}`, import.meta.url)), ...args], { cwd: dir, encoding: 'utf8' });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    rmSync(join(dir, 'src/new.test.ts'));
    rmSync(join(dir, 'mocks.json'));
    git('checkout', '-q', '--', '.');
    git('rm', '-q', 'mocks.json');
    put('packages/lint/mock-allowlist.json', '{"files":["src/old.test.ts"]}\n');
    git('add', '.');
    git('commit', '-qm', 'move the list where verify reads it');
    git('branch', '-M', 'work');
    assert.equal(wired().status, 2, 'no main to compare with fails closed');
    git('branch', 'main');
    assert.equal(wired().status, 0);

    put('src/sneaky.test.ts', "vi.mock('./clock');\n");
    put('packages/lint/mock-allowlist.json', '{"files":["src/old.test.ts","src/sneaky.test.ts"]}\n');
    git('add', '.');
    git('commit', '-qm', 'mock and entry together');
    for (const where of ['on a branch, against the merge base', 'on main, against the commit before']) {
      if (where.startsWith('on main')) git('checkout', '-q', '-B', 'main');
      const r = wired();
      assert.equal(r.status, 1, `${where}: ${r.out}`);
      assert.match(r.out, /src\/sneaky\.test\.ts: added to the allowlist; it only shrinks/);
    }
  });
});
