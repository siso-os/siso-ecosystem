import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_GLOBS } from '../packages/testloop/glob.ts';

const ROOT = join(import.meta.dirname, '..');

test('packs/ui-bank keeps byte-identical EDG v2 spec with root packages/edg/spec.ts', () => {
  const rootSpec = readFileSync(join(ROOT, 'packages/edg/spec.ts'), 'utf8');
  const packSpec = readFileSync(join(ROOT, 'packs/ui-bank/packages/edg/spec.ts'), 'utf8');
  assert.equal(packSpec, rootSpec, 'packs/ui-bank/packages/edg/spec.ts drifted from packages/edg/spec.ts');
});

test('DEFAULT_GLOBS includes every standard Bedrock and packs test root', () => {
  assert.deepEqual(DEFAULT_GLOBS, [
    'packages/**/*.test.ts',
    'packs/**/*.test.ts',
    'bin/**/*.test.ts',
    '.agents/**/*.test.ts',
    'test-support/**/*.test.ts',
    'evals/**/*.test.ts',
    'specs/**/*.test.ts',
    'test/*.test.ts',
  ]);
});
