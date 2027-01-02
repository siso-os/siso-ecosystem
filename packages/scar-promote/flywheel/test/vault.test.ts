import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { Blocked, DISTILL_TYPES, append, type distill, scan, tombstone, why } from '../bin/siso-vault.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-vault.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-vault-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (): string => join(tmp, `v${n++}`);
// Fake secrets are assembled at run time so this file never holds one.
const FAKE_AWS = ['AKIA', 'Q'.repeat(16)].join('');
const FAKE_GH = ['ghp', '_', 'x'.repeat(36)].join('');
const KEY = 'ab12cd34ef56ab12';
const attempt = (over: Record<string, unknown> = {}) => ({
  ts: '2026-12-09T10:00:00Z', key: KEY, item: 'R3:kill-mutant:M-7', action: 'kill-mutant', baseSha: 'b', headSha: 'h', verdict: 'rejected',
  reason: 'K lost M-3', paths: ['packages/contract/money.ts'],
  transcript: [{ role: 'agent', text: 'try asserting the remainder order' }, { role: 'tool', tool: 'bash', input: 'node --test x',
    output: 'ok 1 - a\nok 2 - b\n# pass 2\n' }],
  ...over,
});

describe('siso-vault', () => {
  it('append keeps reasoning, replaces tool outputs by sha256 + len, and indexes by item and path', () => {
    const v = fresh();
    const extract = append(v, attempt());
    assert.equal(extract, `extracts/2026/12/09/${KEY}-0.jsonl`);
    const lines = readFileSync(join(v, extract), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].text, 'try asserting the remainder order');
    assert.deepEqual(Object.keys(lines[1].output), ['sha256', 'len']);
    assert.equal(lines[1].output.len, Buffer.byteLength('ok 1 - a\nok 2 - b\n# pass 2\n'));
    assert.ok(!readFileSync(join(v, extract), 'utf8').includes('# pass 2'), 'tool output text reached the vault');
    const row = JSON.parse(readFileSync(join(v, 'attempts.jsonl'), 'utf8'));
    assert.equal(row.transcript, undefined);
    assert.equal(row.extract, extract);
    assert.match(readFileSync(join(v, 'index/by-path.jsonl'), 'utf8'), /packages\/contract\/money\.ts/);
    assert.equal(append(v, attempt()), `extracts/2026/12/09/${KEY}-1.jsonl`, 'append never overwrites');
  });
  it('append is fail-closed: a secret in kept text blocks it and writes nothing', () => {
    const v = fresh();
    assert.deepEqual(scan(`key=${FAKE_AWS}`), ['aws-key']);
    assert.throws(() => append(v, attempt({ transcript: [{ role: 'agent', text: `use ${FAKE_GH}` }] })), Blocked);
    assert.throws(() => append(v, attempt({ reason: `password: ${'p'.repeat(20)}` })), Blocked);
    assert.equal(existsSync(v), false);
    const file = join(tmp, 'leak.json');
    writeFileSync(file, JSON.stringify(attempt({ transcript: [{ role: 'agent', text: FAKE_AWS }] })));
    const r = spawnSync(process.execPath, [CLI, 'append', '--vault', v, '--attempt', file], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /BLOCKED secret scan hit \(aws-key\)/);
    assert.ok(!r.stderr.includes(FAKE_AWS) && !r.stdout.includes(FAKE_AWS), 'the secret was printed');
  });
  it('a secret only inside a tool output is stripped before the scan, so it never lands', () => {
    const v = fresh();
    const extract = append(v, attempt({ transcript: [{ role: 'tool', tool: 'env', output: `AWS=${FAKE_AWS}` }] }));
    assert.ok(!readFileSync(join(v, extract), 'utf8').includes(FAKE_AWS));
  });
  it('--zstd writes a compressed extract that round-trips', () => {
    const v = fresh();
    const extract = append(v, attempt(), true);
    assert.match(extract, /\.jsonl\.zst$/);
    assert.match(zstdDecompressSync(readFileSync(join(v, extract))).toString('utf8'), /remainder order/);
  });
  it('tombstone caps approach and why at 200 characters and scans them', () => {
    const v = fresh();
    tombstone(v, { key: KEY, item: 'R3:kill-mutant:M-7', approach: 'assert on internals', why: 'public entry only', cmd: 'siso-ach-mutate --only M-7', exit: 1,
      ts: '2026-12-09T11:00:00Z' });
    const row = JSON.parse(readFileSync(join(v, 'tombstones.jsonl'), 'utf8'));
    assert.deepEqual(row.evidence, { cmd: 'siso-ach-mutate --only M-7', exit: 1 });
    assert.throws(() => tombstone(v, { key: KEY, item: 'i', approach: 'x'.repeat(201), why: 'w' }), /200/);
    assert.throws(() => tombstone(v, { key: KEY, item: 'i', approach: FAKE_GH, why: 'w' }), Blocked);
    assert.throws(() => tombstone(v, { key: KEY, item: 'i', approach: 'a', why: 'w', kind: 'add-markdown' }), /kind is one of/);
  });
  it('why answers by key, item or path in at most 40 lines', () => {
    const v = fresh();
    append(v, attempt());
    for (let i = 0; i < 50; i++) tombstone(v, { key: KEY, item: 'R3:kill-mutant:M-7', approach: `try ${i}`, why: 'still survives',
      ts: `2026-12-09T12:${String(i).padStart(2, '0')}:00Z` });
    const byItem = why(v, 'R3:kill-mutant:M-7');
    assert.equal(byItem.length, 40);
    assert.match(byItem[39] ?? '', /^\.\.\. 12 more; ask by key$/);
    assert.match(why(v, 'packages/contract/')[0] ?? '', /tombstone|attempt/);
    assert.deepEqual(why(v, 'nothing-here'), []);
  });
  it('distill emits typed rows for causes seen twice, never markdown, and leaves one-offs in the vault', () => {
    const v = fresh();
    tombstone(v, { key: 'k1', item: 'a', approach: 'x', why: 'Timeout after 30s in pg16 test', kind: 'add-lint' });
    tombstone(v, { key: 'k2', item: 'b', approach: 'y', why: 'timeout after 45s in pg16 test' });
    append(v, attempt({ key: 'cafe0001', reason: 'timeout after 12s in PG16 test' }));
    tombstone(v, { key: 'k4', item: 'c', approach: 'z', why: 'one-off cause' });
    const r = spawnSync(process.execPath, [CLI, 'distill', '--vault', v], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as ReturnType<typeof distill>;
    assert.equal(out.schema, 'siso.vault-distill/1');
    assert.equal(out.rows.length, 1);
    const row = out.rows[0] ?? {};
    assert.equal(row['type'], 'add-lint');
    assert.equal(row['count'], 3);
    assert.deepEqual(row['distilledFrom'], ['cafe0001', 'k1', 'k2']);
    assert.ok(out.rows.every((x) => DISTILL_TYPES.some((t) => t === x['type'])));
    assert.doesNotMatch(r.stdout, /^\s*#|\*\*|^\s*[-*] /m);
    assert.deepEqual(readdirSync(v).toSorted(), ['attempts.jsonl', 'extracts', 'index', 'tombstones.jsonl']);
  });
  it('usage errors exit 2', () => {
    assert.equal(spawnSync(process.execPath, [CLI, 'why', 'x'], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLI, 'nope', '--vault', fresh()], { encoding: 'utf8' }).status, 2);
  });
});
