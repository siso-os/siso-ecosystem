// The release check: one good record gets a yes, and every planted fault gets its own no.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { evaluateReleaseReceipt, signReleaseRun, type ReleaseRun, type ReleaseStep, type ReleaseWanted } from './index.ts';

const C = 'c'.repeat(40), OLD = 'd'.repeat(40), H = 'a'.repeat(64), AT = '2026-12-22T18:00:00Z', MIN = 60_000;
const box = generateKeyPairSync('ed25519'), stranger = generateKeyPairSync('ed25519');
const pub = (k: typeof box): string => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const step = (id: string, more: Partial<ReleaseStep> = {}): ReleaseStep => ({ id, exit: 0, outcome: 'pass', bodySha256: H, ...more });
const RUN: ReleaseRun = { ranOn: 'practice-1', steps: [step('unit'), step('whole-show', { kind: 'real' })], services: { api: C, media: C } };
const BY = { id: 'run/1', commit: C, at: AT, keyName: 'practice-1', key: box.privateKey };
const WANT: ReleaseWanted = {
  commit: C, now: Date.parse(AT) + 5 * MIN, maxAgeMs: 60 * MIN, requiredSteps: ['unit', 'whole-show'], needsReal: ['whole-show'],
  services: ['api', 'media'], keys: { 'practice-1': pub(box) },
};
/** What a file would hold: the record goes through JSON, as it does between the two machines. */
const sent = (run: ReleaseRun = RUN, by: Partial<typeof BY> = {}): unknown => JSON.parse(JSON.stringify(signReleaseRun(run, { ...BY, ...by })));
const why = (signed: unknown, want: Partial<ReleaseWanted> = {}): string => {
  const v = evaluateReleaseReceipt(signed, { ...WANT, ...want });
  assert.equal(v.allow, v.reasons.length === 0);
  return v.reasons.join('\n');
};
const steps = (...all: ReleaseStep[]): unknown => sent({ ...RUN, steps: all });

test('a complete, fresh, signed run of exactly this commit gets a yes, also at the last allowed moment', () => {
  assert.equal(why(sent()), '');
  assert.equal(why(sent(), { now: Date.parse(AT) + 60 * MIN }), '');
  assert.equal(why(sent(), { now: Date.parse(AT) - MIN }), '', 'a minute of difference between two clocks');
});

test('the commit must be this one, in full', () => {
  assert.match(why(sent(RUN, { commit: OLD })), /the run tested d{40}, not c{40}/);
  assert.match(why(sent(RUN, { commit: 'ccccccc' })), /the run tested ccccccc, not/);
  assert.match(why(sent(RUN, { commit: 'ccccccc' }), { commit: 'ccccccc' }), /not all 40 characters/, 'seven that match are still seven');
});

test('an old run, one from the future and a missing clock or limit are refused', () => {
  assert.match(why(sent(), { now: Date.parse(AT) + 60 * MIN + 1 }), /is too old/);
  assert.match(why(sent(), { now: Date.parse(AT) - MIN - 1 }), /lies in the future/);
  assert.match(why(sent(), { now: Number.NaN }), /is too old[\s\S]*lies in the future/);
  for (const maxAgeMs of [0, Number.NaN]) assert.match(why(sent(), { maxAgeMs, now: Date.parse(AT) }), /is too old/);
});

test('every service of the release ran this commit, and no other service was up', () => {
  assert.equal(why(sent({ ...RUN, services: { api: C } })), 'media: was not up in the run');
  assert.equal(why(sent({ ...RUN, services: { api: C, media: OLD } })), `media: ran ${OLD}`);
  assert.equal(why(sent({ ...RUN, services: { api: C, media: C, chat: C } })), 'chat: was up in the run, and this release does not start it');
  assert.match(why(sent(), { services: [] }), /nobody said which services/);
  assert.equal(why(sent(), { services: ['api', 'media', 'toString'] }), 'toString: was not up in the run');
});

