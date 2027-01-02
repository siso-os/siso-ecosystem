// Every repo here is made up: the real ledger is private and never read by a test.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { findInVault, findMain, readLedger, renderFound } from './index.ts';
import type { Found, Ledger, Question, VaultItem } from './index.ts';

const root = mkdtempSync(join(tmpdir(), 'siso-vault-find-'));
after(() => { rmSync(root, { recursive: true, force: true }); });

const ITEMS = [
  { id: 'RV-1', name: 'acme/render', url: 'https://example.invalid/acme/render', license: 'MIT', dimensions: ['build-compiler'], verdict_today: 'DEFER (watch)',
    why_deferred: 'drops a try block\n  in silence', flip_triggers: ['Upstream passes the suite', 'Postgres PG18 lands'] },
  { id: 'RV-2', name: 'left/pulse', url: 'https://example.invalid/left/pulse', license: 'NONE', dimensions: ['cache'], verdict_today: 'LICENSE-BLOCKED',
    why_deferred: 'render cache, no macOS x86_64 build', flip_triggers: ['A license file appears'] },
  { id: 'RV-3', name: 'acme/build-tool', license: 'MIT', dimensions: ['render'], verdict_today: 'SHIP-NOW', why_deferred: 'Linux only', flip_triggers: [] },
];
const FAMILIES = [
  { colliding_name: 'Pulse (2 repos!)', distinct_repos: 'left/pulse (MIT, a queue/bus) · Right/pulse (NO LICENSE) · *(gone/pulse = 404)*' },
  { colliding_name: 'tide (2 repos!)', distinct_repos: 'a/tide (MIT) · b/tide (MIT)' },
];
const TYPED = [{ id: 'T-1', name: 'BranchDB', repo: 'https://example.invalid/branchdb', license: 'MIT', status: 'SKIP', whyDeferred: 'no power-loss test',
  tags: ['cow'], replaces: ['sqlite-triggers'], platforms: ['darwin-arm64', 'linux-x86_64'],
  flipTriggers: [{ type: 'spdx_license', predicate: 'becomes MIT' }] }];

let made = 0;
/** A ledger file, with the file of shared names beside it unless `families` is null. */
function put(ledger: unknown, families: unknown = { schema: 'siso.vault-disambiguations/1', families: FAMILIES }): string {
  const dir = join(root, String(++made));
  mkdirSync(dir);
  writeFileSync(join(dir, 'L.json'), typeof ledger === 'string' ? ledger : JSON.stringify(ledger));
  if (families !== null) writeFileSync(join(dir, 'disambiguations.json'), typeof families === 'string' ? families : JSON.stringify(families));
  return join(dir, 'L.json');
}
const FLAT = { schema: 'siso.revisit-ledger/1', updated_at: '2026-01-02T03:04:05Z', items: ITEMS };
const file = put(FLAT);
const typed = put({ schema: 'siso.revisit-ledger/1', updatedAt: '2026-02-03', entries: TYPED });

