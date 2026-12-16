// release on real temp dirs: the packed kit runs from outside the repo (sync, doctor, route-check, spawn with skillRoots
// at the release), carries skills/ and templates/ but no tests, pins every file, refuses to overwrite, and the import
// closure follows packages transitively and refuses an import outside packages/.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { listFiles } from '../rewrite-gates/index.ts';
import { KIT_ROOT, makeTmp, put } from '../../test-support/support.ts';
import { checkRelease, cleanHeadRef, importClosure, packRelease, RELEASE_MANIFEST, RELEASE_SCHEMA } from './release.ts';
import { SPAWN_SCHEMA } from './spawn.ts';
import { main } from './index.ts';

/** The CLI in process, so its wiring is covered by this file. */
function kitCli(...args: string[]): { status: number; stdout: string; stderr: string } {
  let stdout = '', stderr = '';
  const status = main(args, { out: (s) => { stdout += s; }, err: (s) => { stderr += s; } });
  return { status, stdout, stderr };
}

const KIT_VERSION = (JSON.parse(readFileSync(join(KIT_ROOT, 'package.json'), 'utf8')) as { version: string }).version;

test('a packed release is self-contained: sync, doctor, route-check and spawn run from it, outside the repo', (t) => {
  const dir = makeTmp(t, 'release');
  const r = packRelease(KIT_ROOT, join(dir, 'releases'), 'r1');
  assert.deepEqual(r.errors, []);
  const rel = join(dir, 'releases/r1');
  assert.equal(r.dir, rel);
  assert.equal(r.kitVersion, KIT_VERSION);
  assert.ok(r.packages.includes('packages/agent-kit') && r.packages.includes('packages/contract'));
  assert.ok(r.skills.includes('ui-hub'), 'skills/ ships');
  for (const f of ['skills/ui-hub/SKILL.md', 'skills/ui-hub/catalogue.json', 'packages/agent-kit/templates/advisor/AGENTS.md.tmpl', 'bin/siso-agent-kit.ts']) {
    assert.equal(existsSync(join(rel, f)), true, f);
  }
  const files = listFiles(rel);
  assert.equal(files.some((f) => f.endsWith('.test.ts')), false, 'no tests ship');
  const manifest = JSON.parse(readFileSync(join(rel, RELEASE_MANIFEST), 'utf8')) as { schema: string; ref: string; files: Record<string, string> };
  assert.equal(manifest.schema, RELEASE_SCHEMA);
  assert.equal(manifest.ref, 'r1');
  assert.deepEqual(Object.keys(manifest.files).toSorted(), files.filter((f) => f !== RELEASE_MANIFEST).toSorted());
  assert.deepEqual(checkRelease(rel), []);
  assert.equal(existsSync(join(dir, 'releases')) && listFiles(join(dir, 'releases')).some((f) => f.startsWith('.staging-')), false, 'no staging left');

  // Run the released CLI, not the repo's: a missing package would fail at import.
  const cli = (...a: string[]) => spawnSync(process.execPath, [join(rel, 'bin/siso-agent-kit.ts'), ...a], { cwd: dir, encoding: 'utf8' });
  put(dir, { 'consumer/README.md': '# consumer\n' });
  const synced = cli('sync', 'consumer', '--source', rel, '--kit-version', KIT_VERSION);
  assert.equal(synced.status, 0, synced.stdout + synced.stderr);
  assert.equal(existsSync(join(dir, 'consumer/.claude/skills/global-ui-hub/catalogue.json')), true);
  assert.equal(cli('doctor', 'consumer', '--upstream', KIT_VERSION).status, 0);
  assert.equal(cli('route-check', 'consumer').status, 0);
  assert.equal(cli('release-check', rel).status, 0);

  const home = join(dir, 'homes/probe');
  const spec = { schema: SPAWN_SCHEMA, id: 'probe', kind: 'advisor', home,
    vars: { title: 'Probe', person: 'Pat', domain: 'd', wants: 'w', focus: 'f', workspace: dir, leads: '- none' },
    skills: ['ui-hub'], skillRoots: [join(rel, 'skills')] };
  writeFileSync(join(dir, 'agent.json'), JSON.stringify(spec));
  const born = cli('spawn', 'agent.json');
  assert.equal(born.status, 0, born.stdout + born.stderr);
  assert.equal(readlinkSync(join(home, '.claude/skills/ui-hub')), join(rel, 'skills/ui-hub'), 'skillRoots point at the release');
  assert.equal(existsSync(join(home, 'TRAINING.md')), true, 'the released templates render');
});

test('a release is immutable, refuses unsafe refs, and release-check finds a tampered, missing or extra file', (t) => {
  const dir = makeTmp(t, 'release-guard');
  const dest = join(dir, 'releases');
  assert.equal(packRelease(KIT_ROOT, dest, 'r1').ok, true);
  const again = packRelease(KIT_ROOT, dest, 'r1');
  assert.equal(again.ok, false);
  assert.match(again.errors.join('\n'), /releases are immutable/);
  for (const bad of ['../escape', '.hidden', 'a/b', '']) assert.equal(packRelease(KIT_ROOT, dest, bad).ok, false, bad);
  assert.deepEqual(listFiles(dest).map((f) => f.split('/')[0]).filter((d, i, a) => a.indexOf(d) === i), ['r1'], 'refusals wrote nothing');

  const rel = join(dest, 'r1');
  appendFileSync(join(rel, 'skills/ui-hub/SKILL.md'), 'x');
  writeFileSync(join(rel, 'packages/agent-kit/stray.ts'), '');
  const bytes = readFileSync(join(rel, 'package.json'));
  writeFileSync(join(rel, 'package.json'), '');
  assert.deepEqual(checkRelease(rel).toSorted(), [
    'package.json differs from its pin', 'packages/agent-kit/stray.ts is not in release.json', 'skills/ui-hub/SKILL.md differs from its pin']);
  writeFileSync(join(rel, 'package.json'), bytes);
  const cli = kitCli('release-check', rel);
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /REFUSED release-check/);
});

