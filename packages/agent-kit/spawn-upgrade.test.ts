// spawn --upgrade on real temp dirs and a real git history of templates: the record spawn writes, an untouched file
// upgraded, an improved one kept, a missing one written, a cap breach refusing everything, the --from baseline for homes
// born before records, a shared family file upgraded once, and a dry run that writes nothing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sha256 } from '../contract/contract.api.ts';
import { listFiles } from '../rewrite-gates/index.ts';
import { makeTmp, put } from '../../test-support/support.ts';
import { main } from './index.ts';
import { kitRef, readSpawnRecord, SPAWN_RECORD, SPAWN_RECORD_SCHEMA, SPAWN_SCHEMA, spawnAgent, templatesAt, upgradeAgent } from './spawn.ts';
import type { UpgradeResult } from './spawn.ts';

const AT = '2026-12-13T08:00:00.000Z';
const V1 = {
  'desk/AGENTS.md.tmpl': '# {{title}} desk v1, born {{date}}\n',
  'desk/CLAUDE.md.tmpl': '@AGENTS.md\n',
  'desk/_parent/CLAUDE.md.tmpl': '# {{family}} family v1\n',
  'desk/bin/refresh.tmpl': '#!/bin/sh\necho v1\n',
};
const V2 = {
  'desk/AGENTS.md.tmpl': '# {{title}} desk v2, born {{date}}\n',
  'desk/CLAUDE.md.tmpl': '@AGENTS.md\nread NOTES.md too\n',
  'desk/_parent/CLAUDE.md.tmpl': '# {{family}} family v2\n',
  'desk/bin/refresh.tmpl': '#!/bin/sh\necho v2\n',
  'desk/NOTES.md.tmpl': '# notes for {{title}}\n',
};

/** A kit whose templates live in git: commit v1 (the ref is returned), then optionally put v2 in the working tree. */
function world(t: TestContext) {
  const dir = makeTmp(t, 'upgrade');
  const kit = join(dir, 'kit'), tpl = join(kit, 'templates');
  const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-C', kit, ...a], { encoding: 'utf8' });
  put(tpl, V1);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'v1');
  const v1 = git('rev-parse', 'HEAD').stdout.trim();
  const spec = (id: string) => ({
    schema: SPAWN_SCHEMA, id, kind: 'desk', home: join(dir, 'homes', id), vars: { title: id, family: 'Desks' }, skills: [], skillRoots: [],
  });
  const toV2 = (extra: Record<string, string> = {}) => put(tpl, { ...V2, ...extra });
  return { dir, tpl, v1, spec, toV2, git };
}
const statuses = (r: UpgradeResult): Record<string, string> => Object.fromEntries(r.files.map((f) => [f.out, f.status]));
const read = (p: string): string => readFileSync(p, 'utf8');

test('spawn records what it rendered: kit ref, kind, birth date and a sha256 per template file, the family file included', (t) => {
  const { dir, tpl, v1, spec } = world(t);
  const home = spec('desk-one').home;
  assert.equal(spawnAgent(spec('desk-one'), { templates: tpl, at: AT }).ok, true);
  const rec = JSON.parse(read(join(home, SPAWN_RECORD))) as Record<string, unknown>;
  assert.deepEqual(rec, {
    schema: SPAWN_RECORD_SCHEMA, ref: v1, kind: 'desk', at: '2026-12-13',
    files: {
      'AGENTS.md': sha256(Buffer.from('# desk-one desk v1, born 2026-12-13\n')), 'CLAUDE.md': sha256(Buffer.from('@AGENTS.md\n')),
      '_parent/CLAUDE.md': sha256(Buffer.from('# Desks family v1\n')), 'bin/refresh': sha256(Buffer.from('#!/bin/sh\necho v1\n')),
    },
  });
  assert.equal(read(join(dir, 'homes/CLAUDE.md')), '# Desks family v1\n');
  assert.equal(kitRef(tpl), v1);
  writeFileSync(join(tpl, 'desk/CLAUDE.md.tmpl'), 'edited\n');
  assert.equal(kitRef(tpl), `${v1}+dirty`, 'a ref names bytes only when the templates are committed');
  assert.equal(kitRef(join(dir, 'homes')), 'unknown');
  // A respawn after deleting one file records the new render and keeps the earlier entries and birth date.
  rmSync(join(home, 'CLAUDE.md'));
  assert.equal(spawnAgent(spec('desk-one'), { templates: tpl, at: '2027-01-01T00:00:00Z', ref: 'r2' }).ok, true);
  const again = readSpawnRecord(home) as { ref: string; at: string; files: Record<string, string> };
  assert.equal(again.ref, 'r2');
  assert.equal(again.at, '2026-12-13');
  assert.equal(again.files['CLAUDE.md'], sha256(Buffer.from('edited\n')));
  assert.equal(again.files['AGENTS.md'], (rec['files'] as Record<string, string>)['AGENTS.md']);
});

