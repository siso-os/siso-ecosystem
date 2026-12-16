// Validator for corpus/BIG-PICTURE-BACKLOG.json (siso.big-picture-backlog/1): shape, ROI ranking, dependency graph,
// God Question and founder-prompt coverage, ledger consistency, and hygiene (zero personal paths, emails, client names).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../packages/contract/contract.api.ts';

type Json = Readonly<Record<string, unknown>>;
const isRec = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const strs = (v: unknown): readonly string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const PILLARS = new Set(['bedrock', 'ui', 'blocks', 'cockpit', 'corpus', 'agency-ops', 'infra']);
const STATUSES = new Set(['OPEN', 'IN_PROGRESS', 'BLOCKED_ON_FOUNDER', 'SHIPPED']);
const TEXT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'corpus', 'BIG-PICTURE-BACKLOG.json'), 'utf8');
/** Client and person names the backlog may not carry, as sha256 of a lower-case word or of two adjacent words joined:
 *  the guard holds and the source names none of them (oss-check's private-term scan). */
const PRIVATE_NAMES: ReadonlySet<string> = new Set([
  'a4e63bcacf6c172ad84f9f4523c8f1acaf33676fa76d3258c67b7e7bbf16d777',
  '6f9edcd3408cbda14a837e6a44fc5b7f64ccc9a2477c1498fcb13c777ffb9605',
  '707a3c64c7c00e52ae880442b769029d2d1328a29941df71c53332d153f87820',
  '04ded575ba1da9aa24daa22aedade66d1f3a87df59ab026f75a6ff5573597feb',
  'e08f3222574852684732b8e626c0a3253aa3ca895a088c601e567c2e95242c46',
]);
const privateNamesIn = (text: string): string[] => {
  const words = text.toLowerCase().replace(/đ/g, 'd').normalize('NFD').replace(/\p{M}/gu, '').match(/[a-z0-9]+/g) ?? [];
  const hash = (w: string): string => createHash('sha256').update(w).digest('hex');
  const pairs = words.flatMap((w, i) => [w, `${w}${words[i + 1] ?? ''}`]);
  return [...new Set(pairs.filter((w) => PRIVATE_NAMES.has(hash(w))))];
};
const parsed: unknown = parseJson(TEXT);
const DOC: Json = isRec(parsed) ? parsed : {};
const ITEMS: readonly Json[] = Array.isArray(DOC['items']) ? DOC['items'].filter(isRec) : [];
const gqIds = Array.from({ length: 23 }, (_, i) => `GQ-${String(i + 1).padStart(3, '0')}`);
const promptIds = Array.from({ length: 25 }, (_, i) => `P${String(i + 1).padStart(2, '0')}`);

test('backlog: schema, every item well-formed, every line <= 160 chars', () => {
  assert.equal(DOC['schema'], 'siso.big-picture-backlog/1');
  assert.ok(ITEMS.length >= 30, `${ITEMS.length} items`);
  const ids = new Set<string>();
  for (const it of ITEMS) {
    const id = str(it['id']);
    assert.match(id, /^BP-\d{3}$/);
    assert.ok(!ids.has(id), `duplicate ${id}`);
    ids.add(id);
    assert.ok(PILLARS.has(str(it['pillar'])), `${id} pillar`);
    assert.ok(STATUSES.has(str(it['status'])), `${id} status`);
    const roi = it['roi90'];
    assert.ok(typeof roi === 'number' && Number.isInteger(roi) && roi >= 0 && roi <= 100, `${id} roi90`);
    for (const k of ['title', 'whyItMatters', 'nextAction']) assert.ok(str(it[k]).length >= 10, `${id} ${k}`);
    const kill = it['killTest'];
    assert.ok(isRec(kill) && str(kill['run']).length > 0 && str(kill['pass']).length > 0, `${id} killTest needs run + pass`);
    assert.ok(strs(it['godQuestions']).length > 0, `${id} godQuestions`);
    assert.ok(strs(it['godQuestions']).every((g) => /^(GQ-\d{3}|DQ-[A-C])$/.test(g)), `${id} godQuestion ids`);
  }
  for (const [i, line] of TEXT.split('\n').entries()) assert.ok(line.length <= 160, `line ${i + 1} is ${line.length} chars`);
});

test('backlog: ranks are 1..n and sorted by roi90 descending', () => {
  for (const [i, it] of ITEMS.entries()) assert.equal(it['rank'], i + 1, str(it['id']));
  for (let i = 1; i < ITEMS.length; i += 1) {
    const prev = ITEMS[i - 1]?.['roi90'];
    const cur = ITEMS[i]?.['roi90'];
    assert.ok(typeof prev === 'number' && typeof cur === 'number' && prev >= cur, `rank ${i + 1} out of order`);
  }
});

test('backlog: dependsOn resolves and the graph is acyclic', () => {
  const deps = new Map(ITEMS.map((it) => [str(it['id']), strs(it['dependsOn'])]));
  for (const [id, ds] of deps) for (const d of ds) assert.ok(deps.has(d) && d !== id, `${id} -> ${d}`);
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, path: readonly string[]): void => {
    if (state.get(id) === 'done') return;
    assert.notEqual(state.get(id), 'visiting', `cycle: ${[...path, id].join(' -> ')}`);
    state.set(id, 'visiting');
    for (const d of deps.get(id) ?? []) visit(d, [...path, id]);
    state.set(id, 'done');
  };
  for (const id of deps.keys()) visit(id, []);
});

test('backlog: GQ-001..GQ-023 ledger is complete and matches the items', () => {
  const ledger = DOC['godQuestionLedger'];
  assert.ok(isRec(ledger));
  for (const gq of gqIds) {
    const row: unknown = ledger[gq];
    assert.ok(isRec(row), `${gq} missing from ledger`);
    const using = ITEMS.filter((it) => strs(it['godQuestions']).includes(gq)).map((it) => str(it['id']));
    if (row['state'] === 'COVERED') {
      assert.ok(using.length > 0, `${gq} covered by no item`);
      assert.deepEqual(strs(row['itemIds']), using, `${gq} ledger drifted from items`);
    } else {
      assert.ok(row['state'] === 'ABSORBED' || row['state'] === 'PHANTOM', `${gq} state`);
      assert.ok(str(row['note']).length >= 10, `${gq} needs a reason`);
      assert.deepEqual(using, [], `${gq} is retired but still cited`);
    }
  }
});

test('backlog: every founder prompt P01..P25 maps to at least one item, and the map matches item sources', () => {
  const cov = DOC['founderPromptCoverage'];
  assert.ok(isRec(cov));
  for (const p of promptIds) {
    const using = ITEMS.filter((it) => strs(it['sources']).includes(p)).map((it) => str(it['id']));
    assert.ok(using.length > 0, `${p} uncovered`);
    assert.deepEqual(strs(cov[p]), using, `${p} coverage drifted from items`);
  }
});

test('backlog: hygiene: no personal paths, emails, secrets or client/person names', () => {
  assert.doesNotMatch(TEXT, /\/(home|Users)\/|~\//, 'personal path');
  assert.doesNotMatch(TEXT, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, 'email');
  assert.deepEqual(privateNamesIn(TEXT), [], 'client or person name');
  assert.doesNotMatch(TEXT, /\b(sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[A-Z0-9]{12,})/, 'secret-shaped token');
});
