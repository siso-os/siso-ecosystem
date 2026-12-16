import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { KIT_ROOT, makeTmp, put, runTs } from '../test-support/support.ts';
import { context, resolveSlice, signature } from './siso-ctx.ts';

test('a slice by name or path resolves to the same directory; an unknown one does not', () => {
  assert.equal(resolveSlice(KIT_ROOT, 'contract'), 'packages/contract');
  assert.equal(resolveSlice(KIT_ROOT, 'packages/contract'), 'packages/contract');
  assert.equal(resolveSlice(KIT_ROOT, 'no-such-slice'), null);
});

test('context: both doors, each exported signature, the features that prove it and the exact test command', () => {
  const out = context(KIT_ROOT, 'packages/contract');
  assert.match(out, /^# packages\/contract$/m);
  assert.match(out, /^## door packages\/contract\/index\.ts$/m);
  assert.match(out, /^## door packages\/contract\/contract\.api\.ts$/m);
  assert.match(out, /^export function parseCents\(input: unknown\): Parsed<Cents>$/m);
  assert.match(out, /^export type Cents = Brand<number, 'Cents'>;$/m);
  assert.match(out, /^ {2}contract\.parse-cents: node --test /m);
  assert.match(out, /^test: node --test "packages\/contract\/\*\*\/\*\.test\.ts"/m);
  assert.doesNotMatch(out, /checked\(a \+ b/, 'function bodies are not printed');
});

test('signature: object return types, arrow constants, long types capped', (t) => {
  const dir = makeTmp(t, 'ctx');
  put(dir, { 'm.ts': [
    'export function f<T>(x: T): { readonly a: T; readonly b: string[] } {\n  return { a: x, b: [] };\n}',
    'export const g = (n: number): number => n + 1;',
    `export interface Big {\n${Array.from({ length: 30 }, (_v, i) => `  f${i}: number;`).join('\n')}\n}`,
  ].join('\n') });
  const m = join(dir, 'm.ts');
  assert.equal(signature(m, 'f'), 'export function f<T>(x: T): { readonly a: T; readonly b: string[] }');
  assert.equal(signature(m, 'g'), 'export const g = (n: number): number => ...');
  assert.match(signature(m, 'Big') ?? '', /\.\.\. \(\d+ more lines\)$/);
  assert.equal(signature(m, 'missing'), null);
});

test('cli: prints the page for a package name; exit 2 with the package list for an unknown slice', () => {
  const ok = runTs('bin/siso-ctx.ts', ['deploy'], { cwd: KIT_ROOT });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /## door packages\/deploy\/index\.ts/);
  const bad = runTs('bin/siso-ctx.ts', ['nope'], { cwd: KIT_ROOT });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /packages: .*contract/);
});
