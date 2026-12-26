// Each release rule is proven by a planted violation, and a clean tree must produce no findings at all.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBrandAllowRatchet, evaluateReleaseAudience, parsePartnerLedger } from './provenance-gate.ts';
import type { ProvenanceClass, ReleaseInput } from './provenance-gate.ts';

const REF = '/// <reference types="node" />\n', CODE = 'export const a = 1;\n';
const clean = (over: Partial<ReleaseInput> = {}): ReleaseInput => ({
  audience: 'public',
  files: [{ path: 'src/a.ts', content: `${REF}${CODE}`, preRenderContent: `${REF}${CODE}` }, { path: 'LICENSE', content: 'MIT\n' }],
  provenanceMap: { 'src/a.ts': 'public-clean', LICENSE: 'public-clean' },
  brandWords: ['example-brand'], aliasScopes: ['@acme/'], requiredLicenses: ['LICENSE'], ...over,
});
const withFile = (content: string, over: Partial<ReleaseInput> = {}): ReleaseInput =>
  clean({ files: [{ path: 'src/a.ts', content, preRenderContent: content }, { path: 'LICENSE', content: 'MIT\n' }], ...over });
const codes = (input: ReleaseInput): string[] => evaluateReleaseAudience(input).findings.map((f) => f.code);
const tag = (kind: ProvenanceClass): Partial<ReleaseInput> => ({ provenanceMap: { 'src/a.ts': kind, LICENSE: 'public-clean' } });

test('a clean public tree passes with no findings and no warnings', () => {
  const verdict = evaluateReleaseAudience(clean());
  assert.deepEqual([verdict.ok, verdict.findings, verdict.warnings], [true, [], []]);
});

test('CLIENT_DERIVED_IN_PUBLIC: by tag, and by partner path over a looser tag', () => {
  assert.deepEqual(codes(clean(tag('client-derived'))), ['CLIENT_DERIVED_IN_PUBLIC']);
  for (const path of ['src/a.ts', './src/a.ts', 'src\\a.ts']) {
    const verdict = evaluateReleaseAudience(clean({ partnerDerivedPaths: new Set([path]) }));
    assert.deepEqual(verdict.findings.map((f) => f.code), ['CLIENT_DERIVED_IN_PUBLIC'], path);
    assert.equal(verdict.classes.get('src/a.ts'), 'client-derived');
  }
  assert.deepEqual(codes(clean({ ...tag('client-derived'), audience: 'private' })), []);
});

test('an owner sign-off turns client-derived into a warning and exempts nothing else', () => {
  const signed = evaluateReleaseAudience(clean({ ...tag('client-derived'), ownerPublicSignOff: true }));
  assert.equal(signed.ok, true);
  assert.match(signed.warnings.join(), /src\/a\.ts: client-derived/);
  assert.deepEqual(codes(withFile('example-brand', { ...tag('client-derived'), ownerPublicSignOff: true })), ['BRAND_LEAK']);
  assert.deepEqual(codes(clean({ ...tag('internal-ops'), ownerPublicSignOff: true })), ['INTERNAL_OPS_IN_PUBLIC']);
});

test('INTERNAL_OPS_IN_PUBLIC: by tag, and for a misspelt tag', () => {
  assert.deepEqual(codes(clean(tag('internal-ops'))), ['INTERNAL_OPS_IN_PUBLIC']);
  const misspelt = JSON.parse('{"src/a.ts":"public","LICENSE":"public-clean"}') as Record<string, ProvenanceClass>;
  assert.deepEqual(codes(clean({ provenanceMap: misspelt })), ['INTERNAL_OPS_IN_PUBLIC']);
});

test('a public file with no tag is named in a warning', () => {
  const verdict = evaluateReleaseAudience(clean({ provenanceMap: { LICENSE: 'public-clean' } }));
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.warnings, ['src/a.ts: no provenance tag, treated as public-clean']);
});

test('strict releases need an explicit classification for every file, even with partner sign-off', () => {
  for (const audience of ['public', 'private'] as const) {
    const verdict = evaluateReleaseAudience(clean({
      audience, strictUnclassified: true, provenanceMap: {}, partnerDerivedPaths: new Set(['src/a.ts']), ownerPublicSignOff: true,
    }));
    assert.equal(verdict.ok, false);
    assert.deepEqual(verdict.findings.map((f) => [f.path, f.code]), [['src/a.ts', 'UNCLASSIFIED_FILE'], ['LICENSE', 'UNCLASSIFIED_FILE']]);
    for (const f of verdict.findings) {
      assert.ok(f.message.includes(`${f.path}:1`));
      assert.match(f.message, /Fix: .*provenanceMap/);
    }
    assert.equal(verdict.classes.get('src/a.ts'), 'client-derived');
    assert.equal(verdict.classes.has('LICENSE'), false);
    assert.equal(verdict.warnings.some((w) => w.includes('public-clean')), false);
  }
});

