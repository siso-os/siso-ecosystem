// SPDX-License-Identifier: MIT
// Catches a missing core, an adapter that cannot run through the package export, and a migration allowed before backup.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { rattleCores as cores } from '@siso/ecosystem/formal';
import { must, parseCents } from '../contract/index.ts';
import { sha256 } from '../contract/contract.api.ts';

test('the catalog covers exactly the production cores and their proof suites', () => {
  const entries = readdirSync(import.meta.dirname, { withFileTypes: true });
  const names = Object.keys(cores).toSorted();
  for (const suffix of ['-core', '-proof.test.ts']) {
    const found = entries.filter((e) => e.name.endsWith(suffix) && (suffix === '-core' ? e.isDirectory() : e.isFile()));
    assert.deepEqual(found.map((e) => e.name.slice(0, -suffix.length)).toSorted(), names);
  }
});

for (const [name, { runtime, table }] of Object.entries(cores)) {
  test(`${name} has its proof, program and declared portable artifacts`, () => {
    const dir = join(import.meta.dirname, `${name}-core`);
    const read = (file: string) => readFileSync(join(dir, file));
    assert.match(read('src/main.rt').toString(), /^\s*ensures /m);
    assert.ok(read('specs/Lib.antt').length > 0);
    assert.match(read('proofs/Lib.antt').toString(), /default_tactic/);
    const binary = `${name}-linux-x64`;
    assert.equal(read(binary).subarray(0, 4).toString(), '\x7fELF');
    if (process.platform === 'linux' && process.arch === 'x64') {
      const result = spawnSync(join(dir, binary), { input: '', timeout: 5000 });
      assert.equal(result.status, 0, result.error?.message);
    }
    const files = readdirSync(dir);
    assert.deepEqual(files.filter((f) => f.endsWith('.wasm')), runtime === 'wasm' ? [`${name}.wasm`] : []);
    assert.deepEqual(files.filter((f) => f.endsWith('.bin')), table ? [table] : []);
    if (table) {
      const hashes = read('tables.sha256').toString().split('\n');
      for (const file of ['src/main.rt', binary, 'tables.txt', table]) {
        assert.ok(hashes.includes(`${sha256(read(file))}  ${file}`), file);
      }
    }
  });
}

