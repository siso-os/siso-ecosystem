import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { diffSnapshots, discoverFixtureRoots, guard, isClean, snapshot } from './fixtures-immutability.ts';
import { makeTmp, put, runTs } from '../../test-support/support.ts';

const SCRIPT = '.agents/hooks/fixtures-immutability.ts';
const node = (code: string): string[] => [process.execPath, '-e', code];

describe('snapshot and diff', () => {
  test('hashes every file and reports added, removed and modified separately', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/fixtures/a.json': '{"a":1}', 'tests/fixtures/sub/b.txt': 'b', 'tests/fixtures/c.txt': 'c' });
    const before = snapshot(d, ['tests/fixtures']);
    assert.equal(before.size, 3);
    writeFileSync(join(d, 'tests/fixtures/a.json'), '{"a":2}');
    rmSync(join(d, 'tests/fixtures/c.txt'));
    writeFileSync(join(d, 'tests/fixtures/new.txt'), 'n');
    const diff = diffSnapshots(before, snapshot(d, ['tests/fixtures']));
    assert.deepEqual(diff, { added: ['tests/fixtures/new.txt'], removed: ['tests/fixtures/c.txt'], modified: ['tests/fixtures/a.json'] });
    assert.equal(isClean(diff), false);
  });
  test('identical trees are clean, and a missing root is not an error', (t) => {
    const d = makeTmp(t);
    put(d, { 'x/fixtures/a': 'a' });
    assert.ok(isClean(diffSnapshots(snapshot(d, ['x/fixtures']), snapshot(d, ['x/fixtures']))));
    assert.equal(snapshot(d, ['nope']).size, 0);
  });
  test('a symlink is hashed by its target text and never followed', (t) => {
    const d = makeTmp(t);
    put(d, { 'f/fixtures/real.txt': 'r' });
    symlinkSync('real.txt', join(d, 'f/fixtures/link'));
    const s = snapshot(d, ['f/fixtures']);
    assert.match(s.get('f/fixtures/link') ?? '', /^symlink:[0-9a-f]{64}$/);
  });
  test('discovers fixtures, __fixtures__ and testdata, and skips node_modules', (t) => {
    const d = makeTmp(t);
    put(d, { 'a/fixtures/x': '1', 'b/__fixtures__/y': '1', 'c/testdata/z': '1', 'node_modules/p/fixtures/n': '1', 'src/plain/q': '1' });
    assert.deepEqual(discoverFixtureRoots(d), ['a/fixtures', 'b/__fixtures__', 'c/testdata']);
  });
});

describe('guard: RED on a mutating suite, GREEN on a clean one', () => {
  test('RED: a test that rewrites its own fixture', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/fixtures/expected.json': '{"ok":true}' });
    const r = guard({ cwd: d, argv: node("require('fs').writeFileSync('tests/fixtures/expected.json','{\"ok\":false}')") });
    assert.equal(r.status, 1);
    assert.equal(r.suiteStatus, 0, 'the suite itself passed; the lie is what is caught');
    assert.deepEqual(r.diff.modified, ['tests/fixtures/expected.json']);
  });
  test('RED: a test that adds a file and one that deletes a file', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/fixtures/a': 'a', 'tests/fixtures/b': 'b' });
    const r = guard({ cwd: d, argv: node("const fs=require('fs');fs.writeFileSync('tests/fixtures/new','n');fs.unlinkSync('tests/fixtures/b')") });
    assert.equal(r.status, 1);
    assert.deepEqual([r.diff.added, r.diff.removed], [['tests/fixtures/new'], ['tests/fixtures/b']]);
  });
  test('GREEN: a test that reads fixtures and writes only to a temp copy', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/fixtures/a.json': '{}' });
    const r = guard({ cwd: d, argv: node("const fs=require('fs');fs.readFileSync('tests/fixtures/a.json');fs.writeFileSync('scratch.out','x')") });
    assert.equal(r.status, 0);
    assert.ok(isClean(r.diff));
    assert.equal(r.files, 1);
  });
  test('a failing but non-mutating suite passes its own status through', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/fixtures/a': 'a' });
    assert.equal(guard({ cwd: d, argv: node('process.exit(7)') }).status, 7);
  });
  test('an injected runner is used (no process spawn needed)', (t) => {
    const d = makeTmp(t);
    put(d, { 'x/fixtures/a': 'a' });
    const r = guard({ cwd: d, argv: ['fake'], run: () => { writeFileSync(join(d, 'x/fixtures/a'), 'changed'); return { status: 0, output: '' }; } });
    assert.equal(r.status, 1);
  });
});

describe('CLI', () => {
  test('exit 1 and a Fix:/See: report when the suite mutates a fixture', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/fixtures/a.json': '1' });
    mkdirSync(join(d, 'tests/fixtures'), { recursive: true });
    const r = runTs(SCRIPT, ['--cwd', d, '--', process.execPath, '-e', "require('fs').appendFileSync('tests/fixtures/a.json','2')"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /modified {2}tests\/fixtures\/a\.json/);
    assert.match(r.stderr, /Fix: .*\nSee: /s);
    assert.equal(readFileSync(join(d, 'tests/fixtures/a.json'), 'utf8'), '12');
  });
  test('exit 0 and an ok line when nothing changed', (t) => {
    const d = makeTmp(t);
    put(d, { 'tests/fixtures/a.json': '1' });
    const r = runTs(SCRIPT, ['--cwd', d, '--root', 'tests/fixtures', '--', process.execPath, '-e', '0']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /ok, 1 fixture file\(s\) in 1 root\(s\) unchanged/);
  });
  test('exit 2 on missing suite or unknown flag', () => {
    assert.equal(runTs(SCRIPT, []).status, 2);
    assert.equal(runTs(SCRIPT, ['--wat', '--', 'true']).status, 2);
  });
});
