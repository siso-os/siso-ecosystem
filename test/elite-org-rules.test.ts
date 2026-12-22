// corpus/ELITE-ORG-RULES.json is a promise list: 20 rules lifted from elite orgs. A rule either bites today (a live gate or rule
// file on disk that holds the rule's marker) or sits in a tracked roadmap with an owner and a target version. A rule that is
// neither is a promise nobody keeps, and fails here by id. The counts are printed so a drift in either direction is visible.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson, strings } from '../packages/contract/contract.api.ts';
import { KIT_ROOT } from '../test-support/support.ts';

/** An enforced rule: the file that carries it and a marker that must appear in it (empty = the file's existence is the proof). */
interface Live { readonly file: string; readonly marker: string }
interface Tracked { readonly owner: string; readonly targetVersion: string }

const AST = 'packages/lint/ast-grep/rules';
const LIVE: Readonly<Record<string, Live>> = {
  'stripe-mandatory-outbound-timeout': { file: `${AST}/ban-unbounded-fetch-no-timeout.yml`, marker: 'fetch' },
  'jpl-no-empty-catch-blocks': { file: `${AST}/ban-empty-catch.yml`, marker: 'catch' },
  'tiger-bounded-loops-and-concurrency': { file: `${AST}/ban-unbounded-promise-all.yml`, marker: 'Promise' },
  'boundary-unvalidated-json-parse': { file: `${AST}/ban-floating-json-parse-unvalidated.yml`, marker: 'JSON.parse' },
  'prod-structured-logs-no-console': { file: 'packages/lint/oxlint.json', marker: '"no-console": "error"' },
  'jpl-zero-warnings-and-ts-strict-plus': { file: 'tsconfig.json', marker: 'noUncheckedSideEffectImports' },
  'jpl-google-no-floating-or-misused-promises': { file: 'packages/lint/oxlint.typeaware.json', marker: 'no-floating-promises' },
  'meta-react-compiler-purity-rules': { file: 'packages/lint/oxlint.json', marker: 'react/purity' },
  'google-fdb-deterministic-sort-and-serialization': { file: 'packages/lint/oxlint.typeaware.json', marker: 'require-array-sort-compare' },
  'tiger-jpl-function-and-file-budget': { file: 'packages/lint/oxlint.json', marker: 'max-lines-per-function' },
  'noodle-fixture-hash-immutability': { file: '.agents/hooks/fixtures-immutability.ts', marker: '' },
  'anthropic-openai-guardrail-config-lock': { file: '.agents/hooks/command-guard.ts', marker: 'tsconfig.json' },
};
const ROADMAP: Readonly<Record<string, Tracked>> = {
  'google-exhaustive-unions-and-unsafe-any-wall': { owner: 'platform-lint', targetVersion: '2.0.0' },
  'google-tricorder-10pct-fp-killswitch': { owner: 'platform-gates', targetVersion: '2.0.0' },
  'stripe-minions-two-round-ci-cap': { owner: 'platform-agents', targetVersion: '2.1.0' },
  'cloudflare-bounded-body-cors-and-sigterm': { owner: 'platform-runtime', targetVersion: '2.1.0' },
  'tiger-split-compound-assertions': { owner: 'platform-lint', targetVersion: '2.1.0' },
  'tiger-big-endian-unit-suffixes': { owner: 'platform-contract', targetVersion: '2.1.0' },
  'meta-google-package-private-exports-wall': { owner: 'platform-gates', targetVersion: '2.1.0' },
  'oxide-statever-downgrade-and-no-ambient-singletons': { owner: 'platform-runtime', targetVersion: '2.2.0' },
};

const corpus = parseJson(readFileSync(join(KIT_ROOT, 'corpus', 'ELITE-ORG-RULES.json'), 'utf8'));
const ids = (isRecord(corpus) && Array.isArray(corpus['rules']) ? corpus['rules'] : []).filter(isRecord).map((r) => String(r['id']));
const liveProof = (l: Live): boolean => {
  const abs = join(KIT_ROOT, l.file);
  return existsSync(abs) && (l.marker === '' || readFileSync(abs, 'utf8').includes(l.marker));
};
const trackedProof = (t: Tracked): boolean => t.owner.trim() !== '' && /^\d+\.\d+\.\d+$/.test(t.targetVersion);

test('ELITE-ORG-RULES.json: all 20 rules are enforced on disk or tracked with an owner and a target version; none unmapped', (t) => {
  assert.equal(ids.length, 20, 'the corpus lists 20 rules');
  assert.equal(new Set(ids).size, ids.length, 'rule ids are unique');
  const enforced = ids.filter((id) => { const l = LIVE[id]; return l !== undefined && liveProof(l); });
  const tracked = ids.filter((id) => { const r = ROADMAP[id]; return r !== undefined && trackedProof(r) && !enforced.includes(id); });
  const unmapped = ids.filter((id) => !enforced.includes(id) && !tracked.includes(id));
  t.diagnostic(`ELITE-ORG-RULES: enforced ${enforced.length} / tracked ${tracked.length} / unmapped ${unmapped.length} of ${ids.length}`);
  assert.deepEqual(unmapped, [], `unmapped rules (no live gate on disk and no roadmap owner+targetVersion): ${unmapped.join(', ')}`);
  assert.equal(enforced.length + tracked.length, ids.length);
});

test('ELITE-ORG-RULES.json: the mapping names no rule the corpus does not have, and no rule is both enforced and tracked', () => {
  const known = new Set(ids);
  for (const id of [...Object.keys(LIVE), ...Object.keys(ROADMAP)]) assert.ok(known.has(id), `mapped rule ${id} is not in the corpus`);
  for (const id of Object.keys(LIVE)) assert.equal(ROADMAP[id], undefined, `${id} is both enforced and on the roadmap`);
});

test('ELITE-ORG-RULES.json: every astGrepRuleFiles entry exists on disk', () => {
  const files = isRecord(corpus) ? strings(corpus['astGrepRuleFiles']) : [];
  assert.ok(files.length > 0);
  for (const f of files) assert.ok(existsSync(join(KIT_ROOT, 'packages', 'lint', 'ast-grep', f)), `${f} is missing`);
});

test('planted fault: a live mapping whose marker is absent from its file is not enforcement', () => {
  assert.equal(liveProof({ file: 'tsconfig.json', marker: 'definitelyNotATsconfigOption' }), false);
  assert.equal(liveProof({ file: 'no/such/file.yml', marker: '' }), false);
  assert.equal(trackedProof({ owner: '', targetVersion: '2.0.0' }), false);
  assert.equal(trackedProof({ owner: 'platform-lint', targetVersion: 'soon' }), false);
});