test('upgrade: untouched files re-render, an improved one is kept, a missing one is written; a dry run writes nothing; a rerun is a no-op', (t) => {
  const { dir, tpl, spec, toV2 } = world(t);
  const s = spec('desk-one'), home = s.home;
  assert.equal(spawnAgent(s, { templates: tpl, at: AT }).ok, true);
  writeFileSync(join(home, 'AGENTS.md'), '# improved by its agent\n');
  rmSync(join(home, 'bin/refresh'));
  put(home, { 'MAP.md': '# mine, not the template\n' });
  toV2();
  const before = new Map(listFiles(dir).map((f) => [f, readFileSync(join(dir, f))]));

  const dry = upgradeAgent(s, { templates: tpl, dryRun: true });
  assert.deepEqual(dry.errors, []);
  const want = { 'AGENTS.md': 'improved', 'CLAUDE.md': 'upgrade', '_parent/CLAUDE.md': 'upgrade', 'bin/refresh': 'write', 'NOTES.md': 'write' };
  assert.deepEqual(statuses(dry), want);
  for (const [f, bytes] of before) assert.equal(readFileSync(join(dir, f)).equals(bytes), true, `dry run left ${f}`);
  assert.equal(listFiles(dir).length, before.size, 'dry run added nothing');

  const r = upgradeAgent(s, { templates: tpl, ref: 'v2' });
  assert.deepEqual(statuses(r), want);
  assert.equal(read(join(home, 'AGENTS.md')), '# improved by its agent\n');
  assert.equal(read(join(home, 'CLAUDE.md')), '@AGENTS.md\nread NOTES.md too\n');
  assert.equal(read(join(dir, 'homes/CLAUDE.md')), '# Desks family v2\n');
  assert.equal(read(join(home, 'NOTES.md')), '# notes for desk-one\n');
  assert.equal(statSync(join(home, 'bin/refresh')).mode & 0o777, 0o755);
  assert.equal(read(join(home, 'MAP.md')), '# mine, not the template\n', 'files outside the template are never touched');
  assert.equal(listFiles(home).some((f) => f.includes('.agent-kit-')), false, 'no temp file left');
  const rec = readSpawnRecord(home) as { ref: string; files: Record<string, string> };
  assert.equal(rec.ref, 'v2');
  assert.equal(rec.files['CLAUDE.md'], sha256(Buffer.from('@AGENTS.md\nread NOTES.md too\n')));
  assert.equal(rec.files['AGENTS.md'], sha256(Buffer.from('# desk-one desk v1, born 2026-12-13\n')), 'an improved file keeps its last render');

  const rerun = upgradeAgent(s, { templates: tpl });
  assert.deepEqual(statuses(rerun), { ...Object.fromEntries(Object.keys(want).map((k) => [k, 'current'])), 'AGENTS.md': 'improved' });
});

