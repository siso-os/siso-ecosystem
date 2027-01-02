import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { tempTree } from '../test-util.ts';
import { main } from './siso-proof-tier.ts';

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: `${id} title`, status: 'WIRED', proofTier: 'UNIT_ONLY', test: `tests/${id}.test.ts`, owner: 'lane-a', ...over,
});
const json = (v: unknown): string => JSON.stringify(v);

test('siso proof-tier: green on an honest ledger, red when a required row is only unit-proven, 2 on bad usage', () => {
  const tree = tempTree({
    'tests/a.test.ts': 'x', 'tests/b.test.ts': 'x', 'receipts/b.txt': 'seen on the box',
    'ledger.json': json({ owedCeiling: 1, innovations: [row('a'), row('b', { proofTier: 'LIVE_PROVEN', liveReceipt: 'receipts/b.txt' })] }),
    'fake-live.json': json({ owedCeiling: 0, innovations: [row('a', { proofTier: 'LIVE_PROVEN', liveReceipt: 'receipts/none.txt' })] }),
  });
  after(() => { tree.cleanup(); });
  const run = (...argv: string[]): readonly [number, string] => {
    const out: string[] = [];
    return [main(['--repo', tree.dir, ...argv], (t) => { out.push(t); }), out.join('')];
  };
  const [ok, text] = run('--ledger', 'ledger.json', '--require', 'a', '--require-live', 'b', '--owed-max', '1', '--owed', '1');
  assert.equal(ok, 0, text);
  assert.match(text, /^PASS proof-tier \(0 finding\(s\)\)$/m);
  assert.match(text, /^ {2}LIVE_PROVEN 1: b \(receipts\/b\.txt\)$/m);
  // Planted bugs: each must turn the run red.
  assert.match(run('--ledger', 'ledger.json', '--require-live', 'a', '--owed-max', '1')[1], /HARD NOT_LIVE_PROVEN a/, 'a unit test is no live proof');
  assert.equal(run('--ledger', 'ledger.json')[0], 1, 'owedCeiling 1 over the default ratchet 0');
  assert.match(run('--ledger', 'ledger.json', '--owed-max', '1', '--owed', '2')[1], /OWED_OVER_CEILING/);
  assert.match(run('--ledger', 'fake-live.json')[1], /LIVE_WITHOUT_RECEIPT/, 'LIVE_PROVEN with no receipt on disk');
  assert.match(run('--ledger', 'missing.json')[1], /LEDGER_UNREADABLE/);
  assert.match(run('--ledger', 'ledger.json', '--owed-max', '1', '--json')[1], /"gate": "proof-tier"[\s\S]*"rows": \[/);
  assert.equal(run()[0], 2, 'no --ledger');
  assert.equal(run('--ledger', 'ledger.json', '--owed-max', '-1')[0], 2, 'a negative ratchet is bad usage');
  assert.equal(run('--ledger', 'ledger.json', '--bogus')[0], 2, 'an unknown flag is bad usage');
});
