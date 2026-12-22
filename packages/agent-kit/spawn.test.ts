// spawn on real temp dirs: one spec births a home from a template (vars and defaults, .tmpl dropped, _parent beside the
// home, skills from flat and grouped roots), a rerun keeps what the agent improved, every planted bad spec refuses before
// a byte is written, and every shipped template renders under its caps and teaches the improve loop.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { listFiles } from '../rewrite-gates/index.ts';
import { makeTmp, put, runTs } from '../../test-support/support.ts';
import { BOOT_MAX_BYTES } from './index.ts';
import { SPAWN_SCHEMA, spawnAgent, TEMPLATES_DIR } from './spawn.ts';

const CLI = 'bin/siso-agent-kit.ts';
const AT = '2026-12-13T08:00:00.000Z';

function world(t: TestContext) {
  const dir = makeTmp(t, 'spawn');
  put(dir, {
    'tpl/desk/CLAUDE.md.tmpl': '@AGENTS.md\n',
    'tpl/desk/AGENTS.md.tmpl': '# {{title}} desk\nOwner {{person}}; id {{id}}, kind {{kind}}, born {{date}} at {{home}}.\nNotes: {{notes|none yet}}\n',
    'tpl/desk/.claude/settings.json.tmpl': '{ "claudeMdExcludes": ["{{workspace}}/CLAUDE.md"] }\n',
    'tpl/desk/_parent/CLAUDE.md.tmpl': '# Rules for {{person}} in {{family}}\n',
    'roots/flat/alpha/SKILL.md': '# alpha\n',
    'roots/hub/group-a/beta/SKILL.md': '# beta\n',
  });
  const home = join(dir, 'homes/desk-one');
  const spec = {
    schema: SPAWN_SCHEMA, id: 'desk-one', kind: 'desk', home, vars: { title: 'Desk One', person: 'Pat', family: 'Desks', workspace: '/w' },
    skills: ['alpha', 'beta', 'alpha'], skillRoots: [join(dir, 'roots/missing'), join(dir, 'roots/flat'), join(dir, 'roots/hub')],
  };
  return { dir, home, spec, opts: { templates: join(dir, 'tpl'), at: AT } };
}

test('spawn renders a home: vars and defaults, .tmpl dropped, _parent beside it, skills from flat and grouped roots, spec kept', (t) => {
  const { dir, home, spec, opts } = world(t);
  const r = spawnAgent(spec, opts);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  const boot = `# Desk One desk\nOwner Pat; id desk-one, kind desk, born 2026-12-13 at ${home}.\nNotes: none yet\n`;
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), boot);
  assert.equal(readFileSync(join(home, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.claude/settings.json'), 'utf8')), { claudeMdExcludes: ['/w/CLAUDE.md'] });
  assert.equal(readFileSync(join(dir, 'homes/CLAUDE.md'), 'utf8'), '# Rules for Pat in Desks\n');
  assert.equal(existsSync(join(home, '_parent')), false);
  assert.equal(readlinkSync(join(home, '.claude/skills/alpha')), join(dir, 'roots/flat/alpha'));
  assert.equal(readlinkSync(join(home, '.claude/skills/beta')), join(dir, 'roots/hub/group-a/beta'));
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'agent.json'), 'utf8')), spec);
  assert.deepEqual(listFiles(home).toSorted(), ['.agent-kit/spawn.json', '.claude/settings.json', 'AGENTS.md', 'CLAUDE.md', 'agent.json'].toSorted());
  assert.equal(r.written.length, 7, 'four rendered files, agent.json and two links (a repeated skill links once)');
  assert.deepEqual(r.kept, []);
});

