// module-pr E2E over temp git repos: an upstream, a client that copied a module and edited it, and a stand-in `gh`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { addGraftModule } from './adopt.ts';
import { upgradeModulesByPr } from './module-pr.ts';

const git = (cwd: string, ...args: string[]): string => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();

const writeLock = (dir: string, bedrockRef: string): void => {
  const params = { name: 'c', role: 'client', liveHosts: [], trunks: [], owners: [] };
  const where = { kitRoot: '../siso-ecosystem', bedrock: '../siso-ecosystem' };
  writeFileSync(join(dir, 'kit.lock'), JSON.stringify({ schema: 'siso.kit-lock/2', kitVersion: '1.0.0', ...where, bedrockRef, params, files: {} }));
};
function repo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-autoupdate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', '');
  git(dir, 'config', 'user.name', 'kit');
  writeFileSync(join(dir, 'kit-file.txt'), 'v1\n');
  writeLock(dir, 'a'.repeat(40));
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** A kit checkout with a bare remote: `push` publishes HEAD so it is on a remote-tracking branch. */
function kitRepo(t: TestContext): { dir: string; head: () => string; push: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'siso-edge-kit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git'), dir = join(root, 'kit');
  spawnSync('git', ['init', '-q', '--bare', remote]);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', '');
  git(dir, 'config', 'user.name', 'kit');
  git(dir, 'remote', 'add', 'origin', remote);
  writeFileSync(join(dir, 'k.txt'), 'kit\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'kit');
  return { dir, head: () => git(dir, 'rev-parse', 'HEAD'), push: () => { git(dir, 'push', '-q', 'origin', 'main'); git(dir, 'fetch', '-q', 'origin'); } };
}

const CHECK = "import assert from 'node:assert/strict';\nimport { first } from './vaccine.ts';\nassert.ok(first > 0);\n";
const source = (first: number, last: number): string => `export const first = ${first};\n\nexport const middle = 0;\n\nexport const last = ${last};\n`;

/** An upstream and a client of it, both with a bare origin, and a stand-in `gh` that records each pull request it is asked for. */
function clientOfModules(t: TestContext) {
  const kit = kitRepo(t), client = repo(t), bare = mkdtempSync(join(tmpdir(), 'siso-client-origin-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  const release = (code: string): void => {
    mkdirSync(join(kit.dir, 'packages/vaccines'), { recursive: true });
    writeFileSync(join(kit.dir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    writeFileSync(join(kit.dir, 'packages/vaccines/vaccine.ts'), code);
    writeFileSync(join(kit.dir, 'packages/vaccines/vaccine.test.ts'), CHECK);
    git(kit.dir, 'add', '-A'); git(kit.dir, 'commit', '-qm', 'release'); kit.push();
  };
  release(source(1, 1));
  addGraftModule('vaccines', client, kit.dir);
  const mine = join(client, 'ops/graft/vaccines/vaccine.ts');
  const save = (code: string): void => {
    writeFileSync(mine, code);
    git(client, 'add', '-A'); git(client, 'commit', '-qm', 'client'); git(client, 'push', '-q', 'origin', 'main');
  };
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  git(client, 'remote', 'add', 'origin', bare);
  save(readFileSync(mine, 'utf8'));
  const gh = join(bare, 'gh'), asked = join(bare, 'asked');
  writeFileSync(gh, [
    '#!/bin/sh',
    `[ "$2" = list ] && { cat "${bare}/open" 2>/dev/null; exit 0; }`,
    `[ -f "${bare}/down" ] && exit 1`,
    `printf '%s\\n' "$@" > "${asked}"`,
    `echo https://example.invalid/pull/1 | tee "${bare}/open"`,
  ].join('\n'), { mode: 0o755 });
  const upgrade = () => upgradeModulesByPr(client, { kitRoot: kit.dir, gh });
  const branches = (): string => git(bare, 'branch', '--list', 'upstream/*');
  return { kit, client, bare, release, save, mine, upgrade, branches, asked: () => readFileSync(asked, 'utf8').split('\n') };
}

test('a new upstream version arrives as a tested pull request that keeps the client\'s edit, once', (t) => {
  const c = clientOfModules(t);
  assert.deepEqual([c.upgrade().reason, c.branches()], ['UP_TO_DATE', '']);
  c.save(source(1, 9));
  c.release(source(2, 1));
  writeFileSync(join(c.client, 'wip.txt'), 'another agent is mid-edit\n');
  const r = c.upgrade();
  assert.deepEqual([r.ok, r.draft, r.url], [true, false, 'https://example.invalid/pull/1'], r.reason);
  assert.deepEqual([r.upgraded, r.kept], [['vaccines'], ['ops/graft/vaccines/vaccine.ts']]);
  assert.equal(git(c.bare, 'show', `${r.branch ?? ''}:ops/graft/vaccines/vaccine.ts`), source(2, 9).trim());
  assert.ok(c.asked().includes(r.branch ?? '') && !c.asked().includes('--draft'));
  assert.deepEqual([git(c.client, 'status', '--porcelain'), git(c.client, 'branch', '--list', 'upstream/*')], ['?? wip.txt', '']);
  assert.equal(readFileSync(c.mine, 'utf8'), source(1, 9), 'the checked-out copy is not touched');
  c.release(source(3, 1));
  assert.deepEqual([c.upgrade().reason, c.branches().split('\n').length], ['ALREADY_OPEN', 1], 'the next version waits for this one');
});

test('a pull request a person must settle is a draft: both sides marked, or a module test that fails', (t) => {
  const c = clientOfModules(t);
  c.save(source(5, 1));
  c.release(source(2, 1));
  const r = c.upgrade();
  assert.deepEqual([r.ok, r.draft, r.conflicts?.length], [true, true, 1], r.reason);
  assert.match(git(c.bare, 'show', `${r.branch ?? ''}:ops/graft/vaccines/vaccine.ts`), /<<<<<<< yours\nexport const first = 5;/);
  assert.ok(c.asked().includes('--draft') && c.asked().some((line) => line.includes('To settle here')));

  const red = clientOfModules(t);
  red.release(source(-1, 1));
  assert.deepEqual([red.upgrade().draft, red.asked().some((line) => line.includes('Tests that fail'))], [true, true]);
});

test('a pull request that could not be opened leaves no branch behind, so the next run can try again', (t) => {
  const c = clientOfModules(t);
  c.release(source(2, 1));
  writeFileSync(join(c.bare, 'down'), '');
  assert.deepEqual([c.upgrade().ok, c.branches(), git(c.client, 'branch', '--list', 'upstream/*')], [false, '', '']);
  rmSync(join(c.bare, 'down'));
  assert.equal(c.upgrade().ok, true);
  assert.equal(upgradeModulesByPr(repo(t), { kitRoot: c.kit.dir }).ok, false, 'a client with no origin says so');
});
