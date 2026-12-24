import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { makeTmp, put } from '../../../test-support/support.ts';
import { changedSince, readNames } from '../lib/names.ts';

test('names are read from rows or from an object, and whatever is no name is left out', (t) => {
  const d = makeTmp(t), file = join(d, 'names.json');
  const cases: [string, Record<string, string>][] = [
    ['[{"id":"A","by":"one"},{"id":"B"},{"by":"x"},{"id":"C","by":3},"no row",null]', { A: 'one' }],
    ['{"A":"one","B":null,"C":3}', { A: 'one' }], ['null', {}], ['7', {}], ['not JSON', {}],
  ];
  for (const [text, names] of cases) {
    put(d, { 'names.json': text });
    assert.deepEqual(readNames(file), names, text);
  }
  assert.deepEqual(readNames(join(d, 'none.json')), {});
});

test('a mistake counts as changed when its row, file, test or name is not what the commit had; the others do not', (t) => {
  const d = makeTmp(t), git = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost.invalid', '-C', d, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  // The list lies in a folder of a larger repo, so paths are the folder's own.
  const repo = join(d, 'inner'), row = (id: string, more = {}) => ({ id, file: `${id}.ts`, test: `node --test ${id}.test.ts z.test.ts`, ...more });
  const names = [{ id: 'a', by: 'one' }, { id: 'b', by: 'two' }], files = { mutants: join(repo, 'm.json'), names: join(repo, 'm.killers.json') };
  put(repo, { 'm.json': { mutants: [row('a'), row('b')] }, 'm.killers.json': names, 'a.ts': '1', 'b.ts': '1', 'a.test.ts': '1', 'other.ts': '1' });
  const changed = (rows = [row('a'), row('b')], of: Record<string, string> = { a: 'one', b: 'two' }, commit = 'HEAD'): string[] => {
    const asked = changedSince(repo, commit, { mutants: { file: files.mutants, rows }, names: { file: files.names, of } });
    return rows.filter(asked).map((r) => r.id);
  };
  assert.deepEqual(changed(), ['a', 'b'], 'no repository');
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one');
  assert.deepEqual([changed(), changed(undefined, undefined, 'nowhere')], [[], ['a', 'b']]);
  assert.deepEqual(changed([row('a', { search: 'x' }), row('b'), row('c')]), ['a', 'c'], 'its row, and one that is new');
  assert.deepEqual([changed(undefined, { a: 'one', b: 'three' }), changed(undefined, { b: 'two' })], [['b'], ['a']], 'its name, and one that lost it');
  put(repo, { 'other.ts': '2' });
  assert.deepEqual(changed(), [], 'a file that is none of theirs');
  for (const [file, whose] of [['a.ts', ['a']], ['a.test.ts', ['a']], ['b.test.ts', ['b']], ['z.test.ts', ['a', 'b']]] as const) {
    put(repo, { [file]: '2' });
    assert.deepEqual(changed(), whose, file);
    git('add', '-A'); git('commit', '-qm', file);
    assert.deepEqual([changed(), changed(undefined, undefined, 'HEAD^')], [[], [...whose]], `${file}, committed`);
  }
  put(repo, { 'm.json': 'not JSON' });
  git('add', '-A'); git('commit', '-qm', 'a list nobody can read');
  put(repo, { 'm.json': { mutants: [row('a'), row('b')] } });
  assert.deepEqual(changed(), ['a', 'b']);
});
