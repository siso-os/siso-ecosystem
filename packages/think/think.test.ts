// Planted-fault adversarial test suite for the Bedrock Problem Graph + Prompting/Thinking Infra + GQ-023 MVP.
// Zero skips, zero mocks — proves every single anti-theater law goes RED on planted defects and GREEN on clean inputs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJson } from '../contract/contract.api.ts';
import {
  evaluateGraph,
  extractTaskSlice,
  lintGraph,
  simulateWhatIf,
  topBottlenecks,
  type ProblemNode,
} from './problem-graph.core.ts';
import { compilePrompt, evaluateDispatchGuard, type GuardFacts, type PromptIR } from './prompt-infra.ts';
import {
  validateCompetingHypotheses,
  validateCrossProviderReview,
  validateMuskCut,
  validatePhysicalFloor,
  validateProblemDecomposition,
} from './reasoning.core.ts';
import { buildCorpusSlices, compileCorpusBrief } from './corpus-reasoner.ts';
import { timeBudget } from '../../test-support/time-budget.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SEED_PATH = resolve(HERE, 'fixtures/seed-problem-taxonomy.json');
const SEED_RAW = parseJson(readFileSync(SEED_PATH, 'utf8'));
const SEED = (typeof SEED_RAW === 'object' && SEED_RAW !== null && 'nodes' in SEED_RAW && Array.isArray(SEED_RAW.nodes)
  ? SEED_RAW.nodes : []) as ProblemNode[];

test('Problem Graph: 62-node seed passes strict anti-theater lint with 0 findings', () => {
  const findings = lintGraph(SEED, '2026-12-10');
  assert.equal(findings.length, 0, JSON.stringify(findings));
  assert.equal(SEED.length, 62);
});

test('Problem Graph L1 PLANTED FAULT: stored score/confidence/maturity goes RED', () => {
  const poisoned = SEED.map((n, i) => (i === 0 ? { ...n, score: 0.95, confidence: 0.9 } : n));
  const findings = lintGraph(poisoned, '2026-12-10');
  assert.ok(findings.some((f) => f.code === 'FORBIDDEN_STORED_STATE' && f.message.includes('score')));
  assert.ok(findings.some((f) => f.code === 'FORBIDDEN_STORED_STATE' && f.message.includes('confidence')));
});

test('Problem Graph L2 PLANTED FAULT: structural cycle in dependsOn goes RED', () => {
  const a: ProblemNode = {
    id: 'test.a', level: 'L2_PROBLEM', domain: 'truth', title: 'A', statement: 'A', whyItMatters: 'A',
    firstPrinciples: { physicalFloor: '1 ms', units: 'ms', governingLaws: ['L'], inversionFailures: ['F'] },
    criteria: [{ id: 'a.c1', predicate: 'p', kind: 'UNWIRED', wireBy: 'x' }],
    edges: { decomposesInto: [], dependsOn: [{ targetId: 'test.b', mechanism: 'm', threshold: 1 }], amplifies: [], conflictsWith: [] },
    dataBindings: [], falsifiers: [], gq: [], owner: 'bedrock', reviewBy: '2027-03-01',
  };
  const b: ProblemNode = {
    ...a, id: 'test.b',
    edges: { decomposesInto: [], dependsOn: [{ targetId: 'test.a', mechanism: 'm', threshold: 1 }], amplifies: [], conflictsWith: [] },
  };
  const findings = lintGraph([a, b], '2026-12-10');
  assert.ok(findings.some((f) => f.code === 'STRUCTURAL_CYCLE'));
});

test('Problem Graph: warm Katz ranking, what-if unlock, and <=2KB task slice', () => {
  // Warm both steps. A single scheduling pause on a busy mutation runner can exceed the whole budget.
  const states = evaluateGraph(SEED, {});
  const top = topBottlenecks(states, 5);
  assert.equal(top.length, 5);
  assert.equal(states.get('l0.cost-per-accepted-change')?.derivedScore, 0);

  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now();
    const ranked = topBottlenecks(evaluateGraph(SEED, {}), 5);
    const ms = performance.now() - start;
    assert.deepEqual(ranked, top);
    return ms;
  });
  const median = samples.toSorted((a, b) => a - b)[2] ?? Infinity;
  const budget = timeBudget(25);
  assert.ok(median < budget, `Expected median warm ranking <${budget}ms, got ${median.toFixed(3)}ms`);

  const wi = simulateWhatIf(SEED, {}, 'data.registry-merge-conflicts', 0.85);
  assert.ok(wi.improvedRealized.length > 0);

  const slice = extractTaskSlice(SEED, states, 'add retry with timeout to payment webhook fetch', ['packages/contract/retry-budget.ts'], 2048);
  assert.ok(slice.bytes <= 2048);
  assert.ok(slice.nodes.length >= 1);
});

