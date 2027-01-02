import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signReceipt, suiteCommitment, type SuiteManifest } from '../../bench/miner/index.ts';
import { main } from './index.ts';

test('judge CLI checks the signed JSONL against an independent head and never writes the ledger', t => {
  const dir = mkdtempSync(join(tmpdir(), 'evolve-judge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const suite: SuiteManifest = {
    id: 'B1', version: 'v1', cases: [{ id: 'B01', sha256: '0'.repeat(64) }],
    metrics: [{ id: 'time', unit: 'ms', best: 20, direction: 'min', kind: 'numeric', tolerance: 0, partnerIds: [] }],
  };
  const revision = 'a'.repeat(40), metrics = [{ id: 'time', unit: 'ms', value: 10, passed: true }];
  const first = signReceipt({
    schema: 'siso.bench-receipt/2', sequence: 1, previousHead: null, nonce: 'first', suite: suiteCommitment(suite),
    revision, metrics, evidenceSha256: 'f'.repeat(64),
  }, privateKey);
  const second = signReceipt({ ...first.body, sequence: 2, previousHead: first.witness, nonce: 'second' }, privateKey);
  const ledger = join(dir, 'ledger.jsonl'), receipt = join(dir, 'receipt.json');
  const manifest = join(dir, 'suite.json'), key = join(dir, 'public.pem');
  writeFileSync(manifest, JSON.stringify(suite));
  writeFileSync(key, publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(ledger, '');
  writeFileSync(receipt, JSON.stringify(first));
  const args = ['judge', '--ledger', ledger, '--receipt', receipt, '--suite', manifest, '--public-key', key, '--revision', revision];
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  assert.equal(main(args, io), 2);
  assert.equal(main([...args, '--expected-head', 'genesis'], io), 0);
  assert.match(lines.at(-1) ?? '', /"KEEP"/);
  assert.equal(readFileSync(ledger, 'utf8'), '');
  writeFileSync(receipt, JSON.stringify(second));
  const pinned = [...args, '--expected-head', first.witness];
  assert.equal(main(pinned, io), 1);
  assert.match(lines.at(-1) ?? '', /head mismatch/);
  writeFileSync(ledger, JSON.stringify(first) + '\n');
  assert.equal(main(pinned, io), 0);
  assert.match(lines.at(-1) ?? '', /"PASS"/);
  writeFileSync(manifest, JSON.stringify(suite).replace('"id":', '"id":"B1","id":'));
  assert.equal(main(pinned, io), 1);
  assert.match(lines.at(-1) ?? '', /duplicate key/);
  assert.equal(readFileSync(ledger, 'utf8'), JSON.stringify(first) + '\n');
});
