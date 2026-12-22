import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';
import { init, kitFindings, main, readLock, sync } from './kit.ts';
import { checkLaws } from './laws.ts';
import { offeredSkills, skillIndex, skillsProblem, skillText } from './skills.ts';

const params = { name: 'client', role: 'client', liveHosts: [], trunks: ['main'], owners: ['@example-org/owners'] } as const;
const offered = [...offeredSkills(KIT_ROOT)];
const names = offered.map(([name]) => name);
const agents = (dir: string): string => readFileSync(join(dir, 'AGENTS.md'), 'utf8');

test('every offered skill prints commands that work from another repo', () => {
  assert.ok(names.length > 0);
  for (const name of names) {
    const text = skillText(KIT_ROOT, name);
    assert.doesNotMatch(text, /\$\{?FLEET\b|global-|^---$/m, name);
    const paths = [...text.matchAll(/(?<![\w/.$}])((?:\/|packages\/|skills\/|evals\/|bin\/|corpus\/)[\w./-]*[\w/])/g)].map((m) => m[1] ?? '');
    for (const path of paths) {
      if (path.startsWith(KIT_ROOT)) assert.ok(existsSync(path), `${name} names ${path}, which is not in the kit`);
      else assert.ok(path.startsWith('/') || !existsSync(join(KIT_ROOT, path)), `${name} names ${path} without $FLEET: that file is only in the kit`);
    }
  }
});

test('an index of every offered skill fits the AGENTS.md limit and copies nothing into the repo', (t) => {
  const dir = makeTmp(t, 'skills-all');
  init(dir, { ...params, skills: names }, { git: false });
  assert.deepEqual(checkLaws(dir), []);
  for (const [name, when] of offered) assert.ok(agents(dir).includes(`- \`${name}\`: ${when}\n`), name);
  assert.equal(existsSync(join(dir, '.agents/skills')), false);
});

test('a repo that names no skill gets the same AGENTS.md as before', (t) => {
  assert.equal(skillIndex(KIT_ROOT, []), '');
  const dir = makeTmp(t, 'skills-none');
  init(dir, params, { git: false });
  assert.doesNotMatch(agents(dir), /## Skills/);
});

test('sync sets, keeps and clears the chosen skills, and a hand edit of the index is drift', (t) => {
  const dir = makeTmp(t, 'skills-sync');
  init(dir, params, { git: false });
  const chosen = names.slice(0, 2);
  assert.deepEqual(sync(dir, false, chosen).updated, ['AGENTS.md']);
  assert.deepEqual(sync(dir).updated, [], 'a plain sync keeps the choice');
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  assert.deepEqual(lock.params.skills, chosen);
  const stamped = agents(dir);
  put(dir, { 'AGENTS.md': stamped.replace(chosen[0] ?? '', 'other') });
  assert.ok(kitFindings(dir, lock).some((f) => f.rule === 'kit/drift' && f.file === 'AGENTS.md'));
  put(dir, { 'AGENTS.md': stamped });
  sync(dir, false, []);
  assert.doesNotMatch(agents(dir), /## Skills/);
});

test('the command line sets the skills on init and changes them on sync', async (t) => {
  const dir = makeTmp(t, 'skills-cli'), [first = '', second = ''] = names;
  assert.equal(await main(['init', dir, '--name', 'client', '--no-git', '--skills', `${first}, ${second}`]), 0);
  assert.ok(agents(dir).includes(`\`${first}\``) && agents(dir).includes(`\`${second}\``));
  assert.equal(await main(['sync', dir, '--skills', second]), 0);
  assert.ok(!agents(dir).includes(`\`${first}\``) && agents(dir).includes(`\`${second}\``));
});

test('an unknown, repeated or malformed skill is refused before anything is written', (t) => {
  for (const bad of [['no-such-skill'], ['../../etc'], [names[0], names[0]], [7], 'ui-hub']) assert.notEqual(skillsProblem(KIT_ROOT, bad), null);
  const dir = makeTmp(t, 'skills-bad');
  assert.throws(() => init(dir, { ...params, skills: ['no-such-skill'] }, { git: false }), /does not offer/);
  assert.equal(existsSync(join(dir, 'kit.lock')), false);
  init(dir, params, { git: false });
  const before = agents(dir);
  assert.throws(() => sync(dir, false, ['no-such-skill']), /does not offer/);
  assert.equal(agents(dir), before);
  const lock = readLock(dir);
  assert.ok(typeof lock !== 'string');
  put(dir, { 'kit.lock': { ...lock, params: { ...lock.params, skills: ['no-such-skill'] } } });
  assert.match(String(readLock(dir)), /does not offer/);
});

test('the stamped launcher prints a skill from the pinned kit, lists skills, and exits 2 on an unknown name', (t) => {
  // The launcher runs only a clean checkout at the pinned commit, so give it this work tree as one.
  const kit = join(makeTmp(t, 'skills-kit'), 'kit'), dir = makeTmp(t, 'skills-client');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const files = git(KIT_ROOT, 'ls-files', '-co', '--exclude-standard', '--deduplicate', 'bin', 'packages', 'skills', '.agents', 'package.json');
  const input = files.split('\n').filter((f) => existsSync(join(KIT_ROOT, f))).join('\n');
  execFileSync('tar', ['-C', KIT_ROOT, '-cf', join(dir, 'kit.tar'), '-T', '-'], { input });
  put(kit, { '.gitignore': 'node_modules\n' });
  execFileSync('tar', ['-C', kit, '-xf', join(dir, 'kit.tar')]);
  git(kit, 'init', '-q', '-b', 'main');
  git(kit, 'add', '-A');
  git(kit, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'kit');
  const client = join(dir, 'client');
  const node = (...args: string[]) => spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, SISO_KIT: kit } });
  init(client, { ...params, skills: names }, { git: false, bedrock: kit });
  const run = (...args: string[]) => node(join(client, '.agents/siso-kit.ts'), 'skill', ...args);
  const name = names[0] ?? '';
  const printed = run(name);
  assert.equal(printed.stderr, '');
  assert.equal(printed.stdout, skillText(kit, name));
  assert.deepEqual(run().stdout.trim().split('\n').map((line) => line.split(' ')[0]), names);
  for (const args of [['no-such-skill'], ['../ui-hub'], [name, 'extra']]) assert.equal(run(...args).status, 2, args.join(' '));
});
