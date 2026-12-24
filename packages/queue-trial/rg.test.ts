import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rg } from './rg.ts';
test('rg', () => { assert.deepEqual([3, 4].map(rg), [0, 8]); });
