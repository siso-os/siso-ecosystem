import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { checkPromotionCandidate, checkVault, ingestAudit, initVault, parseIdeas, privateHits } from './index.ts';

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function tree(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'siso-vault-'));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  return root;
}
const scar = (n: number, guard: string | null): string =>
  JSON.stringify({ id: `SCAR-${n}`, bugClass: 'unbounded-fetch', guard, repro: `scars/SCAR-${n}/bad.*`, clean: `scars/SCAR-${n}/good.*` });
const ideas = (checked: number, unenforced: number): string => [
  '# Immortal ideas', '',
  ...Array.from({ length: checked }, (_, i) => `- idea ${i} holds forever -> check: SCAR-${i}`),
  ...Array.from({ length: unenforced }, (_, i) => `- loose idea ${i} → UNENFORCED (owner-${i})`), '',
].join('\n');
const guarded = (root: string, n: number, withBad = true): void => {
  writeFileSync(join(root, 'specs', 'scars', `SCAR-${n}.json`), scar(n, 'v2-fetch-no-signal'));
  mkdirSync(join(root, 'specs', 'scars', `SCAR-${n}`), { recursive: true });
  if (withBad) writeFileSync(join(root, 'specs', 'scars', `SCAR-${n}`, 'bad.ts'), 'await fetch(url);\n');
  writeFileSync(join(root, 'specs', 'scars', `SCAR-${n}`, 'good.ts'), 'await fetch(url, { signal });\n');
};

describe('checkVault', () => {
  test('init + a guarded scar + fully enforced ideas passes', () => {
    const root = tree({});
    assert.deepEqual(initVault(root), ['specs/VAULT.json', 'specs/IMMORTAL-IDEAS.md']);
    assert.deepEqual(initVault(root), []);
    writeFileSync(join(root, 'specs', 'IMMORTAL-IDEAS.md'), ideas(3, 0));
    guarded(root, 1);
    const r = checkVault(root);
    assert.deepEqual(r.findings, []);
    assert.equal(r.ok, true);
    assert.equal(r.stats.ideas, 3);
    assert.equal(r.stats.scars, 1);
    assert.equal(r.stats.unenforcedRatio, 0);
  });
  test('more than 10% UNENFORCED ideas fails; exactly 10% passes', () => {
    const root = tree({});
    initVault(root);
    writeFileSync(join(root, 'specs', 'IMMORTAL-IDEAS.md'), ideas(8, 2));
    const r = checkVault(root);
    assert.equal(r.ok, false);
    assert.ok(r.findings.some((f) => f.rule === 'vault/unenforced-ratio'));
    writeFileSync(join(root, 'specs', 'IMMORTAL-IDEAS.md'), ideas(9, 1));
    assert.equal(checkVault(root).ok, true);
    assert.equal(checkVault(root, { maxUnenforcedRatio: 0 }).ok, false);
  });
  test('an untagged idea fails, fenced code is not an idea', () => {
    const tags = parseIdeas('- tagged -> check: T03\n- just prose\n```\n- not an idea\n```\n* dropped → UNENFORCED ()\n').map((i) => i.tag);
    assert.deepEqual(tags, ['check', 'untagged', 'untagged']);
  });
  test('a guarded scar missing its bad fixture fails', () => {
    const root = tree({});
    initVault(root);
    guarded(root, 4, false);
    const r = checkVault(root);
    assert.equal(r.ok, false);
    assert.deepEqual(r.findings.map((f) => [f.rule, f.path]), [['vault/scar-fixture', 'specs/scars/SCAR-4.json']]);
  });
  test('VAULT.json items need kind, runner and source', () => {
    const root = tree({ 'specs/VAULT.json': JSON.stringify({ items: [{ kind: 'scar', runner: 'ast-grep' }] }), 'specs/IMMORTAL-IDEAS.md': '' });
    const r = checkVault(root);
    assert.equal(r.ok, false);
    assert.match(r.findings[0]?.message ?? '', /lacks source/);
  });
  test('open P0/P1 obligations need an owner and a check', () => {
    const lines = [
      { id: 'x-1', status: 'open', priority: 0 },
      { id: 'x-2', status: 'open', priority: 1, owner: 'ops', check: 'SCAR-1' },
      { id: 'x-3', status: 'closed', priority: 0 },
      { id: 'x-4', status: 'open', priority: 3 },
    ].map((l) => JSON.stringify(l)).join('\n');
    const root = tree({ '.beads/issues.jsonl': `${lines}\n` });
    initVault(root);
    const r = checkVault(root);
    assert.equal(r.stats.obligationsOpen, 3);
    assert.equal(r.stats.obligationsClosed, 1);
    assert.deepEqual(r.findings.map((f) => f.message), ['open P0 x-1 lacks owner and check']);
  });
});