test('upgrade refuses everything on a cap breach, an unfilled hole, a bad record or a kind mismatch', (t) => {
  const { dir, tpl, spec, toV2 } = world(t);
  const s = spec('desk-one'), home = s.home;
  assert.equal(spawnAgent(s, { templates: tpl, at: AT }).ok, true);
  const snapshot = () => new Map(listFiles(dir).map((f) => [f, readFileSync(join(dir, f)).toString('base64')]));
  toV2({ 'desk/AGENTS.md.tmpl': `# ${'x'.repeat(4200)}\n` });
  const before = snapshot();
  const big = upgradeAgent(s, { templates: tpl });
  assert.equal(big.ok, false);
  assert.match(big.errors.join('\n'), /AGENTS\.md is \d+ bytes, over the 4096-byte boot cap/);
  assert.deepEqual(big.files, []);
  assert.deepEqual(snapshot(), before, 'not even the files that were fine were written');

  toV2({ 'desk/NOTES.md.tmpl': '{{nobody}}\n' });
  assert.match(upgradeAgent(s, { templates: tpl }).errors.join('\n'), /desk\/NOTES\.md: no value for \{\{nobody\}\}/);
  toV2({ 'desk/CLAUDE.md.tmpl': '{"a": {{title}}}\n', 'desk/settings.json.tmpl': '{"a": {{title}}}\n' });
  assert.match(upgradeAgent(s, { templates: tpl }).errors.join('\n'), /desk\/settings\.json: not strict JSON once rendered/);
  toV2();
  assert.match(upgradeAgent({ ...s, kind: 'nope' }, { templates: tpl }).errors.join('\n'), /kind must name a template dir/);
  const rec = read(join(home, SPAWN_RECORD));
  writeFileSync(join(home, SPAWN_RECORD), rec.replace('"kind": "desk"', '"kind": "other"'));
  put(tpl, { 'other/AGENTS.md.tmpl': 'x\n' });
  assert.match(upgradeAgent(s, { templates: tpl }).errors.join('\n'), /says kind other, the spec says desk/);
  writeFileSync(join(home, SPAWN_RECORD), '{"schema": "nope"}');
  assert.match(upgradeAgent(s, { templates: tpl }).errors.join('\n'), /is not a siso\.agent-kit-spawn-record\/1 record/);
  assert.match(spawnAgent(s, { templates: tpl }).errors.join('\n'), /is not a siso\.agent-kit-spawn-record\/1 record/, 'spawn refuses a bad record too');
  assert.equal(read(join(home, SPAWN_RECORD)), '{"schema": "nope"}');
});

test('--from: a home born before records upgrades against the old ref\'s render; without it, nothing is known and all is kept', (t) => {
  const { tpl, v1, spec, toV2 } = world(t);
  const s = spec('desk-one'), home = s.home;
  assert.equal(spawnAgent(s, { templates: tpl, at: AT }).ok, true);
  rmSync(join(home, '.agent-kit'), { recursive: true });
  utimesSync(join(home, 'agent.json'), new Date(AT), new Date(AT)); // the birth date {{date}} rendered with
  writeFileSync(join(home, 'CLAUDE.md'), '@AGENTS.md\n# my own line\n');
  toV2();
  const blind = upgradeAgent(s, { templates: tpl, dryRun: true });
  assert.deepEqual(statuses(blind), {
    'AGENTS.md': 'improved', 'CLAUDE.md': 'improved', '_parent/CLAUDE.md': 'improved', 'bin/refresh': 'improved', 'NOTES.md': 'write',
  });

  const tree = templatesAt(tpl, v1, 'desk') as Map<string, string>;
  assert.deepEqual([...tree.keys()].toSorted(), ['AGENTS.md.tmpl', 'CLAUDE.md.tmpl', '_parent/CLAUDE.md.tmpl', 'bin/refresh.tmpl']);
  const r = upgradeAgent(s, { templates: tpl, from: v1 });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(statuses(r), {
    'AGENTS.md': 'upgrade', 'CLAUDE.md': 'improved', '_parent/CLAUDE.md': 'upgrade', 'bin/refresh': 'upgrade', 'NOTES.md': 'write',
  });
  assert.equal(read(join(home, 'AGENTS.md')), '# desk-one desk v2, born 2026-12-13\n', 'the birth date survives the upgrade');
  assert.equal((readSpawnRecord(home) as { at: string }).at, '2026-12-13');

  assert.match(upgradeAgent(s, { templates: tpl, from: 'no-such-ref' }).errors.join('\n'), /no desk template at no-such-ref/);
  const notGit = makeTmp(t, 'upgrade-nogit');
  put(notGit, V1);
  assert.match((templatesAt(notGit, v1, 'desk') as { error: string }).error, /--from needs a git checkout of the kit/);
});

