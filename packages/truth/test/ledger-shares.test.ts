import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeShares, SHARE_SCHEMA } from '../lib/ledger-shares.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-ach-mutate.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-shares-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('two shares, merged, are the ledger one machine writes', () => {
  const repo = join(tmp, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const put = (p: string, s: string): void => writeFileSync(join(repo, p), s);
  put('src/m.ts', 'export const add = (a: number, b: number): number => a + b;\nexport const pos = (n: number): boolean => n > 0;\n');
  const testOf = (name: string, says: string): string =>
    `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${name} } from './m.ts';\ntest('${name}', () => ${says});\n`;
  put('src/add.test.ts', testOf('add', 'assert.equal(add(2, 3), 5)'));
  put('src/pos.test.ts', testOf('pos', 'assert.equal(pos(5), true)'));
  put('INVARIANTS.json', JSON.stringify({ invariants: [{ id: 'm.add', statement: 'add sums' }, { id: 'm.pos', statement: 'zero is not positive' }] }));
  put('mutants.json', JSON.stringify({ mutants: [
    { id: 'P1', invariant: 'm.pos', file: 'src/m.ts', search: 'n > 0', replace: 'n < 0', test: 'node --test src/pos.test.ts' },
    { id: 'A1', invariant: 'm.add', file: 'src/m.ts', search: 'a + b', replace: 'a - b', test: 'node --test src/add.test.ts' },
    { id: 'P2', invariant: 'm.pos', file: 'src/m.ts', search: 'n > 0', replace: 'n >= 0', test: 'node --test src/pos.test.ts' },
  ] }));
  const run = (out: string, ...a: string[]): { status: number | null; ledger: Record<string, unknown> } => {
    const r = spawnSync(process.execPath, [CLI, '--repo', repo, '--invariants', join(repo, 'INVARIANTS.json'), '--mutants', join(repo, 'mutants.json'),
      '--tree', 'T1', '--no-cache', '--out', join(tmp, out), ...a], { encoding: 'utf8' });
    assert.notEqual(r.status, 2, r.stderr);
    const text = readFileSync(join(tmp, out), 'utf8').replace(/"durationMs": \d+/g, '"durationMs": 0').replace(/duration_ms [\d.]+/g, 'duration_ms 0');
    return { status: r.status, ledger: JSON.parse(text) as Record<string, unknown> };
  };
  const one = run('s1.json', '--shard', '1/2'), two = run('s2.json', '--shard', '2/2');
  assert.deepEqual([one.ledger['K'], two.ledger['K']], [['A1'], ['P1']], 'one command, one runner');
  assert.deepEqual([one.status, two.status], [0, 1], 'the share that holds the survivor is red');
  assert.equal(one.ledger['schema'], SHARE_SCHEMA, 'nothing takes a share for a ledger');
  const merged = run('merged.json', '--merge', `${join(tmp, 's2.json')},${join(tmp, 's1.json')}`), whole = run('whole.json');
  assert.equal(merged.status, 1);
  assert.deepEqual(merged.ledger['survived'], ['P2']);
  const rows = (l: Record<string, unknown>): Record<string, unknown>[] => l['mutants'] as Record<string, unknown>[];
  const withoutOutput = (l: Record<string, unknown>): unknown => ({ ...l, mutants: rows(l).map((m) => ({ ...m, tail: null })) });
  assert.deepEqual(withoutOutput(merged.ledger), withoutOutput(whole.ledger));
});

const mutants = [{ id: 'M1' }, { id: 'M2' }, { id: 'M3' }];
const want = { tree: 'T1', inputs: 'abc', mutants };
let files = 0;
const share = (shard: string, ids: readonly string[], over: Record<string, unknown> = {}): string => {
  const f = join(tmp, `share-${++files}.json`), rows = ids.map((id) => ({ id, status: 'KILLED', reason: 'a test assertion failed', exit: 1, durationMs: 5 }));
  writeFileSync(f, JSON.stringify({ schema: SHARE_SCHEMA, shard, tree: 'T1', inputs: { sha256: 'abc' }, mutants: rows, ...over }));
  return f;
};
const refusal = (...shares: string[]): string => { const r = mergeShares(shares, want); return r.ok ? 'accepted' : r.error; };

test('the merged verdicts come in the list\'s order, whatever order the shares come in', () => {
  const r = mergeShares([share('2/2', ['M2']), share('1/2', ['M3', 'M1'])], want);
  assert.deepEqual(r.ok && r.value.map((v) => [v.m.id, v.status, v.durationMs]), [['M1', 'KILLED', 5], ['M2', 'KILLED', 5], ['M3', 'KILLED', 5]]);
});

test('shares that are not one whole run are refused', () => {
  const a = share('1/2', ['M1', 'M2']), b = share('2/2', ['M3']);
  assert.equal(refusal(a, b), 'accepted');
  assert.match(refusal(a), /1 of 2 shares/);
  assert.match(refusal(), /0 of 0 shares/);
  assert.match(refusal(a, join(tmp, 'gone.json')), /is missing/);
  assert.match(refusal(a, share('1/2', ['M3'])), /share 1\/2 is there twice/);
  assert.match(refusal(a, share('2/3', ['M3'])), /of another split/);
  assert.match(refusal(a, share('2', ['M3'])), /of another split/);
  assert.match(refusal(a, share('2/2', [])), /no verdict for M3/);
  assert.match(refusal(a, share('2/2', ['M3', 'M1'])), /M1 has two verdicts/);
  assert.match(refusal(a, share('2/2', ['M3', 'M9'])), /not in the list/);
});

test('a share of another tree, other sources or another shape is refused', () => {
  const a = share('1/2', ['M1', 'M2']);
  const second = (over: Record<string, unknown>): string => refusal(a, share('2/2', ['M3'], over));
  assert.match(second({ tree: 'T0' }), /measured tree T0, not T1/);
  assert.match(second({ tree: null }), /measured tree null/);
  assert.match(second({ inputs: { sha256: 'old' } }), /measured other mutants/);
  assert.match(second({ inputs: null }), /measured other mutants/);
  assert.match(second({ schema: 'siso.mutants-ledger/2' }), /is not a siso\.mutants-ledger-share/);
  assert.match(second({ mutants: [{ id: 'M3', status: 'FINE', reason: '' }] }), /a row that is no verdict/);
  assert.match(second({ mutants: [{ id: 'M3', status: 'KILLED' }] }), /a row that is no verdict/);
  const text = join(tmp, 'text.json');
  writeFileSync(text, '{');
  assert.match(refusal(a, text), /is not JSON/);
});

test('the command refuses a split it cannot do', () => {
  const run = (...a: string[]): string => {
    const lists = ['--invariants', join(tmp, 'repo/INVARIANTS.json'), '--mutants', join(tmp, 'repo/mutants.json')];
    const r = spawnSync(process.execPath, [CLI, '--repo', join(tmp, 'repo'), ...lists, '--out', '-', ...a], { encoding: 'utf8' });
    return `${String(r.status)} ${r.stderr.split('\n')[0] ?? ''}`;
  };
  assert.match(run('--shard', '3/2'), /^2 .*--shard 3\/2: i\/n/);
  assert.match(run('--shard', '1/2', '--only', 'A1'), /^2 .*do not combine/);
  assert.match(run('--merge', 'a.json'), /^2 .*--merge needs --tree/);
  assert.match(run('--merge', 'a.json', '--tree', 'T1'), /^2 .*a\.json is missing/);
});