const CLEAN_IR: PromptIR = {
  schema: 'siso.prompt-ir/1',
  archetype: 'builder',
  problemIds: ['data.registry-merge-conflicts'],
  goal: 'Shard feature-map registry into one file per feature id.',
  done: { cmd: 'node --test packages/fleet/fleet.test.ts', expectExit: 0 },
  walls: ['no secrets', 'no force push'],
  scope: { repo: 'siso-bedrock', host: 'laptop', sha: '48aaadd', ownedGlobs: ['packages/fleet/**'], maxFiles: 8 },
  requiredProtocols: ['musk-5-step-cut'],
  outputSchemaRef: 'siso.builder-report/1',
  model: { family: 'anthropic', id: 'claude-sonnet-5-5', effort: 'medium' },
  budget: { tokensIn: 10000, tokensOut: 4000, wallMs: 180000, usdMills: 120 },
  slices: [{ id: 'p-slice', stability: 'problem', text: 'criteria: sharded registry passes' }],
};

const CLEAN_FACTS: GuardFacts = {
  nowIso: '2026-12-10T04:15:00Z',
  manifest: {
    host: 'laptop',
    collectedAt: '2026-12-10T04:10:00Z',
    memAvailMiB: 8192,
    bins: ['node', 'git'],
    repos: { 'siso-bedrock': { headSha: '48aaadd' } },
  },
  tombstones: [{ key: 'reflink-5ms', approach: 'btrfs reflink clone pg16 cluster under 5ms', why: 'measured 211ms' }],
  activeScopeGlobs: ['packages/gates/**'],
  priorAcceptedHashes: new Set(),
  seatForbiddenPairs: [{ seat: 'seat-client', modelPattern: 'model-heavy' }],
  seat: 'seat-default',
  requiredBins: ['node', 'git'],
};

test('Prompt Compiler + Tier-0 Guard: clean builder IR compiles cleanly and passes GO', () => {
  const c = compilePrompt(CLEAN_IR);
  assert.equal(c.findings.length, 0, JSON.stringify(c.findings));
  const d = evaluateDispatchGuard(CLEAN_IR, c, CLEAN_FACTS);
  assert.equal(d.exit, 0);
  assert.equal(d.verdict, 'GO');
});

test('Prompt Compiler PLANTED FAULTS: cache-order break, stall phrase, hype, and multi-deliverable go RED', () => {
  const bad: PromptIR = {
    ...CLEAN_IR,
    goal: 'Build a 1000x revolutionary sharder and also check with me before touching tests.',
    slices: [{ id: 'bad-ts', stability: 'stable', text: 'generated at 2026-12-10T04:15:00Z' }],
  };
  const c = compilePrompt(bad);
  const codes = new Set(c.findings.map((f) => f.code));
  assert.ok(codes.has('CACHE_ORDER_VIOLATION'));
  assert.ok(codes.has('STALL_PHRASE'));
  assert.ok(codes.has('HYPE'));
  assert.ok(codes.has('MULTI_DELIVERABLE'));
});

test('Dispatch Guard PLANTED FAULTS: stale SHA, scratch double-work, tombstone collision, forbidden seat -> REFUSE', () => {
  const bad: PromptIR = {
    ...CLEAN_IR,
    goal: 'Use btrfs reflink clone pg16 cluster under 5ms for parallel tests',
    scope: { ...CLEAN_IR.scope, sha: 'deadbee', ownedGlobs: ['_data/scratch/foo.ts'] },
    model: { family: 'anthropic', id: 'model-heavy-opus', effort: 'high' },
  };
  const c = compilePrompt(bad);
  const d = evaluateDispatchGuard(bad, c, { ...CLEAN_FACTS, seat: 'seat-client' });
  assert.equal(d.exit, 1);
  const codes = new Set(d.codes.map((x) => x.code));
  assert.ok(codes.has('TARGET_SHA_MISMATCH'));
  assert.ok(codes.has('SCRATCH_DOUBLE_WORK'));
  assert.ok(codes.has('TOMBSTONED_APPROACH'));
  assert.ok(codes.has('SEAT_POLICY'));
  assert.ok(codes.has('BUDGET_INSANE'));
  assert.equal(d.tier1Required, true);
  assert.equal(d.tier1Ir?.archetype, 'sanity-gate');
});

