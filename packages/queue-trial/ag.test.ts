import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ag } from './ag.ts';
test('ag', () => { assert.deepEqual([3, 4].map(ag), [0, 8]); });