test('launch rides along into agent.json untouched, whatever it holds; a home without launch has none; bin/ files are executable', (t) => {
  const { dir, home, spec, opts } = world(t);
  put(dir, { 'tpl/desk/bin/refresh.tmpl': '#!/bin/sh\necho {{id}}\n' });
  const launch = { provider: 'claudeAgent', model: 'claude-opus-5-5', effort: 'high', group: { id: 'g-advisors', name: 'SISO · Advisors' },
    future: { nested: [1, 'two', null, { deep: true }] } };
  const r = spawnAgent({ ...spec, launch }, opts);
  assert.deepEqual(r.errors, []);
  assert.equal(readFileSync(join(home, 'agent.json'), 'utf8'), `${JSON.stringify({ ...spec, launch }, null, 2)}\n`, 'byte for byte, key order kept');
  assert.equal(statSync(join(home, 'bin/refresh')).mode & 0o777, 0o755);
  assert.equal(statSync(join(home, 'AGENTS.md')).mode & 0o111, 0, 'only bin/ is executable');
  const plain = join(dir, 'homes/desk-two');
  assert.equal(spawnAgent({ ...spec, id: 'desk-two', home: plain }, opts).ok, true);
  assert.equal('launch' in (JSON.parse(readFileSync(join(plain, 'agent.json'), 'utf8')) as Record<string, unknown>), false);
});

test('a rerun keeps every file the agent improved, repairs only what is missing, and a sibling reuses the family rules', (t) => {
  const { dir, home, spec, opts } = world(t);
  assert.equal(spawnAgent(spec, opts).ok, true);
  writeFileSync(join(home, 'AGENTS.md'), '# improved by its agent\n');
  rmSync(join(home, '.claude/skills/alpha'));
  const again = spawnAgent(spec, opts);
  assert.deepEqual(again.written, [join(home, '.claude/skills/alpha')]);
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '# improved by its agent\n');
  assert.equal(again.kept.length, 4);
  const sibling = { ...spec, id: 'desk-two', home: join(dir, 'homes/desk-two'), vars: { title: 'Desk Two', person: 'Pat', workspace: '/w' } };
  const two = spawnAgent(sibling, opts);
  assert.deepEqual(two.errors, [], 'the kept family file is not re-rendered, so its {{family}} needs no value');
  assert.deepEqual(two.kept, [join(dir, 'homes/CLAUDE.md')]);
  assert.equal(readFileSync(join(dir, 'homes/CLAUDE.md'), 'utf8'), '# Rules for Pat in Desks\n');
});

test('a dry run plans the same writes and touches nothing', (t) => {
  const { dir, spec, opts } = world(t);
  const r = spawnAgent(spec, { ...opts, dryRun: true });
  assert.equal(r.ok, true);
  assert.equal(r.written.length, 7);
  assert.equal(existsSync(join(dir, 'homes')), false);
});

test('every planted bad spec refuses whole, before a byte is written', (t) => {
  const { dir, spec, opts } = world(t);
  const cases: readonly (readonly [string, unknown, RegExp])[] = [
    ['not an object', [spec], /schema must be/],
    ['unknown key', { ...spec, extra: 1 }, /unknown key "extra"/],
    ['launch not an object', { ...spec, launch: 'claudeAgent' }, /launch must be a JSON object/],
    ['launch a list', { ...spec, launch: [{ provider: 'claudeAgent' }] }, /launch must be a JSON object/],
    ['launch null', { ...spec, launch: null }, /launch must be a JSON object/],
    ['wrong schema', { ...spec, schema: 'siso.agent-spawn/0' }, /schema must be siso\.agent-spawn\/1/],
    ['path-like id', { ...spec, id: '../desk' }, /id must be a lowercase agent id/],
    ['unknown kind', { ...spec, kind: 'nope' }, /kind must name a template dir/],
    ['path-like kind', { ...spec, kind: '../tpl/desk' }, /kind must name a template dir/],
    ['relative home', { ...spec, home: 'homes/desk-one' }, /home must be an absolute path/],
    ['vars not strings', { ...spec, vars: { ...spec.vars, title: 3 } }, /vars must map names to strings/],
    ['skills not a list', { ...spec, skills: 'alpha' }, /skills \(skill ids\) and skillRoots/],
    ['skill roots not a list', { ...spec, skillRoots: join(dir, 'roots/flat') }, /skills \(skill ids\) and skillRoots/],
    ['traversal skill id', { ...spec, skills: ['../../etc'] }, /skills \(skill ids\) and skillRoots/],
    ['missing value', { ...spec, vars: { person: 'Pat', family: 'Desks', workspace: '/w' } }, /desk\/AGENTS\.md: no value for \{\{title\}\}/],
    ['missing skill', { ...spec, skills: ['ghost'] }, /skill ghost: no <root>\/\[group\/\]ghost\/SKILL\.md/],
    ['value breaks JSON', { ...spec, vars: { ...spec.vars, workspace: 'a"b' } }, /desk\/\.claude\/settings\.json: not strict JSON once rendered/],
    ['boot file over cap', { ...spec, vars: { ...spec.vars, title: 'x'.repeat(BOOT_MAX_BYTES) } }, /AGENTS\.md is \d+ bytes, over the 4096-byte boot cap/],
  ];
  for (const [name, bad, why] of cases) {
    const r = spawnAgent(bad, opts);
    assert.equal(r.ok, false, name);
    assert.match(r.errors.join('\n'), why, name);
    assert.deepEqual([r.written, r.kept], [[], []], name);
  }
  assert.equal(existsSync(join(dir, 'homes')), false, 'no refused spawn wrote anything');
});

