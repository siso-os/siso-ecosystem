// Optional comparison with the Node checks in this checkout. Cargo tests run independently.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { field, parseJson } from '../../../packages/contract/contract.api.ts';
import { lifecycle } from '../../../packages/knowledge/docgc/index.ts';
import { lintText } from '../../../packages/scan/scan.api.ts';

const manifest = join(import.meta.dirname, '../Cargo.toml');
const now = '2026-01-15';

function check(root: string, id: string, expected: readonly unknown[]): void {
  const args = ['run', '--quiet', '--locked', '--jobs', '2', '--manifest-path', manifest, '--',
    '--repo', root, '--json', '--only', id, '--now', now, '--threads', '2'];
  const result = spawnSync('cargo', args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 1, result.stderr);
  const gates = field(parseJson(result.stdout), 'gates');
  assert.ok(Array.isArray(gates) && gates.length === 1);
  const actual: unknown = gates[0];
  assert.equal(field(actual, 'id'), id);
  assert.equal(JSON.stringify(field(actual, 'findings')), JSON.stringify(expected));
}

test('Rust matches the eight Node sourcing findings byte for byte', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gates-parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claims = ['50%', '10x', '1.5×', '4,029x', '<5 ms', '≤ 2 s', '90% [MEASURED: ]', '3–5x'];
  const text = claims.join('\n');
  writeFileSync(join(root, 'stats.md'), text);
  const numbers = lintText(text, 'stats.md').map(({ file, line, kind, message }) =>
    ({ file, line, rule: 'docs/unsourced-number/' + kind, message }));
  assert.equal(numbers.length, claims.length);
  check(root, 'unsourced-numbers', numbers);
});

test('Rust matches the six Node document lifecycle findings byte for byte', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gates-parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const policy = { scope: { inboxGlobs: ['note*.md'], permanentAllowlist: [] }, lifecycle: { inboxTtlDays: 7 } };
  writeFileSync(join(root, 'DOC-GC-POLICY.json'), JSON.stringify(policy));
  const notes = [
    'no metadata', '---\nowner: dev\n---',
    ...['open', 'unknown', 'distilled'].map(status => '---\ncreated: 2026-01-01\nowner: dev\nstatus: ' + status + '\n---'),
    '---\ncreated: 2026-01-16\nowner: dev\nstatus: open\n---',
  ];
  const findings = notes.flatMap((note, index) => {
    const name = 'note' + index + '.md';
    writeFileSync(join(root, name), note);
    return lifecycle(root, name, now, 7, new Map([[name, null]])).map(({ file, line, code, message }) =>
      ({ file, line, rule: 'doc-gc/' + code, message }));
  });
  assert.equal(findings.length, notes.length);
  check(root, 'doc-gc', findings);
});