test('a step that needs the real thing cannot pass on a stand-in, or by not saying what it ran on', () => {
  assert.equal(why(steps(step('unit'), step('whole-show', { kind: 'double' }))), 'whole-show: must run on the real thing, and the record says double');
  assert.equal(why(steps(step('unit'), step('whole-show'))), 'whole-show: must run on the real thing, and the record says nothing');
  assert.match(why(sent(), { needsReal: ['ghost'] }), /ghost: must run on the real thing/);
});

test('skipped, not measured, failed, missing, unknown and doubled steps are refused', () => {
  const show = step('whole-show', { kind: 'real' });
  for (const outcome of ['skipped', 'not-measured'] as const) {
    assert.equal(why(steps(step('unit', { outcome }), show)), `the run ended as inconclusive\nunit: ${outcome}`);
  }
  assert.equal(why(steps(step('unit', { outcome: 'fail' }), show)), 'the run ended as fail\nunit: fail');
  assert.equal(why(steps(step('unit', { exit: 1 }), show)), 'the run ended as fail\nunit: exit code 1');
  assert.equal(why(steps(show)), 'unit: no receipt');
  assert.equal(why(steps(step('unit'), show, step('extra'))), 'unknown step receipt: extra');
  assert.match(why(steps(step('unit'), step('unit'), show)), /unit: 2 receipts/);
  assert.equal(why(steps(step('unit', { bodySha256: 'short' }), show)), 'unit: receipt has no valid SHA-256');
  assert.match(why(sent(), { requiredSteps: [] }), /no required steps/);
});

test('only a pinned key counts, and nothing may change after the signature', () => {
  assert.equal(why(sent(RUN, { keyName: 'laptop' })), 'no pinned key is called laptop');
  assert.equal(why(sent(RUN, { keyName: 'toString' })), 'no pinned key is called toString');
  assert.equal(why(sent(RUN, { key: stranger.privateKey })), 'the signature is not from practice-1');
  assert.equal(why(sent(), { keys: { 'practice-1': 'bm90IGEga2V5' } }), 'the pinned key practice-1 is not a public key');
  const good = signReleaseRun(RUN, BY), { sig: _, signerKid: __, ...unsigned } = good.receipt;
  assert.equal(why({ receipt: good.receipt, run: { ...RUN, ranOn: 'elsewhere' } }), 'the run is not the one that was signed');
  assert.equal(why({ receipt: { ...good.receipt, producedAt: '2026-12-22T18:04:00Z' }, run: RUN }), 'the signature is not from practice-1');
  assert.equal(why({ receipt: unsigned, run: RUN }), 'the record is not signed');
});

test('what cannot be read is refused, never thrown, and the signer will not sign it', () => {
  const good = signReleaseRun(RUN, BY), run = (more: Readonly<Record<string, unknown>>): unknown => ({ receipt: good.receipt, run: { ...RUN, ...more } });
  const odd = (more: Readonly<Record<string, unknown>>): unknown => run({ steps: [{ ...step('unit'), ...more }] });
  const cases: readonly [unknown, RegExp][] = [
    [null, /not a signed release run/], [{ ...good, note: 'trust me' }, /not a signed release run/], [{ receipt: {}, run: RUN }, /schema is/],
    [{ receipt: good.receipt, run: [] }, /not a release run/], [run({ note: 1 }), /not a release run/], [run({ ranOn: '' }), /which box/],
    [run({ steps: 'all' }), /no steps or no services/], [run({ services: { api: 1 } }), /api: no version/], [run({ steps: [{}] }), /a step has no id/],
    [odd({ note: 1 }), /unit: unknown field note/], [odd({ exit: '0' }), /unit: no exit code/], [odd({ outcome: 'fine' }), /unit: outcome must be one of/],
    [odd({ kind: 'nearly' }), /unit: kind must be/], [odd({ bodySha256: 7 }), /unit: no hash/],
  ];
  for (const [signed, expected] of cases) assert.match(why(signed), expected);
  assert.throws(() => signReleaseRun({ ...RUN, ranOn: '' }, BY), /which box/);
  assert.throws(() => signReleaseRun(RUN, { ...BY, at: 'today' }), /producedAt/);
});