describe('ingestAudit', () => {
  test('writes guardless scar stubs that checkVault counts UNENFORCED, and is idempotent', () => {
    const audit = { findings: [
      { id: 'AUD-1', rule: 'fetch-timeout', bugClass: 'unbounded-fetch', path: 'src/a.ts', message: 'fetch without a timeout' },
      { id: 'AUD-2', rule: 'empty-catch', bugClass: 'swallowed-error', path: 'src/b.ts', message: 'empty catch' },
    ] };
    const root = tree({ 'audit.json': JSON.stringify(audit) });
    initVault(root);
    const r = ingestAudit(root, join(root, 'audit.json'));
    assert.deepEqual(r.written, ['specs/scars/SCAR-1.json', 'specs/scars/SCAR-2.json']);
    const v = checkVault(root);
    assert.equal(v.stats.scarsUnenforced, 2);
    assert.deepEqual(v.findings.filter((f) => f.rule === 'vault/scar-unenforced').map((f) => f.path),
      ['specs/scars/SCAR-1.json', 'specs/scars/SCAR-2.json']);
    assert.equal(v.ok, false);
    assert.deepEqual(ingestAudit(root, join(root, 'audit.json')), { written: [], skipped: ['AUD-1', 'AUD-2'] });
  });
  test('refuses a malformed audit', () => {
    const root = tree({ 'audit.json': JSON.stringify({ nope: [] }) });
    assert.throws(() => ingestAudit(root, join(root, 'audit.json')), /findings/);
  });
});

describe('checkPromotionCandidate', () => {
  const HEADER = '// SPDX-License-Identifier: MIT\n';
  const RULE = `${HEADER}export const flags = (src: string): boolean => src.includes('TODO-BUG');\n`;
  const runner = (file: string): { ok: boolean } => ({ ok: !readFileSync(file, 'utf8').includes('TODO-BUG') });
  const clean = { 'rule.ts': RULE, 'bad.ts': 'call(); // TODO-BUG\n', 'good.ts': 'call();\n' };
  test('approves a clean MIT candidate where bad fails and good passes', () => {
    const r = checkPromotionCandidate(tree(clean), { runner, denylist: ['privateco'] });
    assert.deepEqual(r.findings, []);
    assert.equal(r.ok, true);
  });
  test('refuses a denylisted private term, a home path, a missing header and a network import', () => {
    const home = ['', 'home', 'someone', 'x'].join('/');
    const dir = tree({ ...clean, 'rule.ts': `${RULE}// built for PrivateCo at ${home}\n`, 'net.ts': "import { request } from 'node:https';\n" });
    const rules = checkPromotionCandidate(dir, { runner, denylist: ['privateco'] }).findings.map((f) => `${f.rule}:${f.path}:${f.message}`);
    assert.deepEqual(rules.toSorted(), [
      'promote/license:net.ts:no MIT header (SPDX-License-Identifier: MIT) in the first 5 lines',
      'promote/network:net.ts:uses node:https',
      'promote/private:rule.ts:denylisted private term',
      'promote/private:rule.ts:home path',
    ]);
  });
  test('refuses a missing bad fixture', () => {
    const r = checkPromotionCandidate(tree({ 'rule.ts': RULE, 'good.ts': 'call();\n' }), { runner });
    assert.deepEqual(r.findings.map((f) => f.rule), ['promote/fixture']);
  });
  test('refuses a guard that passes its bad fixture, and a candidate with no runner', () => {
    const r = checkPromotionCandidate(tree(clean), { runner: () => ({ ok: true }) });
    assert.deepEqual(r.findings.map((f) => `${f.rule}:${f.path}`), ['promote/proof:bad.ts']);
    assert.deepEqual(checkPromotionCandidate(tree(clean)).findings.map((f) => f.rule), ['promote/proof']);
  });
  test('privateHits finds emails and secret shapes', () => {
    assert.deepEqual(privateHits(`reach ${['someone', 'corp.dev'].join('@')}`), ['email address']);
    assert.deepEqual(privateHits('plain text'), []);
  });
});
