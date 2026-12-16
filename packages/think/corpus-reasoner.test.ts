import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import { buildCorpusSlices, compileCorpusBrief, formatCorpusBrief, resolveCorpusDir } from './corpus-reasoner.ts';

const repoDir = resolve(import.meta.dirname, '../..');
const corpusDir = join(repoDir, 'corpus');
const cases = [
  ['greenfield agents beyond demos', 'S12-019'], ['Dune client framework', 'S12-020'], ['potetolang', 'S12-021'],
  ['disable-model-invocation', 'S12-022'], ['statechart trust', 'S12-023'], ['buy-hard software factory', 'S12-024'],
  ['event-driven wakes', 'S12-025'], ['finite compute throughput', 'S12-026'],
  ['agent skill startup cost', 'S12-022'], ['reduce polling agent wakes', 'S12-025'],
  ['should we build a custom language', 'S12-021'], ['how much compute per accepted change', 'S12-026'],
  ['What do agents need on a brand new repo?', 'S12-019'], ['Should we share this UI across two products?', 'S12-020'],
  ['Should we write our own DSL?', 'S12-021'], ['Do these skills need to load every time?', 'S12-022'],
  ['Make failed checks visible in the report', 'S12-023'], ['Should we add a new automation platform?', 'S12-024'],
  ['This cron job keeps waking the agent for no reason', 'S12-025'], ['How can we stop wasting compute?', 'S12-026'],
] as const;

test('bundled decision briefs give agents the applicable check and a resolvable source in the first three results', () => {
  const registry = parseJson(readFileSync(join(corpusDir, 'SOURCES.json'), 'utf8'));
  assert.ok(isRecord(registry) && Array.isArray(registry['sources']));
  const ids = new Set(registry['sources'].filter(isRecord).filter(s => String(s['ref']).startsWith('https://')).map(s => s['id']));
  for (const [goal, id] of cases) {
    const brief = compileCorpusBrief(goal, { repoDir, corpusDir });
    const hit = brief.principles.slice(0, 3).find(item => item.id === id);
    assert.ok(hit, goal);
    assert.ok(hit.summary.length > 40 && !hit.summary.endsWith('…'), goal);
    const refs = hit.summary.match(/\bS\d{2,3}\b/g);
    assert.ok(refs && refs.every(ref => ids.has(ref)), goal);
    assert.ok(formatCorpusBrief(brief).includes(hit.summary), goal);
    assert.ok(buildCorpusSlices(brief).some(slice => slice.text.includes(hit.summary)), goal);
  }
});

test('each registered failed approach surfaces its own ID and lesson in the default brief and prompt', () => {
  const registry = parseJson(readFileSync(join(corpusDir, 'SOURCES.json'), 'utf8'));
  assert.ok(isRecord(registry) && Array.isArray(registry['failedExperiments']));
  assert.equal(registry['failedExperiments'].length, 23);
  for (const row of registry['failedExperiments']) {
    assert.ok(isRecord(row) && typeof row['title'] === 'string');
    const brief = compileCorpusBrief(row['title'], { corpusDir });
    const hit = brief.tombstones[0];
    assert.ok(hit, row['title']);
    assert.equal(hit.id, row['id']);
    assert.equal(hit.source, 'SOURCES.json');
    assert.equal(hit.summary, row['lesson']);
    assert.ok(formatCorpusBrief(brief).includes(`[${hit.id}] ${hit.title} — ${hit.summary}`));
    assert.ok(buildCorpusSlices(brief).some(s => s.text.includes(`DO NOT REBUILD [${hit.id}] ${hit.title}: ${hit.summary}`)));
  }
});

test('warnings recognize paraphrases without filling spare slots with incidental matches', () => {
  const warnings = (goal: string) => compileCorpusBrief(goal, { corpusDir }).tombstones.map(t => t.id);
  for (const [goal, id] of [
    ['Canceled trunk', 'F16'],
    ['Should we adopt a Rust TypeScript compiler?', 'F19'], ['Check all mandatory gates on the trunk after merge', 'F03'],
    ['Test wall clock elapsed time in CI', 'F11'], ['Run extra CI runners on this box', 'F04'],
    ['Maintain two separate forks of the same kit', 'F14'], ['A canceled build reports failure for main', 'F16'],
    ['Share a remote proof cache across builds', 'F05'], ['Gate main on required checks', 'F03'],
    ['Add wall-clock tests in CI', 'F11'], ['F19', 'F19'],
    ['Use one worktree per agent', 'DEAD-02'], ['Brand-prefixed CSS variables', 'T10-003'],
  ] as const) assert.deepEqual(warnings(goal), [id], goal);
  for (const goal of [
    'Improve the CSS of a dashboard', 'Run tests on main', 'Clean up TypeScript compiler output',
    'Two jobs on one machine', 'Add real-time charts', 'CI', 'zzyxqwplm',
  ]) assert.deepEqual(warnings(goal), [], goal);
});

const index = JSON.stringify({ entries: [{ path: 'seed.json' }] });
function seededCorpus(t: TestContext, seed: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'brief-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'corpus-index.json'), index);
  writeFileSync(join(dir, 'seed.json'), JSON.stringify(seed));
  return dir;
}