test('the import closure follows packages to a fixpoint, skips tests, and refuses imports outside packages/', (t) => {
  const kit = makeTmp(t, 'closure');
  put(kit, {
    'bin/siso-agent-kit.ts': "import { a } from '../packages/a/index.ts';\nexport { a };\n",
    'packages/a/index.ts': "export { b as a } from '../b/b.ts';\n",
    'packages/a/a.test.ts': "import '../only-tests/x.ts';\n",
    'packages/b/b.ts': "export const b = await import('../c/c.ts');\n",
    'packages/c/c.ts': "import type { T } from './t.ts';\nexport const c = 1 as unknown as T;\n",
    'packages/c/t.ts': 'export type T = number;\n',
    'packages/unused/u.ts': 'export {};\n',
  });
  assert.deepEqual(importClosure(kit), { packages: ['packages/a', 'packages/b', 'packages/c'], errors: [] });
  put(kit, {
    'package.json': { version: '1.0.0' }, 'skills/s/SKILL.md': '# s\n', 'skills/README.md': 'not a skill\n', 'packages/x/SKILL.md': '# not in skills/\n',
  });
  const ok = packRelease(kit, join(kit, '.out/deep/er/releases'), 'r0');
  assert.deepEqual(ok.errors, [], 'a fresh nested releases dir is created');
  assert.deepEqual(ok.skills, ['s'], 'skills are skills/<name>/SKILL.md, nothing else');
  assert.deepEqual(ok.packages, ['packages/a', 'packages/b', 'packages/c']);
  assert.equal(existsSync(join(kit, '.out/deep/er/releases/r0/packages/unused')), false, 'an unreached package stays out');
  assert.equal(existsSync(join(kit, '.out/deep/er/releases/r0/packages/a/a.test.ts')), false);
  put(kit, { 'packages/c/leak.ts': "import '../../test-support/support.ts';\n" });
  assert.match(importClosure(kit).errors.join('\n'), /packages\/c\/leak\.ts imports \.\.\/\.\.\/test-support\/support\.ts, outside packages\//);
  const r = packRelease(kit, join(kit, '.out/releases'), 'r1');
  assert.equal(r.ok, false, 'a closure error refuses the whole release');
  assert.equal(existsSync(join(kit, '.out/releases/r1')), false);
});

test('a copy that fails mid-pack leaves no staging dir and no release; a dir without release.json is refused', (t) => {
  const kit = makeTmp(t, 'release-fail');
  put(kit, { 'bin/siso-agent-kit.ts': 'export {};\n', 'package.json': { version: '1.0.0' }, 'skills/s/SKILL.md': '# s\n', 'skills/s/locked.txt': 'x\n' });
  chmodSync(join(kit, 'skills/s/locked.txt'), 0o000);
  const dest = join(kit, 'releases');
  const r = packRelease(kit, dest, 'r1');
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /EACCES|permission denied/i);
  assert.deepEqual(listFiles(dest), [], 'staging removed, no release');
  mkdirSync(join(kit, 'not-a-release'));
  assert.deepEqual(checkRelease(join(kit, 'not-a-release')), [`${RELEASE_MANIFEST} is missing or invalid`]);
});

test('cleanHeadRef names HEAD only when bin, packages and skills are committed; the CLI packs with --ref and says what it shipped', (t) => {
  const repo = makeTmp(t, 'release-head');
  const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-C', repo, ...a], { encoding: 'utf8' });
  assert.match(String((cleanHeadRef(repo) as { error?: string }).error), /not a git checkout|no HEAD commit/);
  git('init', '-q');
  put(repo, { 'bin/siso-agent-kit.ts': 'export {};\n', 'package.json': { version: '1.0.0' }, 'packages/a/a.ts': 'export {};\n', 'README.md': '# r\n' });
  assert.match(String((cleanHeadRef(repo) as { error?: string }).error), /uncommitted changes/, 'untracked shipped files are not a ref');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const head = git('rev-parse', 'HEAD').stdout.trim();
  assert.deepEqual(cleanHeadRef(repo), { ref: head });
  appendFileSync(join(repo, 'README.md'), 'edit outside the shipped paths\n');
  assert.deepEqual(cleanHeadRef(repo), { ref: head });
  appendFileSync(join(repo, 'packages/a/a.ts'), '// edit\n');
  assert.match(String((cleanHeadRef(repo) as { error?: string }).error), /uncommitted changes under bin, packages or skills/);

  const dest = join(repo, 'releases');
  const human = kitCli('release', dest, '--ref', 'cli1');
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.match(human.stdout,
    new RegExp(`^OK release cli1 \\(${KIT_VERSION.replaceAll('.', '\\.')}\\): \\d+ files, \\d+ packages, \\d+ skills -> ${join(dest, 'cli1')}\\n$`));
  const json = kitCli('release', dest, '--ref', 'cli2', '--json');
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout) as { ok: boolean; dir: string; skills: string[] };
  assert.equal(parsed.ok && parsed.dir === join(dest, 'cli2') && parsed.skills.includes('ui-hub'), true);
  assert.equal(kitCli('release', dest, '--ref', 'cli2', '--json').status, 1, 'a repeat ref refuses');
  const usage = kitCli('nope');
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /siso-agent-kit\.ts release <releases-dir> \[--ref <sha>\]/);
  assert.match(usage.stderr, /siso-agent-kit\.ts release-check <release-dir>/);
});
