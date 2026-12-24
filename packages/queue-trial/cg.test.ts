import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cg } from './cg.ts';
test('cg', () => { assert.deepEqual([3, 4].map(cg), [0, 8]); });