test('every shipped template renders under its caps and teaches the improve loop', (t) => {
  const dir = makeTmp(t, 'spawn-shipped');
  put(dir, { 'skills/probe/SKILL.md': '# probe\n' });
  const kinds = readdirSync(TEMPLATES_DIR);
  assert.ok(kinds.includes('advisor'));
  for (const kind of kinds) {
    const text = listFiles(join(TEMPLATES_DIR, kind)).map((f) => readFileSync(join(TEMPLATES_DIR, kind, f), 'utf8')).join('\n');
    const vars = Object.fromEntries([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => [m[1] ?? '', `the ${m[1] ?? ''} value`]));
    const home = join(dir, 'homes', kind);
    const r = spawnAgent({ schema: SPAWN_SCHEMA, id: `${kind}-probe`, kind, home, vars, skills: ['probe'], skillRoots: [join(dir, 'skills')] }, { at: AT });
    assert.deepEqual(r.errors, [], kind);
    for (const boot of [join(home, 'AGENTS.md'), join(dir, 'homes/CLAUDE.md')]) {
      assert.match(readFileSync(boot, 'utf8'), /improved\s+by\s+the\s+agents\s+that\s+use\s+(it|them)/, `${kind}: ${boot} teaches the improve loop`);
    }
    assert.match(readFileSync(join(home, 'LOG.md'), 'utf8'), /`kit:` line/, `${kind}: the log names the feedback line`);
    rmSync(join(dir, 'homes/CLAUDE.md'));
  }
});