test('Dispatch Guard: short retired handle in verbose goal triggers TOMBSTONED_APPROACH without partial-key false positives', () => {
  const facts: GuardFacts = {
    ...CLEAN_FACTS,
    tombstones: [
      { key: 'Stryker', approach: 'mutation runner', why: 'no node:test support' },
      { key: 'pglite-gate', approach: 'in-process wasm', why: 'cannot test pg16 roles' },
    ],
  };
  const verboseStryker: PromptIR = {
    ...CLEAN_IR,
    goal: 'Adopt Stryker as the primary mutation testing harness across every contract package in this repo',
  };
  const hit = evaluateDispatchGuard(verboseStryker, compilePrompt(verboseStryker), facts);
  assert.equal(hit.exit, 1);
  assert.equal(hit.verdict, 'REFUSE');
  assert.ok(hit.codes.some((x) => x.code === 'TOMBSTONED_APPROACH'));

  // reopenEvidence overrides tombstoned handle
  const reopened = evaluateDispatchGuard(verboseStryker, compilePrompt(verboseStryker), { ...facts, reopenEvidence: true });
  assert.equal(reopened.exit, 0);
  assert.equal(reopened.verdict, 'GO');

  // Partial key overlap ('gate' without 'pglite') and low Jaccard stay GO (kills cover=true and !== 1 mutants)
  const partial: PromptIR = {
    ...CLEAN_IR,
    goal: 'Verify gate timing across contract runner tests without changing wasm files',
  };
  const ok = evaluateDispatchGuard(partial, compilePrompt(partial), facts);
  assert.equal(ok.exit, 0);
  assert.equal(ok.verdict, 'GO');
  assert.equal(ok.codes.length, 0);
});

test('Reasoning Protocols PLANTED FAULTS: all 5 pure recomputation validators catch defects', () => {
  // 1. Physical floor wrong ratio & wrong dominant term
  const pf = validatePhysicalFloor({
    floor: { value: 10, unit: 'ms', grade: 'PRIMARY' },
    measured: { value: 50, unit: 'ms', grade: 'MEASURED' },
    ratio: 9.9,
    terms: [{ name: 'io', share: 0.8 }, { name: 'cpu', share: 0.2 }],
    dominantTerm: 'cpu',
    wastedLayer: '',
  });
  assert.ok(pf.some((f) => f.code === 'RATIO_MISMATCH'));
  assert.ok(pf.some((f) => f.code === 'WRONG_DOMINANT_TERM'));
  assert.ok(pf.some((f) => f.code === 'MISSING_WASTED_LAYER'));

  // 2. Musk cut with generic team owner + zero deletions on positive LOC
  const mc = validateMuskCut({
    parts: [{ id: 'p1', namedOwner: 'engineering team', breaksIfDeleted: 'nothing' }],
    deletions: [],
    deferredAutomation: [],
    netLocDelta: 500,
  });
  assert.ok(mc.some((f) => f.code === 'NO_NAMED_OWNER'));
  assert.ok(mc.some((f) => f.code === 'ZERO_DELETION_GROWTH'));

  // 3. Problem decomposition ME overlap + CE gap
  const pd = validateProblemDecomposition({
    root: { id: 'r', criteria: ['c1', 'c2', 'c3'] },
    children: [
      { id: 'ch1', covers: ['c1', 'c2'], doneCmd: 'true' },
      { id: 'ch2', covers: ['c2'], doneCmd: 'true' },
    ],
    edges: [],
  });
  assert.ok(pd.some((f) => f.code === 'ME_OVERLAP'));
  assert.ok(pd.some((f) => f.code === 'CE_GAP'));

  // 4. ACH wrong stated leader + missing null hypothesis
  const ach = validateCompetingHypotheses({
    hypotheses: [{ id: 'h1', statement: 'A' }, { id: 'h2', statement: 'B' }],
    evidence: [{ id: 'e1', statement: 'observed X' }],
    matrix: { e1: { h1: 'II', h2: 'C' } },
    statedLeader: 'h1',
    diagnosticFalsifier: { test: 't', predicted: { h1: 'same', h2: 'same' } },
  });
  assert.ok(ach.some((f) => f.code === 'NO_NULL_HYPOTHESIS'));
  assert.ok(ach.some((f) => f.code === 'WRONG_ACH_LEADER'));
  assert.ok(ach.some((f) => f.code === 'NON_SEPARATING_FALSIFIER'));

  // 5. Cross-provider review with same family
  const cpr = validateCrossProviderReview({
    subjectArtifactId: 'x',
    authorFamily: 'anthropic',
    criticFamily: 'anthropic',
    blindInputHash: 'not-a-hash',
    findings: [{ sev: 'high', claim: 'bug' }],
    responses: [{ findingIdx: 0, accepted: false }],
  });
  assert.ok(cpr.some((f) => f.code === 'SAME_PROVIDER_REVIEW'));
  assert.ok(cpr.some((f) => f.code === 'INVALID_BLIND_HASH'));
  assert.ok(cpr.some((f) => f.code === 'UNGROUNDED_REJECTION'));
});