test('failed experiments are local to the selected corpus and contribute to its stable fingerprint', t => {
  const dir = seededCorpus(t, { tombstones: [{ id: 'old', title: 'Shared cache', reason: 'Indexed' }] });
  const goal = 'Shared cache for a Rust TypeScript compiler';
  const brief = () => compileCorpusBrief(goal, { corpusDir: dir });
  const base = brief();
  assert.deepEqual(base.tombstones.map(x => x.id), ['old']);
  assert.equal(base.corpusSha, sha256(index).slice(0, 12));
  const setLesson = (lesson: string) => writeFileSync(join(dir, 'SOURCES.json'), JSON.stringify({
    failedExperiments: [null, { title: 'Shared cache' }, { title: 'Shared cache', lesson }, { id: 'F99', title: 'Shared cache', lesson }],
  }));
  setLesson('First lesson');
  const first = brief();
  assert.deepEqual(first.tombstones.map(x => x.id).toSorted(), ['F99', 'old']);
  assert.notEqual(first.corpusSha, base.corpusSha);
  assert.equal(compileCorpusBrief('unrelated', { corpusDir: dir }).corpusSha, first.corpusSha);
  assert.deepEqual(buildCorpusSlices(brief()), buildCorpusSlices(first));
  assert.deepEqual(compileCorpusBrief(goal, { corpusDir: dir, maxTombstones: 0 }).tombstones, []);
  assert.equal(first.tombstones.find(x => x.id === 'F99')?.score, 6);
  assert.deepEqual(compileCorpusBrief('cache', { corpusDir: dir }).tombstones.map(x => x.id), ['old']);
  setLesson('Revised lesson');
  const revised = brief();
  assert.notEqual(revised.corpusSha, first.corpusSha);
  assert.equal(revised.tombstones.find(x => x.id === 'F99')?.summary, 'Revised lesson');
});

test('short terms match whole tokens, strong hits suppress weak filler and dead ends stay visible', (t) => {
  const dir = seededCorpus(t, {
    atoms: [
      { id: 'noise', title: 'Invoicing approvals', summary: 'Training and logging on an example' },
      { id: 'compound', claim: 'Cobalt recovery', evidenceRef: 'locator.fixture' },
      { id: 'prior', title: 'Legacy', bedrockMapping: 'established', evidenceRef: 'fallback' },
      { id: 'match', title: 'CI/CD', summary: 'AI review on a PR. Log changes.' },
      { id: 'boundary', title: 'On the threshold', summary: 'CI review' },
      { id: 'weak', title: 'Something else', summary: 'review' },
    ],
    builders: [{ id: 'owner', name: 'CI', doctrine: 'review' }, { id: 'other', name: 'Else', doctrine: 'review' }],
    verticals: [{ id: 'field', vertical: 'Field', summary: 'CI review' }],
    questions: [{ id: 'question', question: 'Review?' }],
    tombstones: [{ id: 'trap', title: 'Old approach', reason: 'review' }],
  });
  const brief = (goal: string) => compileCorpusBrief(goal, { corpusDir: dir });
  const promoted = brief('locator').principles[0];
  assert.deepEqual([promoted?.summary, promoted?.mapping], ['Cobalt recovery', 'locator.fixture']);
  assert.equal(brief('Legacy').principles[0]?.mapping, 'established');
  for (const q of ['PR', 'ai', 'log']) assert.deepEqual(brief(q).principles.map(x => x.id), ['match'], q);
  assert.deepEqual(brief('ci').principles.map(x => x.id), ['match', 'boundary']);
  const result = brief('CI review');
  assert.deepEqual(result.principles.map(x => x.id), ['match', 'boundary']);
  assert.deepEqual(result.pavement.map(x => x.id), ['owner', 'field']);
  assert.deepEqual(result.godQuestions.map(x => x.id), ['question']);
  assert.equal(result.principles[0]?.score, 4);
  assert.equal(brief('review').pavement.length, 3);
  assert.equal(brief('review').principles.length, 3);
  assert.deepEqual(result.tombstones.map(x => x.id), ['trap']);
  assert.deepEqual(brief('unrelated').principles, []);
  assert.deepEqual(brief('an as at by do in is of on to we').principles, []);
});

test('retain the existing retrieval controls and abstain for absent terms', () => {
  for (const [goal, expected] of [
    ['exact integer decimal money', 'S1-002'], ['bounded concurrency fan-out', 'S1-006'], ['finite state machines lifecycle', 'S1-005'],
  ] as const) {
    const brief = compileCorpusBrief(goal, { corpusDir, maxPrinciples: 3 });
    assert.ok(brief.principles.some(hit => hit.id === expected), goal);
    assert.ok(brief.principles.length <= 3);
  }
  for (const goal of ['zzyxqwplm', 'qqvxzjkk']) assert.deepEqual(compileCorpusBrief(goal, { corpusDir }).principles, []);
});