const ids = (q: Partial<Question>, from = file): string[] => findInVault(readLedger(from), { words: '', ...q }).hits.map((h) => h.id);
interface Ran { readonly code: number; readonly out: string; readonly err: string }
function run(argv: readonly string[], env: Readonly<Record<string, string>> = { SISO_FRONTIER_LEDGER: file }): Ran {
  const out: string[] = [], err: string[] = [];
  const code = findMain(argv, { out: (l) => { out.push(l); }, err: (l) => { err.push(l); }, env });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('siso-vault find: what matches', () => {
  test('every word must begin a word of the item; name before tag before text', () => {
    assert.deepEqual(ids({ words: 'render' }), ['RV-1', 'RV-3', 'RV-2']);
    assert.deepEqual(ids({ words: 'Render CACHE' }), ['RV-2']);
    assert.deepEqual(ids({ words: 'ender' }), [], 'the middle of a word is no match');
    assert.deepEqual(ids({ words: 'render nowhere' }), []);
    assert.deepEqual(ids({ words: 'acme/build-tool' }), ['RV-3']);
  });

  test('words of a trigger, a status and a platform narrow the answer', () => {
    assert.deepEqual(ids({ trigger: 'pg18' }), ['RV-1']);
    assert.deepEqual(ids({ trigger: 'upstream pg18' }), [], 'both words belong to one trigger');
    assert.deepEqual(ids({ status: 'license-blocked' }), ['RV-2']);
    assert.deepEqual(ids({ words: 'render', status: 'ship' }), ['RV-3']);
    assert.deepEqual(ids({}), ['RV-1', 'RV-2', 'RV-3'], 'an item without a trigger is left out only when one is asked for');
    for (const platform of ['darwin-x64', 'macos-x86_64', 'macOS amd64', 'darwin x86-64']) assert.deepEqual(ids({ platform }), ['RV-2'], platform);
  });

  test('typed entries are read as well: what an item replaces, its trigger types, and its platforms over its text', () => {
    assert.deepEqual(readLedger(typed), { updated: '2026-02-03', families: [
      { name: 'pulse', repos: ['left/pulse', 'Right/pulse'] }, { name: 'tide', repos: ['a/tide', 'b/tide'] },
    ], items: [{ id: 'T-1', name: 'BranchDB', url: 'https://example.invalid/branchdb', license: 'MIT', status: 'SKIP', why: 'no power-loss test',
      triggers: ['spdx_license: becomes MIT'], tags: ['cow'], replaces: ['sqlite-triggers'], platforms: ['darwin-arm64', 'linux-x86_64'] }] } satisfies Ledger);
    const asked = [{ words: 'sqlite' }, { trigger: 'spdx_license' }, { platform: 'linux-x64' }, { platform: 'darwin-aarch64' }];
    for (const q of asked) assert.deepEqual(ids(q, typed), ['T-1']);
    assert.deepEqual(ids({ platform: 'windows' }, typed), []);
    assert.deepEqual(ids({ platform: 'branchdb' }, typed), [], 'a listed platform is the only answer');
  });

  test('what an item replaces counts as much as its name', () => {
    const items = [{ id: 'A', name: 'one/x', dimensions: ['zeta'] }, { id: 'B', name: 'two/y', replaces: ['zeta'] }, { id: 'C', name: 'zeta/z' }];
    assert.deepEqual(ids({ words: 'zeta' }, put({ ...FLAT, items })), ['B', 'C', 'A']);
  });
});

describe('siso-vault find: one name, several repos', () => {
  const names = (q: Partial<Question>): string[] => findInVault(readLedger(file), { words: '', ...q }).families.map((f) => f.name);
  test('the name in the question or on a hit is called out, until the owner is named', () => {
    assert.deepEqual(names({ words: 'tide' }), ['tide'], 'asked for, though nothing matches');
    assert.deepEqual(names({ words: 'some  PULSE' }), ['pulse']);
    assert.deepEqual(names({ trigger: 'license' }), ['pulse'], 'the hit left/pulse has a double');
    assert.deepEqual(names({ words: 'right/PULSE' }), []);
    assert.deepEqual(names({ words: 'acme' }), []);
  });

  test('no file of shared names is no error', () => {
    assert.deepEqual(readLedger(put(FLAT, null)).families, []);
  });
});

describe('siso-vault find: the terminal answer', () => {
  const item = (n: number, more: Partial<VaultItem> = {}): VaultItem => ({ id: `RV-${n}`, name: `o/n${n}`, url: `https://example.invalid/${n}`, license: 'MIT',
    status: 'WATCH', why: 'later', triggers: ['one', 'two'], tags: [], replaces: [], platforms: [], ...more });
  const found = (n: number, more: Partial<Found> = {}): Found => ({ schema: 'siso.vault-find/1', updated: '2026-01-02T03:04:05Z', searched: 40,
    hits: Array.from({ length: n }, (_, i) => item(i + 1)), families: [], ...more });
  const families = [{ name: 'n1', repos: ['o/n1', 'p/n1'] }, { name: 'n2', repos: ['o/n2', 'p/n2'] }];

  test('one or two hits say why and where; more get a line each', () => {
    assert.deepEqual(renderFound(found(2), { words: 'n' }), ['2 of 40 parked items match (ledger of 2026-01-02)',
      'RV-1 o/n1 [WATCH] MIT, flips when: one; two', '  why: later', '  https://example.invalid/1',
      'RV-2 o/n2 [WATCH] MIT, flips when: one; two', '  why: later', '  https://example.invalid/2']);
    assert.equal(renderFound(found(3), { words: 'n' }).length, 4);
    assert.equal(renderFound(found(6), { words: 'n' }).length, 7, 'nothing is left over at six');
  });

  test('ten lines at most, and no line is longer than 160', () => {
    const lines = renderFound(found(33, { families }), { words: 'n', platform: 'linux' });
    assert.equal(lines.length, 10);
    assert.deepEqual(lines.slice(7), ['27 more: add a word, or --json for all of them',
      'note: 33 of these list no platforms; their text names linux, which may be to say it is missing',
      'one name, several repos (say the owner): n1 = o/n1, p/n1; n2 = o/n2, p/n2']);
    const long = item(1, { why: `a\n   b${'x'.repeat(300)}`, url: `u${'y'.repeat(157)}`, platforms: ['linux'] });
    const wide = renderFound(found(0, { hits: [long] }), { words: 'n', platform: 'linux' });
    assert.deepEqual(wide.slice(2), [`  why: a b${'x'.repeat(149)}…`, `  u${'y'.repeat(157)}`]);
    assert.deepEqual(wide.map((l) => l.length).slice(2), [160, 160]);
  });
});

test('a shared name is told of only when it was asked for or its item is shown', () => {
  const [first] = readLedger(file).items;
  assert.ok(first !== undefined);
  const families = ['n6', 'n7'].map((name) => ({ name, repos: [`o/${name}`, `p/${name}`] }));
  const items = Array.from({ length: 8 }, (_, i) => ({ ...first, id: `RV-${i + 1}`, name: `o/n${i + 1}` }));
  const named = (words: string): string[] => findInVault({ updated: '', families, items }, { words }).families.map((f) => f.name);
  assert.deepEqual([named('o'), named('n7')], [['n6'], ['n7']], 'the seventh hit is not shown');
});

describe('siso-vault find: the command', () => {
  test('0 with hits and without, as text and as JSON', () => {
    const text = run(['acme', 'tool']);
    assert.deepEqual([text.code, text.err, text.out.split('\n')[0]], [0, '', '1 of 3 parked items match (ledger of 2026-01-02)']);
    assert.deepEqual(run(['nowhere']), { code: 0, out: '0 of 3 parked items match (ledger of 2026-01-02)', err: '' });
    const json: unknown = JSON.parse(run(['--json', '--status', 'ship', '--platform', 'linux', '--trigger=x', 'acme']).out);
    assert.deepEqual(json, { schema: 'siso.vault-find/1', updated: '2026-01-02T03:04:05Z', searched: 3, hits: [], families: [] });
    assert.match(run(['--json', 'acme']).out, /^\{\n {2}"schema"[^]*"id": "RV-3"/);
    assert.match(run(['--platform', 'linux']).out, /RV-3 [^]*\nnote: 1 of these/);
  });

  test('2 when nothing is asked, a word is empty or an option is unknown', () => {
    for (const argv of [[], ['--json'], ['--status', ''], ['--trigger', ' - '], ['/'], ['acme', '--platform', ''], ['--nope']]) {
      const r = run(argv);
      assert.deepEqual([r.code, r.out], [2, ''], argv.join(' '));
      assert.match(r.err, /^siso-vault find: .+\nusage: siso-vault\.ts find /);
    }
  });

  test('1 when a file cannot be read or is not what it should be, and says which', () => {
    const bad: readonly (readonly [string, RegExp])[] = [
      [join(root, 'none.json'), /ENOENT/],
      [put('{"schema":'), /JSON/],
      [put([]), /L\.json is not a siso\.revisit-ledger\/1 file/],
      [put({ ...FLAT, schema: 'siso.revisit-ledger/2' }), /L\.json is not a siso\.revisit-ledger\/1 file/],
      [put({ schema: FLAT.schema, items: {} }), /L\.json is not a siso\.revisit-ledger\/1 file/],
      [put({ ...FLAT, items: [ITEMS[0], { id: 'RV-9' }] }), /item 2 has no id and name/],
      [put({ ...FLAT, items: [{ name: 'a/b' }] }), /item 1 has no id and name/],
      [put({ ...FLAT, items: ['a/b'] }), /item 1 has no id and name/],
      [put(FLAT, '{'), /JSON/],
      [put(FLAT, { schema: 'other/1', families: [] }), /disambiguations\.json is not a siso\.vault-disambiguations\/1 file/],
      [put(FLAT, { schema: 'siso.vault-disambiguations/1', families: [{ colliding_name: 'x', distinct_repos: 'none' }] }), /a family with no name or no repos/],
      [put(FLAT, { schema: 'siso.vault-disambiguations/1', families: [{ distinct_repos: 'a/b' }] }), /a family with no name or no repos/],
      [put(FLAT, { schema: 'siso.vault-disambiguations/1', families: [7] }), /a family with no name or no repos/],
    ];
    for (const [ledger, why] of bad) {
      const r = run(['acme', '--ledger', ledger]);
      assert.deepEqual([r.code, r.out], [1, ''], String(why));
      assert.ok(r.err.startsWith(`siso-vault find: no answer from ${ledger}: `), r.err);
      assert.match(r.err, why);
    }
  });

  test('bin/siso-vault.ts find reads --ledger, then SISO_FRONTIER_LEDGER, then the cache in the home folder; the other commands stay', () => {
    const home = join(root, 'home'), cache = join(home, '.cache/siso/frontier-vault');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'REVISIT-LEDGER.json'), JSON.stringify({ ...FLAT, items: [{ id: 'HOME-1', name: 'home/acme' }] }));
    const bin = (args: readonly string[], env: Readonly<Record<string, string>> = {}): Ran => {
      const r = spawnSync(process.execPath, [join(import.meta.dirname, '../../../bin/siso-vault.ts'), ...args],
        { encoding: 'utf8', env: { PATH: process.env['PATH'], HOME: home, ...env } });
      return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
    };
    assert.match(bin(['find', 'acme']).out, /^1 of 1 [^]*\nHOME-1 home\/acme /);
    assert.match(bin(['find', 'acme'], { SISO_FRONTIER_LEDGER: file }).out, /^2 of 3 /);
    assert.match(bin(['find', 'branch', '--ledger', typed], { SISO_FRONTIER_LEDGER: file }).out, /^1 of 1 [^]*\nT-1 BranchDB /);
    const none = bin(['find']);
    assert.deepEqual([none.code, none.out], [2, '']);
    assert.match(none.err, /^siso-vault find: say what to look for\nusage: siso-vault\.ts find /);
    const other = bin(['check', '--max-unenforced', '7']);
    assert.deepEqual([other.code, other.err], [2, 'siso-vault check: --max-unenforced takes a ratio in [0, 1]\n']);
  });
});