test('Corpus Reasoner: compiles strata, tombstones, God Questions, and Lauren layers into PromptIR slices', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-corpus-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'strata'), { recursive: true });
  mkdirSync(join(dir, 'pavement'), { recursive: true });
  writeFileSync(join(dir, 'strata', '08-test.json'), JSON.stringify({
    atoms: [{ id: 'S8-002', title: 'Amdahl Agency Leverage', summary: 'Cut uncovered residual below 1.5%', bedrockMapping: 'ui-bank' }],
  }));
  writeFileSync(join(dir, 'strata', '06-test.json'), JSON.stringify({
    tombstones: [{ id: 'DEAD-01', title: 'Worktree per agent default', reason: '24 lanes burned 16.7 GB RAM' }],
    questions: [{ id: 'GQ-023', question: 'What is cost per accepted change in tokens?', state: 'OPEN' }],
  }));
  writeFileSync(join(dir, 'pavement', 'builders.json'), JSON.stringify({
    builders: [{ id: 'B-01', name: 'Lauren Tan', doctrine: 'Push corrections down the inverse pyramid into compiler and lint.' }],
  }));
  writeFileSync(join(dir, 'corpus-index.json'), JSON.stringify({
    fileCount: 3,
    totalItems: 4,
    entries: [{ path: 'strata/08-test.json' }, { path: 'strata/06-test.json' }, { path: 'pavement/builders.json' }],
  }));

  const brief = compileCorpusBrief('Optimize Amdahl UI bank cost per accepted change and avoid worktree per agent', { corpusDir: dir });
  assert.equal(brief.schema, 'siso.corpus-brief/1');
  assert.ok(brief.principles.some((p) => p.id === 'S8-002'));
  assert.ok(brief.tombstones.some((x) => x.id === 'DEAD-01'));
  assert.ok(brief.godQuestions.some((q) => q.id === 'GQ-023'));
  assert.ok(brief.recommendedProtocols.includes('physical-floor'));
  const slices = buildCorpusSlices(brief);
  assert.ok(slices.length >= 2);
  // KV prompt cache: the stable slices may not carry wall-clock time, so a slower run renders byte-identical text.
  const slower = buildCorpusSlices({ ...brief, elapsedMs: brief.elapsedMs + 1234.5 });
  assert.deepEqual(slower, slices, 'corpus slices are byte-identical across runs with different elapsedMs');
  assert.ok(slices.every((s) => !/\d+(?:\.\d+)?ms\b/.test(s.text)), 'no millisecond timing in stable prompt text');

  const compiled = compilePrompt({
    schema: 'siso.prompt-ir/1',
    archetype: 'architect',
    problemIds: ['P1'],
    goal: brief.goal,
    done: { cmd: 'npm test', expectExit: 0 },
    walls: ['zero-secrets'],
    scope: { repo: 'siso-bedrock', host: 'mini', sha: 'abc', ownedGlobs: ['packages/**'], maxFiles: 0 },
    requiredProtocols: brief.recommendedProtocols,
    outputSchemaRef: 'siso.corpus-brief/1',
    model: { family: 'anthropic', id: 'claude-opus-5-5', effort: 'high' },
    budget: { tokensIn: 1000, tokensOut: 500, wallMs: 60000, usdMills: null },
    slices,
  });
  assert.equal(compiled.findings.length, 0);
  assert.throws(() => compileCorpusBrief('anything', { corpusDir: join(dir, 'nonexistent') }), /siso-corpus not found/);
});