test('a paired topic needs both independent terms and never matches inside another word', (t) => {
  const dir = seededCorpus(t, { atoms: [
    { id: 'incidental', title: 'Timer' },
    { id: 'choice', title: 'Check for new work', topicPairs: [['nightly cron timer', 'idle unchanged']] },
    { id: 'broken', topicPairs: [null, 5, [], ['timer'], ['idle', 1], ['timer', 'timer'], ['idle', 'timer', 'missing']] },
  ] });
  const results = (goal: string) => compileCorpusBrief(goal, { corpusDir: dir }).principles.map(p => [p.id, p.score]);
  assert.deepEqual(results('TIMER, idle'), [['choice', 6], ['incidental', 3]]);
  assert.deepEqual(results('unchanged nightly'), [['choice', 6]]);
  assert.deepEqual(results('timer'), [['incidental', 3]]);
  assert.deepEqual(results('idle cronjob'), []);
  assert.deepEqual(results('idle'), []);
});

test('directory priority is explicit, configured, bundled, then sibling. An explicit miss never silently changes the source', t => {
  const dir = mkdtempSync(join(tmpdir(), 'topic-sources-'));
  const repo = join(dir, 'repo'), configured = join(dir, 'custom');
  const local = join(repo, 'corpus'), sibling = join(dir, 'siso-corpus');
  const old = process.env['SISO_CORPUS_DIR'];
  t.after(() => {
    if (old === undefined) delete process.env['SISO_CORPUS_DIR'];
    else process.env['SISO_CORPUS_DIR'] = old;
    rmSync(dir, { recursive: true, force: true });
  });
  delete process.env['SISO_CORPUS_DIR'];
  const add = (path: string) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'corpus-index.json'), '{}');
  };
  assert.equal(resolveCorpusDir(repo), null);
  add(sibling);
  assert.equal(resolveCorpusDir(repo), sibling);
  add(local);
  assert.equal(resolveCorpusDir(repo), local);
  process.env['SISO_CORPUS_DIR'] = configured;
  assert.equal(resolveCorpusDir(repo), local);
  add(configured);
  assert.equal(resolveCorpusDir(repo), configured);
  assert.equal(resolveCorpusDir(repo, sibling), sibling);
  assert.equal(resolveCorpusDir(repo, ''), null);
  assert.equal(resolveCorpusDir(repo, dir), null);
});

test('compileCorpusBrief indexes oss-physics-breakers candidates, landmines, and archivedDoNotBuildOn', (t) => {
  const dir = seededCorpus(t, {
    candidates: [
      { id: 'cand-floor', name: 'Isolate Runner', physicsFloor: '3 ms V8 boot', steal: 'local pure eval', repo: 'https://github.com/example/isolate', license: 'Apache-2.0', fence: 'DIRECT' },
      { id: 'cand-note', name: 'Note Runner', note: 'custom-note-token', falsifier48h: 'kill if slow' },
    ],
    landmines: [
      { id: 'license-billing-trap', rule: 'PROCESS-only for AGPL binaries', items: ['unique-landmine-token AGPL-3.0'] },
    ],
    archivedDoNotBuildOn: [
      'daytonaio/daytona (archived/closed-source 2026-06)',
      'other/unrelated (archived 2024-01)',
    ],
  });

  const candHit = compileCorpusBrief('Isolate Runner', { corpusDir: dir });
  assert.equal(candHit.principles[0]?.id, 'cand-floor');
  assert.equal(candHit.principles[0]?.summary, '3 ms V8 boot');
  assert.equal(candHit.principles[0]?.mapping, 'local pure eval');

  const noteHit = compileCorpusBrief('custom-note-token', { corpusDir: dir });
  assert.equal(noteHit.principles[0]?.id, 'cand-note');
  assert.equal(noteHit.principles[0]?.summary, 'custom-note-token');

  const landmineHit = compileCorpusBrief('unique-landmine-token', { corpusDir: dir });
  assert.equal(landmineHit.tombstones[0]?.id, 'license-billing-trap');
  assert.equal(landmineHit.tombstones[0]?.summary, 'PROCESS-only for AGPL binaries');

  const archivedHit = compileCorpusBrief('daytona', { corpusDir: dir });
  assert.deepEqual(archivedHit.tombstones.map((x) => x.id), ['daytonaio/daytona']);

  const liveCodemode = compileCorpusBrief('cloudflare agents codemode', { corpusDir });
  assert.ok(liveCodemode.principles.some((p) => p.id === 'cloudflare-agents-codemode'), 'live oss candidates indexed');
  const liveDaytona = compileCorpusBrief('daytona archived sandbox', { corpusDir });
  assert.ok(liveDaytona.tombstones.some((x) => x.id === 'daytonaio/daytona'), 'live archivedDoNotBuildOn indexed');
  const liveTrap = compileCorpusBrief('cloudflare dynamic workers billing trap', { corpusDir });
  assert.ok(liveTrap.tombstones.some((x) => x.id === 'agent-compute-license-and-billing-traps'), 'live landmines indexed');
  const liveS13 = compileCorpusBrief('tmcp gepa hegel cedar symcc', { corpusDir });
  assert.ok(liveS13.principles.some((p) => p.id === 'S13-014'), 'S13-014 provenance atom indexed');
});
