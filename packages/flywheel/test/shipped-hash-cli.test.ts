import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare, gitTree } from '../bin/siso-shipped-hash.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '../bin/siso-shipped-hash.ts');
const tmp = mkdtempSync(join(tmpdir(), 'siso-dhash-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const FILES: Record<string, string> = {
  'shipped.json': JSON.stringify({ entries: ['src/index.ts'], raw: ['package-lock.json', 'migrations/**'] }),
  'package-lock.json': '{"lockfileVersion":3}\n',
  'migrations/001-init.sql': 'create table t (id int);\n',
  'src/index.ts': "import { decide } from './core.ts';\nimport type { Opts } from './types.ts';\nexport const main = (o: Opts): string => decide(o.n);\n",
  'src/core.ts': "export function decide(n: number): string {\n  if (n > 10) return 'big';\n  return 'small';\n}\n",
  'src/types.ts': 'export type Opts = { n: number };\n',
  'src/dead.ts': 'export const unused = 42;\n',
  'src/core.test.ts': "import { test } from 'node:test';\n",
};
let n = 0;
function tree(edit: (put: (p: string, s: string) => void, rm: (p: string) => void, get: (p: string) => string) => void = () => {}): string {
  const root = join(tmp, `t${n++}`);
  for (const [p, s] of Object.entries(FILES)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); }
  edit((p, s) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); },
    (p) => rmSync(join(root, p)), (p) => readFileSync(join(root, p), 'utf8'));
  return root;
}
const base = tree();

describe('siso-shipped-hash CLI and git refs', () => {
  const git = (repo: string, ...a: string[]): string => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
  it('compares two commits without a checkout: Z exits 0, DELTA exits 1, usage exits 2', () => {
    const repo = join(tmp, 'git');
    cpSync(base, repo, { recursive: true });
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A');
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'b');
    const b = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/core.ts'), `// note\n${FILES['src/core.ts']}`);
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'comment');
    const z = git(repo, 'rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/core.ts'), FILES['src/core.ts']?.replace("'small'", "'tiny'") ?? '');
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'delta');
    const d = git(repo, 'rev-parse', 'HEAD');
    assert.equal(compare(gitTree(repo, b), gitTree(repo, z)).class, 'Z');
    const run = (...a: string[]) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
    const rz = run('--repo', repo, '--base-ref', b, '--head-ref', z, '--json');
    assert.equal(rz.status, 0, rz.stderr);
    assert.equal(JSON.parse(rz.stdout).class, 'Z');
    const rd = run('--repo', repo, '--base-ref', b, '--head-ref', d, '--json');
    assert.equal(rd.status, 1);
    assert.deepEqual(JSON.parse(rd.stdout).changedRuntimeFiles, ['src/core.ts']);
    assert.equal(run('--base', join(tmp, 'nope'), '--head', base).status, 2);
    assert.equal(run().status, 2);
  });
});