// These questions exercise the actual client adapters, including Wasm instantiation and lookup reads.
const probes: Record<keyof typeof cores, () => Promise<void>> = {
  async 'agent-lease'() {
    const { EMPTY_BOOK, claimLease } = await cores['agent-lease'].load();
    const first = claimLease(EMPTY_BOOK, 'a', 'src', 0, 10);
    assert.equal(first.said, 'yes');
    assert.equal(claimLease(first.book, 'b', 'src/file', 1, 10).said, 'taken');
  },
  async approvals() {
    const { twoAbove } = await cores.approvals.load();
    const required = twoAbove({ USD: 100 });
    assert.equal(required({ scope: 's', kind: 'pay', subject: 'x', body: null, currency: 'USD', amountMinor: 101 }), 2);
  },
  async backoff() {
    const { fullJitter } = await cores.backoff.load();
    assert.equal(fullJitter(10, { baseMs: 10, capMs: 100, rng: () => 0.5 }), 50);
  },
  async 'cache-invalidation'() {
    const { keptPassHolds } = await cores['cache-invalidation'].load();
    const now = { input: sha256('input'), rule: sha256('rule'), toolchain: sha256('tools') };
    const kept = { ...now, corrupt: false, passed: true };
    assert.ok(keptPassHolds(kept, now));
    assert.equal(keptPassHolds(kept, { ...now, rule: sha256('changed') }), false);
  },
  async 'egress-relay'() {
    const { stepProvedRelay } = await cores['egress-relay'].load();
    const relay = stepProvedRelay({
      verdict: 'open', live: true, held: false, delivered: false, epoch: 1, refusedCount: 0,
      credentials: 1, dialedWith: 1, bufferedBytes: 0, lastDrainAt: 0, deliveredAt: 0,
    }, { kind: 'tick', now: 1 }, { maxBufferedBytes: 10, maxStallMs: 10, refusalLimit: 2 });
    assert.equal(relay.flowing, false);
  },
  async 'external-write'() {
    const { stepProvedWrite } = await cores['external-write'].load();
    const restarted = stepProvedWrite(
      { phase: 'in-flight', policy: 'one-shot', route: 'light', attempts: 1, notBefore: 0 },
      { units: 1, at: 0, pausedUntil: 0, blocked: false }, { kind: 'restarted', now: 1 },
      { burst: 2, perMs: 1, cooldownMs: 10, settleMs: 10, maxAttempts: 2 });
    assert.equal(restarted.write.phase, 'verify');
  },
  async landing() {
    const { landingLine } = await cores.landing.load();
    const result = landingLine({
      main: 'm', red: false, held: false, room: 1, waiting: 0,
      line: [{ pr: 1, commit: 'a', repair: false, overtaken: 0 }],
      checks: [{ commit: 'a', on: 'm', makes: 'ma', first: true, state: 'green' }],
    });
    assert.equal(result.line[0]?.word, 'lock');
  },
  async ledger() {
    const { IdempotencyLedger } = await cores.ledger.load();
    const ledger = new IdempotencyLedger<number>({ maxKeys: 2 });
    let count = 0;
    const run = () => ledger.run('key', {}, async () => ++count);
    assert.equal((await run()).kind, 'applied');
    assert.deepEqual(await run(), { kind: 'replayed', value: 1 });
    assert.equal(count, 1);
  },
  async money() {
    const { splitHamilton } = await cores.money.load();
    assert.deepEqual(splitHamilton(must(parseCents(1002)), [70, 30]), [701, 301]);
  },
  async 'policy-rls'() {
    const { may } = await cores['policy-rls'].load();
    assert.equal(may({ actor: 'a', owner: 'a', role: 'reader', action: 'read', home: 'a', tenant: 'b', approved: true }), false);
  },
  async release() {
    const { initial, step, broken } = await cores.release.load();
    const ready = step(step(initial(), { kind: 'lift' }).state, { kind: 'shipDev', sha: 1 }).state;
    assert.equal(step(ready, { kind: 'migrate' }).ok, false);
    assert.deepEqual(broken(ready), []);
    const { createGate } = await import('@siso/ecosystem/deploy');
    const planted = createGate({ faults: ['migrateWithoutBackup'] });
    assert.deepEqual(broken(planted(ready, { kind: 'migrate' }).state), ['backupBeforeMigrate']);
  },
  async 'release-crash'() {
    const { releaseFrameChecksum, isReleaseFrameValid } = await cores['release-crash'].load();
    const sum = releaseFrameChecksum(1, 2, 3);
    assert.ok(isReleaseFrameValid(16, 1, 2, 3, sum));
    assert.equal(isReleaseFrameValid(15, 1, 2, 3, sum), false);
  },
  async 'scar-ratchet'() {
    const { scarRatchet } = await cores['scar-ratchet'].load();
    const increase = { held: 2, skippedRequired: 0, waivedGuards: 0, waiverBudget: 0, today: 1, waivedUntil: 0 };
    assert.deepEqual(scarRatchet(1, [increase]), { verdicts: ['REJECT'], held: 1 });
  },
  async 'secret-egress'() {
    const { mayGrant } = await cores['secret-egress'].load();
    const artifact = { publicOss: true, privateVault: false, complianceFenced: false, liveFrozen: false, secretHit: false, unscanned: false };
    assert.ok(mayGrant('ALLOW_PUBLIC_EGRESS', artifact));
    assert.equal(mayGrant('ALLOW_PUBLIC_EGRESS', { ...artifact, secretHit: true }), false);
  },
  async shard() {
    const { inShard, parseShard } = await cores.shard.load();
    assert.equal(parseShard('3/2'), null);
    assert.deepEqual(inShard([1, 2, 3], { index: 1, count: 2 }), [1, 3]);
  },
};
for (const [name, probe] of Object.entries(probes)) test(`${name} through the formal door`, probe);
