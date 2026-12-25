import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTmp, put } from '../../../test-support/support.ts';
import { commandCosts, startQueue } from './queue.ts';

const COST: Record<string, number> = { short: 10, long: 90, locks: 1, memory: 500 };
const order = (work: Partial<Parameters<typeof startQueue>[0]>): string[] =>
  startQueue({ baselines: [], mutants: [], pure: [], cost: (cmd) => COST[cmd] ?? 0, ...work })
    .map((j) => (j.kind === 'baseline' ? `clean ${j.cmd}` : `mutant ${String(j.i)}`));

test('the heavy start first, then the rest on disk, then what runs in memory; a known verdict comes last', () => {
  assert.deepEqual(order({ mutants: [null, 'memory', 'short', 'locks'], pure: [false, true, false, false] }), ['mutant 3', 'mutant 2', 'mutant 1', 'mutant 0']);
  assert.deepEqual(order({ mutants: ['long', 'pull-deploy'], pure: [false, false] }), ['mutant 1', 'mutant 0'], 'known to be heavy, whatever was measured');
});

test('a clean run starts before the mutants of its kind, however short it is', () => {
  assert.deepEqual(order({ baselines: [{ cmd: 'short', pure: false }], mutants: ['long'], pure: [false] }), ['clean short', 'mutant 0']);
  assert.deepEqual(order({ baselines: [{ cmd: 'memory', pure: true }], mutants: ['memory'], pure: [true] }), ['clean memory', 'mutant 0']);
});

test('among equals the longest starts first, clean runs and mutants alike', () => {
  assert.deepEqual(order({ mutants: ['short', 'long', 'short'], pure: [false, false, false] }), ['mutant 1', 'mutant 0', 'mutant 2']);
  assert.deepEqual(order({ baselines: [{ cmd: 'short', pure: false }, { cmd: 'long', pure: false }] }), ['clean long', 'clean short']);
});

test('a command costs what its test files cost together, and one without any costs nothing', (t) => {
  const d = makeTmp(t);
  put(d, { 'packages/testloop/test-costs.json': { 'a.test.ts': 4000, 'b.test.ts': 300 } });
  const cost = commandCosts(d);
  assert.deepEqual(['node --test a.test.ts b.test.ts', 'node --test b.test.ts', 'npm run lint'].map(cost), [4300, 300, 0]);
});
