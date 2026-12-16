import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkCoverage, parseCorpus, parseMappings } from './elite-rules-coverage-gate.ts';
import type { CorpusRule, RuleGateMapping } from './elite-rules-coverage-gate.ts';
import { codes } from './test-util.ts';

const rules: CorpusRule[] = [
  { id: 'outbound-timeout', enforcementLayer: 'ast-grep' },
  { id: 'no-float-money', enforcementLayer: 'gate' },
];

const mappings: RuleGateMapping[] = [
  { ruleId: 'outbound-timeout', gate: 'rules/outbound-timeout.yml', active: true,
    badFixture: 'fixtures/outbound-timeout/bad.ts', goodFixture: 'fixtures/outbound-timeout/good.ts' },
  { ruleId: 'no-float-money', gate: 'gates/float-money.ts', active: true,
    badFixture: 'fixtures/float-money/bad.sql', goodFixture: 'fixtures/float-money/good.sql' },
];

const allFiles = new Set(mappings.flatMap((m) => [m.gate, m.badFixture, m.goodFixture]));
const exists = (p: string): boolean => allFiles.has(p);
/** A stand-in gate runner: a fixture counts as flagged when its path names the bad twin. */
const honest = (_m: RuleGateMapping, fixture: string): boolean => fixture.includes('/bad.');

describe('elite-rules-coverage-gate', () => {
  test('passes when every rule maps 1-to-1 to an active gate whose fixtures prove it', () => {
    const r = checkCoverage({ rules, mappings, exists, flags: honest });
    assert.equal(r.ok, true);
    assert.deepEqual(codes(r), []);
    assert.equal(r.stats['proven'], 2);
  });

  test('a prose-only rule and an unmapped rule both fail (planted fault)', () => {
    const withProse = [...rules, { id: 'be-nice-to-reviewers', enforcementLayer: 'prose' }];
    assert.deepEqual(codes(checkCoverage({ rules: withProse, mappings, exists })), ['PROSE_ONLY', 'UNMAPPED_RULE']);
  });

  test('duplicate rules, double mappings, shared gates and orphan mappings fail', () => {
    const first = mappings[0];
    assert.ok(first !== undefined);
    const doubled = [...mappings, { ...first, gate: 'rules/outbound-timeout-v2.yml' }];
    const files = new Set([...allFiles, 'rules/outbound-timeout-v2.yml']);
    assert.deepEqual(codes(checkCoverage({ rules, mappings: doubled, exists: (p) => files.has(p) })), ['RULE_MAPPED_TWICE']);
    const shared = mappings.map((m) => ({ ...m, gate: 'gates/one-for-all.ts' }));
    const sharedFiles = new Set([...allFiles, 'gates/one-for-all.ts']);
    assert.deepEqual(codes(checkCoverage({ rules, mappings: shared, exists: (p) => sharedFiles.has(p) })), ['GATE_SHARED']);
    const orphan = [...mappings, { ...first, ruleId: 'deleted-rule', gate: 'gates/old.ts' }];
    const orphanFiles = new Set([...allFiles, 'gates/old.ts']);
    assert.deepEqual(codes(checkCoverage({ rules, mappings: orphan, exists: (p) => orphanFiles.has(p) })), ['ORPHAN_MAPPING']);
    const dupRules = [...rules, { id: 'no-float-money', enforcementLayer: 'gate' }];
    assert.ok(codes(checkCoverage({ rules: dupRules, mappings, exists })).includes('RULE_DUPLICATE'));
  });

  test('an inactive gate, a missing file and a shared fixture fail', () => {
    const m = mappings.map((x, i) => (i === 0 ? { ...x, active: false } : { ...x, goodFixture: x.badFixture }));
    assert.deepEqual(codes(checkCoverage({ rules, mappings: m, exists })), ['FIXTURE_SAME', 'GATE_INACTIVE']);
    assert.deepEqual(codes(checkCoverage({ rules, mappings, exists: () => false })), Array(6).fill('FILE_MISSING'));
  });

  test('the runner proves the gate: a blind gate and a trigger-happy gate both fail', () => {
    const blind = checkCoverage({ rules, mappings, exists, flags: () => false });
    assert.deepEqual(codes(blind), ['FIXTURE_NOT_CAUGHT', 'FIXTURE_NOT_CAUGHT']);
    const noisy = checkCoverage({ rules, mappings, exists, flags: () => true });
    assert.deepEqual(codes(noisy), ['FIXTURE_FALSE_POSITIVE', 'FIXTURE_FALSE_POSITIVE']);
  });

  test('an empty corpus is vacuous, not green', () => {
    assert.deepEqual(codes(checkCoverage({ rules: [], mappings: [], exists })), ['EMPTY_CORPUS']);
  });

  test('parsers turn malformed JSON into errors instead of crashing', () => {
    assert.deepEqual(parseCorpus({ rules: [{ id: 'a', enforcementLayer: 'gate' }, { nope: 1 }, 7] }), {
      rules: [{ id: 'a', enforcementLayer: 'gate' }],
      errors: ['rules[1] has no string id', 'rules[2] has no string id'],
    });
    assert.deepEqual(parseCorpus([]).errors, ['corpus has no `rules` array']);
    const parsed = parseMappings({ mappings: [{ ruleId: 'a', gate: 'g', badFixture: 'b', goodFixture: 'c', active: true }, 'x', { ruleId: 'a' }] });
    assert.equal(parsed.mappings.length, 1);
    assert.equal(parsed.mappings[0]?.active, true);
    assert.equal(parsed.errors.length, 2);
    assert.deepEqual(parseMappings(null).errors, ['mapping file has no `mappings` array']);
  });
});
