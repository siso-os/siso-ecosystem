import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, scanRepo } from './bin/siso-identity.ts';

const NOW = Date.UTC(2026, 0, 1);
function checkout(files: Readonly<Record<string, string>>): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'identity-repo-'));
  execFileSync('git', ['init', '-q', dir]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return { dir, remove: () => { rmSync(dir, { recursive: true, force: true }); } };
}

test('PLANTED: a checkout is read as git sees it, with its routes and its own policies, and what was not checked is said', () => {
  const weak = "export const s = process.env.JWT_SECRET || 'dev';";
  const made = checkout({
    '.gitignore': 'made/\n', 'src/sign.ts': weak, 'made/sign.ts': weak, 'test/sign.ts': weak, 'src/sign.test.ts': weak,
    'api/openapi.json': JSON.stringify({ openapi: '3.1.0', paths: { '/orders': { post: { responses: {} } } } }),
    '.siso/identity/auth.json': JSON.stringify({ clients: [{ clientId: 'web', redirectUris: ['http://shop.example/*'] }] }),
  });
  try {
    const report = scanRepo(made.dir, NOW);
    assert.deepEqual(report.checks.map((one) => `${one.check} ${one.state}`),
      ['scan findings', 'matrix findings', 'auth findings', 'keys not-checked', 'offboard not-checked']);
    assert.deepEqual(report.findings.filter((one) => one.rule.startsWith('keys/')).map((one) => one.at), ['src/sign.ts:1']);
    assert.ok(report.findings.some((one) => one.at.startsWith('api/openapi.json ')));
    assert.ok(report.findings.some((one) => one.at.startsWith('.siso/identity/auth.json clients.web')));
    writeFileSync(join(made.dir, '.siso/identity/auth.json'), '{"client":[]}');
    assert.match(scanRepo(made.dir, NOW).findings.map((one) => one.message).join(), /client: unknown key/);
  } finally { made.remove(); }
});

test('a folder that is no checkout, or has nothing to read, is exit 2 and never clean', () => {
  const run = (...args: string[]): [number, string] => { let text = ''; return [main(args, (t) => { text += t; }), text]; };
  const empty = checkout({ 'notes.txt': 'x' }), plain = mkdtempSync(join(tmpdir(), 'identity-plain-'));
  try {
    assert.deepEqual([run('repo', empty.dir)[0], run('repo', plain)[0], run('repo', plain, 'more')[0]], [2, 2, 2]);
    writeFileSync(join(empty.dir, 'a.ts'), 'export const a = 1;');
    const [code, text] = run('repo', empty.dir);
    assert.equal(code, 0);
    assert.match(text, /^scan: clean \(1 files\)\nauth: NOT CHECKED/);
  } finally { empty.remove(); rmSync(plain, { recursive: true }); }
});

test('this repository itself is read whole, and every finding points at a line that is there', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url)), report = scanRepo(root, NOW);
  assert.ok(report.files > 500, String(report.files));
  for (const one of report.findings) assert.ok(existsSync(join(root, one.at.replace(/:\d+$/, ''))), one.at);
});