test('a family file shared by two homes upgrades once: the second home finds it current, not improved', (t) => {
  const { dir, tpl, spec, toV2 } = world(t);
  for (const id of ['desk-one', 'desk-two']) assert.equal(spawnAgent(spec(id), { templates: tpl, at: AT }).ok, true);
  toV2();
  assert.equal(statuses(upgradeAgent(spec('desk-one'), { templates: tpl }))['_parent/CLAUDE.md'], 'upgrade');
  const second = upgradeAgent(spec('desk-two'), { templates: tpl });
  assert.equal(statuses(second)['_parent/CLAUDE.md'], 'current');
  assert.equal(statuses(second)['CLAUDE.md'], 'upgrade');
  assert.equal(read(join(dir, 'homes/CLAUDE.md')), '# Desks family v2\n');
  const rec = readSpawnRecord(spec('desk-two').home) as { files: Record<string, string> };
  assert.equal(rec.files['_parent/CLAUDE.md'], sha256(Buffer.from('# Desks family v2\n')));
});

test('the CLI: spawn --upgrade [--from] [--dry-run] [--json]; --from alone and --upgrade elsewhere are usage errors', (t) => {
  const { dir, tpl, v1, spec, toV2 } = world(t);
  const s = spec('desk-one');
  assert.equal(spawnAgent(s, { templates: tpl, at: AT }).ok, true);
  toV2();
  writeFileSync(join(dir, 'agent.json'), JSON.stringify(s));
  const cli = (...args: string[]) => {
    let out = '', err = '';
    const status = main(args, { out: (x) => { out += x; }, err: (x) => { err += x; } });
    return { status, out, err };
  };
  const dry = cli('spawn', join(dir, 'agent.json'), '--upgrade', '--dry-run', '--templates', tpl);
  assert.equal(dry.status, 0, dry.out + dry.err);
  assert.match(dry.out, /OK spawn --upgrade \(dry run\): 4 upgraded, 0 kept as improved, 1 written, 0 current/);
  assert.match(dry.out, /^ {2}upgrade {2}.*\/homes\/desk-one\/AGENTS\.md$/m);
  assert.equal(read(join(s.home, 'AGENTS.md')), '# desk-one desk v1, born 2026-12-13\n');
  const json = cli('spawn', join(dir, 'agent.json'), '--upgrade', '--from', v1, '--json', '--templates', tpl);
  assert.equal(json.status, 0, json.err);
  assert.equal((JSON.parse(json.out) as UpgradeResult).files.filter((f) => f.status === 'upgrade').length, 4);
  assert.equal(existsSync(join(s.home, 'NOTES.md')), true);
  const bad = cli('spawn', join(dir, 'agent.json'), '--upgrade', '--json', '--templates', join(dir, 'nowhere'));
  assert.equal(bad.status, 1);
  const refused = cli('spawn', join(dir, 'agent.json'), '--upgrade', '--templates', join(dir, 'nowhere'));
  assert.match(refused.out, /^REFUSED spawn --upgrade: 0 upgraded/m);
  assert.equal(cli('spawn', join(dir, 'agent.json'), '--from', v1).status, 2);
  assert.match(cli('doctor', dir, '--upgrade').err, /--upgrade and --from apply only to spawn/);
});
