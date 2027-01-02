import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, scanRepo } from './bin/siso-compliance.ts';

const made: string[] = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
function checkout(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'compliance-repo-'));
  made.push(dir);
  execFileSync('git', ['init', '-q', dir]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const TABLE = 'CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL);';
const states = (dir: string): string[] => scanRepo(dir).checks.map((one) => `${one.check} ${one.state}`);

test('PLANTED: personal columns nobody declared and a field without a label are found without any policy, and the rest says it was not checked', () => {
  const dir = checkout({
    '.gitignore': 'made/\n', 'db/0001.sql': TABLE, 'made/0002.sql': TABLE.replace('customers', 'ghosts'),
    'test/0003.sql': TABLE.replace('customers', 'pretend'),
    'src/form.tsx': 'export const Form = () => <form><input name="email" /></form>;',
  });
  assert.deepEqual(states(dir), ['a11y findings', 'schema-pii findings', 'sovereignty not-checked', 'consent not-checked', 'erasure not-checked']);
  const report = scanRepo(dir), found = report.findings.map((one) => `${one.rule} ${one.at}`);
  assert.ok(found.includes('pii-inventory/undeclared-column db/0001.sql:customers.email'), found.join());
  assert.ok(found.some((one) => one.startsWith('a11y/form-label src/form.tsx')));
  assert.doesNotMatch(found.join(), /ghosts|pretend/);
});

test('a repo\'s own policy is used, a broken one is a finding, and a declared column is clean', () => {
  const entry = { table: 'customers', column: 'email', classification: 'personal', legalBasis: 'contract',
    retentionDays: 365, residencyRegimes: [], erasureStrategy: 'delete' };
  const inventory = (entries: readonly unknown[]): string => JSON.stringify({ schema: 'siso.pii-inventory/1', storageRegion: 'eu-west', entries });
  const dir = checkout({ 'db/0001.sql': TABLE, '.siso/compliance/schema-pii.json': inventory([entry]) });
  const left = scanRepo(dir).findings.filter((one) => one.rule === 'pii-inventory/undeclared-column' || one.rule === 'pii-inventory/config');
  assert.deepEqual(left, []);
  writeFileSync(join(dir, '.siso/compliance/schema-pii.json'), '{"schema":"siso.pii-inventory/1","entrys":[]}');
  assert.ok(scanRepo(dir).findings.some((one) => one.message === 'entrys: unknown key'));
  writeFileSync(join(dir, '.siso/compliance/erasure.json'), '{}');
  assert.ok(states(dir).includes('erasure findings'));
});

test('nothing that was not read is called clean', () => {
  const run = (...args: string[]): [number, string] => { let text = ''; return [main(args, (t) => { text += t; }), text]; };
  const plain = mkdtempSync(join(tmpdir(), 'compliance-plain-'));
  made.push(plain);
  assert.deepEqual([run('repo', plain)[0], run('repo', checkout({ 'notes.txt': 'x' }))[0], run('repo', plain, 'more')[0]], [2, 2, 2]);
  const [code, text] = run('repo', checkout({ 'src/a.ts': 'export const a = 1;' }));
  assert.equal(code, 0);
  assert.match(text, /^a11y: NOT CHECKED, the checkout has no file it reads[^]*schema-pii: NOT CHECKED, the checkout defines no table/);
});

test('this repository itself is read whole', () => {
  const report = scanRepo(fileURLToPath(new URL('../..', import.meta.url)));
  assert.ok(report.files > 500, String(report.files));
  assert.notEqual(report.checks.find((one) => one.check === 'a11y')?.state, 'not-checked');
});
