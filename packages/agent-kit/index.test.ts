// The agent-kit CLI in process: every command it still has, each verdict's exit code (0 green, 1 a finding, 2 a usage problem),
// and what it prints for a person and for --json.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeTmp, put } from '../../test-support/support.ts';
import { main } from './index.ts';
import { SPAWN_SCHEMA } from './spawn.ts';

const cli = (...argv: string[]): { readonly code: number; readonly out: string; readonly err: string } => {
  let out = '', err = '';
  const code = main(argv, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return { code, out, err };
};

test('a usage problem exits 2 and shows every command', () => {
  const none = cli();
  assert.equal(none.code, 2);
  assert.match(none.err, /^siso-agent-kit: missing command\nusage: siso-agent-kit\.ts spawn <agent\.json> \| --stdin/);
  const shown = [...none.err.matchAll(/siso-agent-kit\.ts ([a-z-]+)/g)].map((m) => m[1]);
  assert.deepEqual(shown, ['spawn', 'spawn', 'store', 'reason-check', 'release', 'release-check']);
  for (const [argv, why] of [
    [['adopt'], /unknown command "adopt"/], [['store', 'list', '--nope'], /'--nope'/],
    [['store', 'list', '--upgrade', '--root', '/x'], /--upgrade and --from apply only to spawn/],
    [['spawn', 'a.json', '--from', 'v1'], /--from needs --upgrade/],
    [['reason-check', 'a', 'b'], /takes at most one positional/], [['reason-check'], /needs a JSON file or --stdin/],
    [['release-check'], /takes exactly one directory/], [['store', 'list', '--owner', 'desk'], /needs --root/],
    [['store', 'list', '--root', '/x'], /needs --owner/],
  ] as const) {
    const r = cli(...argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, why);
    assert.equal(r.out, '');
  }
});

test('store: init, put, get and list one owner, and audit the whole store', (t) => {
  const dir = makeTmp(t, 'agent-kit-cli'), root = join(dir, 'store'), at = ['--root', root, '--owner', 'desk'];
  put(dir, { 'store/.keep': '', 'plan.json': [{ step: 'ship it', status: 'doing' }], 'bad.json': [{ nope: 1 }], 'broken.json': '{' });
  assert.match(cli('store', 'init', ...at).out, /^OK store desk: created .*plan/);
  assert.equal(cli('store', 'init', ...at).out, 'OK store desk: created nothing\n');
  assert.deepEqual(cli('store', 'put', ...at, '--slot', 'plan', '--file', join(dir, 'plan.json')), { code: 0, out: 'OK store put desk/plan\n', err: '' });
  const got = cli('store', 'get', ...at, '--slot', 'plan');
  assert.equal(got.code, 0);
  assert.deepEqual((JSON.parse(got.out) as { items: unknown }).items, [{ step: 'ship it', status: 'doing' }]);
  assert.match(cli('store', 'list', ...at).out, /^plan\t1 item\(s\)\n[\s\S]*\nOK store list desk\n$/);

  const bad = cli('store', 'put', ...at, '--slot', 'plan', '--file', join(dir, 'bad.json'));
  assert.equal(bad.code, 1);
  assert.match(bad.out, /^REFUSED store put desk\/plan\n {2}\S/);
  assert.match(cli('store', 'put', ...at, '--slot', 'plan', '--file', join(dir, 'broken.json')).err, /^siso-agent-kit: not strict JSON: [^\n]*\n$/);
  assert.match(cli('store', 'get', ...at, '--slot', 'passwords').err, /--slot must be one of plan, /);
  assert.match(cli('store', 'drop', ...at, '--slot', 'plan').err, /store takes init, put, get, list or audit/);

  writeFileSync(join(root, 'desk/decisions.json'), 'not json');
  assert.equal(cli('store', 'get', ...at, '--slot', 'decisions').code, 1);
  assert.match(cli('store', 'list', ...at).out, /REFUSED store list desk\n {2}decisions: /);
});

test('store audit reads one owner or all, as lines or as JSON', (t) => {
  const root = makeTmp(t, 'agent-kit-audit');
  for (const owner of ['good', 'spoilt']) cli('store', 'init', '--root', root, '--owner', owner);
  assert.equal(cli('store', 'audit', '--root', root).code, 0);
  writeFileSync(join(root, 'spoilt/plan.json'), 'not json');
  assert.equal(cli('store', 'audit', '--root', root, '--owner', 'good').code, 0);
  const all = cli('store', 'audit', '--root', root);
  assert.equal(all.code, 1);
  assert.match(all.out, /spoilt/);
  const json = JSON.parse(cli('store', 'audit', '--root', root, '--json').out) as { ok: boolean; findings: readonly unknown[] };
  assert.equal(json.ok, false);
  assert.equal(json.findings.length, 1);
});

test('spawn --upgrade keeps an improved file, reads the old template from --from, and says what it did', (t) => {
  const dir = makeTmp(t, 'agent-kit-upgrade'), home = join(dir, 'homes/desk-one'), spec = join(dir, 'agent.json'), tpl = ['--templates', join(dir, 'tpl')];
  put(dir, {
    'tpl/desk/AGENTS.md.tmpl': '# {{title}}\n', 'tpl/desk/NOTES.md.tmpl': 'v1\n',
    'agent.json': { schema: SPAWN_SCHEMA, id: 'desk-one', kind: 'desk', home, vars: { title: 'Desk' }, skills: [], skillRoots: [] },
  });
  assert.match(cli('spawn', spec, ...tpl, '--dry-run').out, /would write [^\n]*AGENTS\.md[\s\S]*OK spawn: /);
  const born = cli('spawn', spec, ...tpl);
  assert.equal(born.code, 0, born.out + born.err);
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '# Desk\n');
  writeFileSync(join(home, 'AGENTS.md'), '# Desk, improved\n');
  writeFileSync(join(dir, 'tpl/desk/NOTES.md.tmpl'), 'v2\n');
  const up = cli('spawn', spec, ...tpl, '--upgrade');
  assert.equal(up.code, 0, up.out + up.err);
  assert.match(up.out, /OK spawn --upgrade: 1 upgraded, 1 kept as improved, 0 written, /);
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), '# Desk, improved\n');
  assert.equal(readFileSync(join(home, 'NOTES.md'), 'utf8'), 'v2\n');
  const from = cli('spawn', spec, ...tpl, '--upgrade', '--from', 'v1');
  assert.equal(from.code, 1);
  assert.match(from.out, /REFUSED [\s\S]*--from needs a git checkout of the kit/);
});

test('reason-check and release-check say what they refuse and why', (t) => {
  const dir = makeTmp(t, 'agent-kit-refuse');
  put(dir, { 'card.json': { falsifier: 'yes' } });
  const card = cli('reason-check', join(dir, 'card.json'));
  assert.equal(card.code, 1);
  assert.match(card.out, /^REFUSED reason card\n[\s\S]*falsifier/);
  const release = cli('release-check', dir);
  assert.equal(release.code, 1);
  assert.match(release.out, /^REFUSED release-check /);
});
