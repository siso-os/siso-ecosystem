import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compare, dirTree } from '../bin/siso-shipped-hash.ts';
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
  edit((p, s) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); }, (p) => rmSync(join(root, p)),
    (p) => readFileSync(join(root, p), 'utf8'));
  return root;
}
const base = tree();
const cls = (head: string) => compare(dirTree(base), dirTree(head));

describe('siso-shipped-hash: D(h) = D(b) is Z-class', () => {
  it('an identical tree is Z with equal hashes', () => {
    const r = cls(tree());
    assert.equal(r.class, 'Z');
    assert.equal(r.baseHash, r.headHash);
    assert.deepEqual(r.changedRuntimeFiles, []);
  });
  it('adding a test stays Z', () => assert.equal(cls(tree((put) => put('src/decide.test.ts', "import assert from 'node:assert';\nassert.ok(true);\n"))).class,
    'Z'));
  it('adding a comment stays Z', () => assert.equal(cls(tree((put, _rm, get) => put('src/core.ts',
    `// decides the size\n${get('src/core.ts').replace("return 'small';", "return 'small'; /* default */")}`))).class, 'Z'));
  it('adding or tightening a type annotation stays Z', () => {
    const r = cls(tree((put, _rm, get) => {
      put('src/core.ts', get('src/core.ts').replace('): string {', "): 'big' | 'small' {"));
      put('src/types.ts', 'export type Opts = { readonly n: number; readonly tag?: string };\n');
    }));
    assert.equal(r.class, 'Z');
  });
  it('deleting a dead, unreachable file stays Z', () => assert.equal(cls(tree((_put, rm) => rm('src/dead.ts'))).class, 'Z'));
  it('reformatting stays Z', () => assert.equal(cls(tree((put, _rm, get) => put('src/core.ts', get('src/core.ts').replace(/\n {2}/g, '\n    ')))).class, 'Z'));
});

describe('siso-shipped-hash: anything that ships flips DELTA', () => {
  it('changing one runtime branch (> to >=) flips DELTA and names the file', () => {
    const r = cls(tree((put, _rm, get) => put('src/core.ts', get('src/core.ts').replace('n > 10', 'n >= 10'))));
    assert.equal(r.class, 'DELTA');
    assert.notEqual(r.baseHash, r.headHash);
    assert.deepEqual(r.changedRuntimeFiles, ['src/core.ts']);
  });
  it('a lockfile or migration change is DELTA', () => {
    assert.deepEqual(cls(tree((put) => put('package-lock.json', '{"lockfileVersion":3,"x":1}\n'))).changedRuntimeFiles, ['package-lock.json']);
    assert.deepEqual(cls(tree((put) => put('migrations/002-add.sql', 'alter table t add c int;\n'))).changedRuntimeFiles, ['migrations/002-add.sql']);
  });
  it('a string literal inside shipped code is behaviour, not layout',
    () => assert.equal(cls(tree((put, _rm, get) => put('src/core.ts', get('src/core.ts').replace("'big'", "'large'")))).class, 'DELTA'));
  it('a newly imported module joins D', () => {
    const r = cls(tree((put, _rm, get) => {
      put('src/extra.ts', 'export const extra = 1;\n');
      put('src/index.ts', `${get('src/index.ts')}export { extra } from './extra.ts';\n`);
    }));
    assert.deepEqual(r.changedRuntimeFiles, ['src/extra.ts', 'src/index.ts']);
  });
  it('the head cannot narrow what ships: shipped.json is read from the base', () => {
    const r = cls(tree((put, _rm, get) => {
      put('shipped.json', JSON.stringify({ entries: [], raw: [] }));
      put('src/core.ts', get('src/core.ts').replace('n > 10', 'n > 11'));
    }));
    assert.equal(r.class, 'DELTA');
  });
});