test('strict releases accept normalized paths and still check other rules on unclassified files', () => {
  const strict = clean({ strictUnclassified: true, provenanceMap: { './src\\a.ts': 'public-clean', LICENSE: 'public-clean' } });
  assert.equal(evaluateReleaseAudience(strict).ok, true);
  assert.deepEqual(codes(withFile('example-brand', { strictUnclassified: true, provenanceMap: { LICENSE: 'public-clean' } })),
    ['UNCLASSIFIED_FILE', 'BRAND_LEAK']);
});

test('BRAND_LEAK: any letter case, in content or path, unless exempted; private releases may carry the brand', () => {
  const leaky = withFile('const x = "Example-Brand";');
  assert.deepEqual(codes(leaky), ['BRAND_LEAK']);
  assert.deepEqual(codes(clean({ files: [...clean().files, { path: 'src/example-brand.ts', content: CODE }] })), ['BRAND_LEAK']);
  for (const entry of ['example-brand', 'src/a.ts', 'src/a.ts:example-brand']) {
    assert.deepEqual(codes({ ...leaky, brandAllowList: new Set([entry]) }), [], entry);
  }
  assert.deepEqual(codes({ ...leaky, brandAllowList: new Set(['src/b.ts', 'src/a.ts:other']) }), ['BRAND_LEAK']);
  assert.deepEqual(codes({ ...leaky, audience: 'private' }), []);
});

test('ALIAS_SCOPE_COLLISION, MISSING_LICENSE and DIRECTIVE_STRIPPED hold for both audiences', () => {
  for (const audience of ['public', 'private'] as const) {
    assert.deepEqual(codes(clean({ audience })), []);
    assert.deepEqual(codes(withFile("import '@acme/ui';", { audience })), ['ALIAS_SCOPE_COLLISION']);
    assert.deepEqual(codes(clean({ audience, requiredLicenses: ['LICENSE', 'NOTICE'] })), ['MISSING_LICENSE']);
    const blank = [{ path: 'LICENSE', content: ' \n' }];
    assert.deepEqual(codes(clean({ audience, files: blank })), ['MISSING_LICENSE']);
    const stripped = [{ path: 'src/a.ts', content: CODE, preRenderContent: `${REF}${CODE}` }, { path: 'LICENSE', content: 'MIT' }];
    assert.deepEqual(codes(clean({ audience, files: stripped })), ['DIRECTIVE_STRIPPED']);
  }
});

test('losing one of two directives is caught; renaming a directive value is not a loss', () => {
  const file = (content: string): ReleaseInput => clean({
    files: [{ path: 'src/a.ts', content, preRenderContent: `${REF}/// <reference types="@acme/env" />\n` }, { path: 'LICENSE', content: 'MIT' }],
  });
  assert.deepEqual(codes(file(REF)), ['DIRECTIVE_STRIPPED']);
  assert.deepEqual(codes(file(`${REF}/// <reference types="@public/env" />\n`)), []);
});

test('an empty brand word or scope is a configuration error', () => {
  assert.throws(() => evaluateReleaseAudience(clean({ brandWords: [''] })), /brandWords/);
  assert.throws(() => evaluateReleaseAudience(clean({ aliasScopes: [' '] })), /aliasScopes/);
});

test('the ledger drops exact duplicate pairs, counts them, and feeds the gate', () => {
  const row = (ours: string, theirs: string, note: string): string => JSON.stringify({ ours, theirs, note });
  const ledger = parsePartnerLedger([
    row('src/a.ts', 'lib/a.ts', 'first'), row('src/a.ts', 'lib/a.ts', 'again'), '', row('src/a.ts', 'lib/b.ts', 'other source'),
    row('src/a.ts', 'lib/a.ts', 'third'), row('./src/c.ts', 'lib/c.ts', 'c'),
  ].join('\n'));
  assert.equal(ledger.uniquePairs.length, 3);
  assert.equal(ledger.duplicateCount, 2);
  assert.deepEqual([...ledger.derivedPaths], ['src/a.ts', 'src/c.ts']);
  assert.deepEqual(codes(clean({ partnerDerivedPaths: ledger.derivedPaths })), ['CLIENT_DERIVED_IN_PUBLIC']);
});

test('an unreadable ledger line throws instead of hiding a derived file', () => {
  for (const line of ['{oops', '[]', '{"ours":"a"}', '{"ours":"","theirs":"b"}']) assert.throws(() => parsePartnerLedger(`\n${line}`), /line 2/, line);
});

test('BRAND_ALLOW_GREW: the allow list may shrink or hold, never grow', () => {
  assert.deepEqual([checkBrandAllowRatchet(3, 3).ok, checkBrandAllowRatchet(3, 2).ok], [true, true]);
  for (const [before, now] of [[3, 4], [Number.NaN, 0], [3, Number.NaN], [3, -1]] as const) {
    const r = checkBrandAllowRatchet(before, now);
    assert.equal(r.ok ? 'ok' : r.code, 'BRAND_ALLOW_GREW');
  }
});

test('unclassified non-strict files record public-clean in classes map', () => {
  const verdict = evaluateReleaseAudience(clean({ provenanceMap: {} }));
  assert.equal(verdict.ok, true);
  assert.equal(verdict.classes.get('src/a.ts'), 'public-clean');
});