test('the CLI spawns from a spec file, dry-runs without writing, and refuses a bad spec (exit 1) or no spec (exit 2)', (t) => {
  const { dir, home, spec } = world(t);
  const file = join(dir, 'agent.json');
  writeFileSync(file, JSON.stringify(spec));
  const tpl = ['--templates', join(dir, 'tpl')];
  const dry = runTs(CLI, ['spawn', file, ...tpl, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would write .*AGENTS\.md/);
  assert.match(dry.stdout, /OK spawn: 7 new, 0 kept\n$/);
  assert.equal(existsSync(home), false);
  const real = runTs(CLI, ['spawn', file, ...tpl, '--json']);
  assert.equal(real.status, 0, real.stderr);
  assert.equal(JSON.parse(real.stdout).written.length, 7);
  assert.equal(readFileSync(join(home, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
  writeFileSync(file, JSON.stringify({ ...spec, id: 'Bad Id' }));
  const bad = runTs(CLI, ['spawn', file, ...tpl]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /REFUSED spawn: 0 new, 0 kept/);
  assert.equal(runTs(CLI, ['spawn', file, ...tpl, '--json']).status, 1);
  assert.equal(runTs(CLI, ['spawn']).status, 2);
});

test('the advisor template carries the harvested kit: lessons, fits its caps with full-size vars, and ships a working bin/refresh', (t) => {
  const dir = makeTmp(t, 'spawn-advisor');
  put(dir, { 'skills/probe/SKILL.md': '# probe\n' });
  const text = listFiles(join(TEMPLATES_DIR, 'advisor')).map((f) => readFileSync(join(TEMPLATES_DIR, 'advisor', f), 'utf8')).join('\n');
  const names = new Set([...text.matchAll(/\{\{(\w+)(?:\|[^}]*)?\}\}/g)].map((m) => m[1] ?? ''));
  for (const n of ['id', 'kind', 'home', 'date', 'repos', 'checkouts']) names.delete(n);
  // 1.5x the longest live advisor values (name 5 B, voice 117 B, numbers 120 B): a person's name repeats, so it stays short.
  const size = (n: string): number => (n === 'person' ? 16 : n === 'title' ? 40 : 180);
  const vars = Object.fromEntries([...names].map((n) => [n, `${n} `.repeat(90).slice(0, size(n)).trim()]));
  const home = join(dir, 'homes/probe');
  const r = spawnAgent({ schema: SPAWN_SCHEMA, id: 'probe', kind: 'advisor', home, vars, skills: ['probe'], skillRoots: [join(dir, 'skills')] }, { at: AT });
  assert.deepEqual(r.errors, []);
  const parent = readFileSync(join(dir, 'homes/CLAUDE.md'), 'utf8'), agents = readFileSync(join(home, 'AGENTS.md'), 'utf8');
  const training = readFileSync(join(home, 'TRAINING.md'), 'utf8');
  for (const [file, body] of [['CLAUDE.md', parent], ['AGENTS.md', agents]] as const) assert.ok(Buffer.byteLength(body) <= BOOT_MAX_BYTES, file);
  for (const lesson of [/makes you a job.*walls do/s, /sparse worktree under `_data\/worktrees\/<repo>\/<lane>`/,
    /`t3_thread_list` \(`allProjects`, `titleContains`, at most 15 a page\)/,
    /`t3_thread_search`\s+sees only your own project/, /--limit 400/, /not even `\/tmp`/,
    /`siso-route check` on its launch.*re-task that owner.*claims a lease on its\s+real paths/s]) assert.match(parent, lesson);
  assert.match(training, /unverified: check each/);
  assert.match(training, /or write that there is none/);
  assert.match(readFileSync(join(TEMPLATES_DIR, 'advisor/AGENTS.md.tmpl'), 'utf8'), /\{\{who\|[^}]*records that there is none\.\}\}/, 'the unset default');

  const refresh = join(home, 'bin/refresh');
  assert.equal(statSync(refresh).mode & 0o777, 0o755);
  assert.equal(spawnSync('bash', ['-n', refresh]).status, 0, 'parses');
  assert.equal(spawnSync(refresh, [], { encoding: 'utf8' }).status, 2, 'unset: says what to set and exits 2');
  // A local origin and its clone: the starter reads origin/main for the named path only, offline.
  const git = (cwd: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', ...a], { cwd, encoding: 'utf8' });
  git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(dir, 'clone', '-q', 'origin.git', 'clone');
  put(join(dir, 'clone'), { 'watched/a.txt': 'a\n', 'other/b.txt': 'b\n' });
  git(join(dir, 'clone'), 'add', 'watched');
  git(join(dir, 'clone'), 'commit', '-qm', 'touch the watched path');
  git(join(dir, 'clone'), 'add', 'other');
  git(join(dir, 'clone'), 'commit', '-qm', 'touch another path');
  git(join(dir, 'clone'), 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(refresh, readFileSync(refresh, 'utf8').replace('CHECKOUTS=""', `CHECKOUTS="${join(dir, 'clone')}:watched"`));
  const out = spawnSync(refresh, ['1'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /touch the watched path/);
  assert.doesNotMatch(out.stdout, /touch another path/);
});

test('the caps are exact: a boot file of 4096 bytes and a skill of 120 lines fit, and one more of either refuses', (t) => {
  const { dir, spec, opts } = world(t);
  const refusal = (agents: number, skill: number): string => {
    put(dir, {
      'tpl/desk/AGENTS.md.tmpl': 'x'.repeat(agents), 'tpl/desk/tools/SKILL.md.tmpl': 'line\n'.repeat(skill),
      'tpl/desk/tools/LONG.md.tmpl': 'line\n'.repeat(500),
    });
    return spawnAgent({ ...spec, targets: ['claude'] }, { ...opts, dryRun: true }).errors.join('\n');
  };
  assert.equal(refusal(BOOT_MAX_BYTES, 120), '');
  assert.match(refusal(BOOT_MAX_BYTES + 1, 120), /^AGENTS\.md is 4097 bytes, over the 4096-byte boot cap$/);
  assert.match(refusal(10, 121), /^tools\/SKILL\.md is 121 lines, over the 120-line skill cap$/);
});
