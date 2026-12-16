import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { field, isRecord, parseJson, sha256 } from '../contract/contract.api.ts';
import { estimateTokens } from '../think/index.ts';
import { validateSpell } from './schema.ts';
import { compileSpells, scanSpells } from './compiler.ts';
import { emitEcho, evaluateSteward, tombstone } from './steward.ts';
import { CLOSING, KERNEL, LEGACY, REALMS, WORLD_GRAPH_SHARDS, composeRealm, isLegacy, isRealm, pickAlienCollision, validOutput } from './superintelligence.ts';

const repo = resolve(import.meta.dirname, '../..');
const read = (path: string) => readFileSync(path, 'utf8');
const raw = parseJson(read(join(repo, 'spells/spell-evolve/spell.json')));
assert.ok(isRecord(raw));
const body = read(join(repo, 'spells/spell-evolve/SPELL.md'));
const manifest = { ...raw };
const spell = validateSpell(manifest, body);

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'spells-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function patched(section: string, changes: Record<string, unknown>) {
  const original = manifest[section];
  assert.ok(isRecord(original));
  return { ...manifest, [section]: { ...original, ...changes } };
}

test('sealed manifests accept exactly seven schools and four tiers', () => {
  for (const school of ['cantrip', 'divination', 'evocation', 'abjuration', 'transmutation', 'conjuration', 'meta-magic']) {
    assert.equal(validateSpell({ ...manifest, school }, body).school, school);
  }
  for (const tier of ['T0-cantrip', 'T1-incantation', 'T2-runic', 'T3-mythic']) {
    assert.equal(validateSpell({ ...manifest, tier }, body).tier, tier);
  }
  assert.throws(() => validateSpell(manifest, body + ' '), /seal/);
  assert.throws(() => validateSpell(patched('mana', { typo: 1 }), body), /mana\.typo/);
  for (const change of [{ schema: 'other' }, { id: '../bad' }, { school: 'other' }, { tier: 'T1-ritual' },
    { title: 'x' }, { reviewBy: '2026-02-29' }, { version: '1.0' }, { bogus: true }, { godQuestionIds: ['wrong'] },
    { compilesToCantrip: 1 }, { evolution: null }, { spellSha256: '0'.repeat(64) }]) {
    assert.throws(() => validateSpell({ ...manifest, ...change }, body));
  }
  for (const [section, fields] of Object.entries({
    invocation: { auto: 0, disableModelInvocation: 'yes', triggers: [], maxActivePeers: 8 },
    mana: { maxTokens: 451, targetCastMs: 0, preferredModelClass: 'unknown' },
    reagents: { binaries: [1], paths: null, schemas: true, forbids: 'bad' },
    counterspell: { machineGate: '', falsifierCmd: '', exitContract: '0=pass', realArtifactTier: 'mock' },
    ablation: { status: 'claimed', receiptPath: 1, deltaPassRatePp: '2', deltaCostPct: false },
    lineage: { peopleGraphIds: [1], upstreamRepo: 2, upstreamCommit: true, license: '' },
    evolution: { recursionDepthLimit: 1, autoEvolve: true, aftercastSubSpell: 'spell-evolve', maxLinesHardCap: 121, promotionPolicy: 'free' },
  })) {
    for (const [key, value] of Object.entries(fields)) {
      assert.throws(() => validateSpell(patched(section, { [key]: value }), body), section + '.' + key);
    }
  }
});

test('exact line and estimated token ceilings, with or without optional hooks', () => {
  const bare = { ...manifest };
  delete bare['evolution'];
  const check = (text: string) => validateSpell({ ...bare, spellSha256: sha256(text) }, text);
  assert.throws(() => check(''), /Empty/);
  assert.equal(check('x\n'.repeat(120)).maxTokens, 450);
  assert.throws(() => check('x\n'.repeat(121)), /line/);
  assert.equal(estimateTokens(check('x'.repeat(1384)).body), 450);
  assert.throws(() => check('x'.repeat(1385)), /token/);
  const high = { ...patched('mana', { maxTokens: 650 }), id: 'superintelligence', tier: 'T2-runic' };
  assert.equal(validateSpell(high, body).maxTokens, 650);
  assert.throws(() => validateSpell({ ...high, ...patched('mana', { maxTokens: 651 }), id: high.id, tier: high.tier }, body), /maxTokens/);
  for (const s of scanSpells(repo)) {
    assert.ok(s.body.trimEnd().split('\n').length <= (s.id === 'god-questions' ? 45 : 65));
    assert.ok(estimateTokens(s.body) <= (s.id === 'god-questions' ? 160 : s.maxTokens));
  }
});

test('compile twice, verify native symlinks and independently check both digests and drift', t => {
  const dir = sandbox(t);
  assert.throws(() => compileSpells(repo, dir, true), /lock drift/);
  assert.deepEqual(readdirSync(dir), []);
  const entries = compileSpells(repo, dir);
  assert.deepEqual(entries.map(x => x.id), ['god-questions', 'rls-breach-hunter', 'spell-evolve', 'superintelligence']);
  const lock = join(dir, 'siso-kit.lock.json');
  assert.deepEqual(parseJson(read(lock)), { schema: 'siso.spell-lock/1', spells: entries });
  for (const item of entries) {
    const src = join(repo, 'spells', item.id);
    assert.equal(sha256(read(join(src, 'spell.json'))), item.manifestSha256);
    assert.equal(sha256(read(join(src, 'SPELL.md'))), item.spellSha256);
    for (const harness of ['.agents', '.claude']) {
      const path = join(dir, harness, 'skills', item.id, 'SKILL.md');
      assert.ok(lstatSync(path).isSymbolicLink());
      assert.equal(realpathSync(path), realpathSync(join(src, 'SPELL.md')));
    }
  }
  assert.deepEqual(compileSpells(repo, dir), entries);
  assert.deepEqual(compileSpells(repo, dir, true), entries);
  const link = join(dir, '.agents/skills/spell-evolve/SKILL.md');
  rmSync(link);
  assert.throws(() => compileSpells(repo, dir, true), /Missing projection/);
  assert.ok(!existsSync(link));
  symlinkSync('elsewhere', link);
  assert.throws(() => compileSpells(repo, dir), /collision/);
  rmSync(link);
  writeFileSync(link, 'local');
  assert.throws(() => compileSpells(repo, dir), /collision/);
  assert.equal(read(link), 'local');
  writeFileSync(lock, '{}');
  assert.throws(() => compileSpells(repo, dir, true), /drift/);
  assert.throws(() => compileSpells(repo, dir), /Unmanaged/);
});

test('native peers count before either projection, including the exact seven-peer boundary', t => {
  const dir = sandbox(t);
  for (const name of ['a', 'b', 'c', 'd']) {
    const local = join(dir, '.agents/skills', name);
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, 'SKILL.md'), 'existing');
  }
  assert.throws(() => compileSpells(repo, dir), /peer cap/);
  assert.ok(!existsSync(join(dir, '.claude')));
  rmSync(join(dir, '.agents/skills/a/SKILL.md'));
  assert.equal(compileSpells(repo, dir).length, 4);
});

test('reject empty, misnamed, redirected and tampered sources without changing native files', t => {
  const dir = sandbox(t), root = join(dir, 'spells');
  mkdirSync(root);
  assert.throws(() => scanSpells(dir), /Empty/);
  const src = join(root, 'sample');
  cpSync(join(repo, 'spells/spell-evolve'), src, { recursive: true });
  assert.throws(() => compileSpells(dir), /directory mismatch/);
  writeFileSync(join(src, 'spell.json'), JSON.stringify({ ...manifest, id: 'sample' }));
  assert.equal(compileSpells(dir).length, 1);
  writeFileSync(join(src, 'SPELL.md'), 'tampered');
  assert.throws(() => compileSpells(dir), /seal mismatch/);
  rmSync(join(src, 'SPELL.md'));
  symlinkSync(join(repo, 'spells/spell-evolve/SPELL.md'), join(src, 'SPELL.md'));
  assert.throws(() => scanSpells(dir), /regular file/);
  const target = sandbox(t);
  symlinkSync(dir, join(target, '.agents'));
  assert.throws(() => compileSpells(repo, target), /plain directory/);
});

test('source roots, spell folders, targets and native peer paths must be real directories', t => {
  const root = sandbox(t), target = sandbox(t);
  symlinkSync(join(repo, 'spells'), join(root, 'spells'));
  assert.throws(() => scanSpells(root), /plain directory/);
  rmSync(join(root, 'spells'));
  mkdirSync(join(root, 'spells'));
  symlinkSync(join(repo, 'spells/spell-evolve'), join(root, 'spells/spell-evolve'));
  assert.throws(() => scanSpells(root), /plain directory/);
  symlinkSync(target, join(root, 'target'));
  assert.throws(() => compileSpells(repo, join(root, 'target')), /plain directory/);
  mkdirSync(join(target, '.agents/skills'), { recursive: true });
  symlinkSync(root, join(target, '.agents/skills/god-questions'));
  assert.throws(() => compileSpells(repo, target), /plain directory/);
  assert.ok(!existsSync(join(root, 'SKILL.md')));
});

test('echoes whitelist evidence, drop opinions and protect separate append-only ledgers', t => {
  const root = sandbox(t), id = spell.id, digest = sha256('receipt');
  for (const bad of [null, [], 'opinion', { severity: 'scar' }, { trace_sha: 'short' }, { exitCode: 0 },
    { exitCode: 256 }, { exitCode: 0.5 }, { metricDelta: 0 }, { metricDelta: Infinity }, { correctionSha256: 'bad' }]) {
    assert.equal(emitEcho(root, 'spell', id, bad), false);
  }
  assert.equal(emitEcho(root, 'spell', '../bad', { exitCode: 1 }), false);
  assert.equal(emitEcho(root, 'gq', id, { exitCode: 1 }), false);
  assert.ok(!existsSync(join(root, '.siso')));
  const proofs = [{ trace_sha: digest }, { exitCode: 255 }, { correctionSha256: digest }, { metricDelta: -1 }];
  for (const proof of proofs) assert.ok(emitEcho(root, 'spell', id, { ...proof, text: 'discard' }));
  assert.ok(emitEcho(root, 'gq', 'MGQ-001', { severity: 'scar', exitCode: 1 }));
  const lines = (file: string) => read(join(root, '.siso', file)).trim().split('\n').map(parseJson);
  assert.equal(lstatSync(join(root, '.siso/spell-observations.jsonl')).mode & 0o777, 0o600);
  assert.deepEqual(lines('spell-observations.jsonl'), proofs.map(p => Object.assign({ id, severity: 'normal' }, p)));
  assert.deepEqual(lines('gq-echoes.jsonl'), [{ id: 'MGQ-001', severity: 'scar', exitCode: 1 }]);
  tombstone(root, id, 'candidate', 'ablation');
  tombstone(root, id, 'other', 'budget');
  assert.deepEqual(lines('spell-tombstones.jsonl'), [
    { id, candidateSha256: sha256('candidate'), reason: 'ablation' }, { id, candidateSha256: sha256('other'), reason: 'budget' },
  ]);
  symlinkSync(root, join(root, '.siso/steward-wakes.jsonl'));
  assert.throws(() => evaluateSteward(root, spell, 0, 1, 1), /Invalid ledger/);
  const other = sandbox(t);
  symlinkSync(root, join(other, '.siso'));
  assert.throws(() => emitEcho(other, 'spell', id, { exitCode: 1 }), /directory/);
});

test('wakes are per subject, debounced for a day and consumed only on explicit recording', t => {
  const dir = sandbox(t), day = 86_400_000, id = 'sample';
  const safe = { ...spell, id, policy: 'direct-on-green', body: 'text', title: 'Sample', triggers: ['example'] };
  const check = (now: number, record = false) => evaluateSteward(dir, safe, now, 20, 20, 0, record);
  const send = (code: number) => emitEcho(dir, 'spell', id, { exitCode: code });
  assert.deepEqual(check(0), { id, echoes: 0, wake: false, conserved: true, tierC: false, autoMerge: false });
  emitEcho(dir, 'spell', 'another', { severity: 'scar', exitCode: 1 });
  send(1);
  send(2);
  assert.equal(check(0).wake, false);
  send(3);
  assert.deepEqual(check(0), { id, echoes: 3, wake: true, conserved: true, tierC: false, autoMerge: true });
  for (const [before, after] of [[20, 21], [500, 451], [20, -1], [20, 1.5]] as const) {
    const decision = evaluateSteward(dir, safe, 0, before, after);
    assert.equal(decision.conserved, false);
    assert.equal(decision.autoMerge, false);
  }
  assert.equal(evaluateSteward(dir, safe, 0, 12, 0).conserved, true);
  assert.equal(evaluateSteward(dir, safe, 0, 20, 15, 1).wake, false);
  for (const patch of [{ school: 'abjuration' }, { title: 'credential rotation' }, { triggers: ['deploy-prod'] }, { body: 'production' }]) {
    const result = evaluateSteward(dir, { ...safe, ...patch }, 0, 10, 9);
    assert.ok(result.wake && result.tierC && !result.autoMerge);
  }
  assert.equal(evaluateSteward(dir, { ...safe, policy: 'ablation-gated' }, 0, 20, 15).autoMerge, false);
  assert.ok(check(0, true).wake);
  assert.equal(check(day).echoes, 0);
  send(4);
  send(5);
  send(6);
  assert.equal(check(day - 1).wake, false);
  assert.equal(check(day, true).wake, true);
  emitEcho(dir, 'spell', id, { severity: 'scar', exitCode: 7 });
  assert.ok(check(day, true).wake);
  assert.equal(check(day).wake, false);
  emitEcho(dir, 'gq', 'GQ-023', { severity: 'scar', exitCode: 1 });
  const gq = evaluateSteward(dir, { question: 'GQ-023' }, 0, 0, 0);
  assert.ok(gq.wake && gq.tierC && !gq.autoMerge);
});

const PARTS = ['Musashi Master Loop: Generate uncorrelated -> Crush on uncheatable physics oracle -> Distill to $0 deterministic Cantrip'
  + ' -> Continuously re-ablate.\n', 'Musk 5-Step', 'Idiot Index', 'Hamming-Lakatos', 'Platt-Pearl Rung-2', 'Deutsch Hard-to-Vary',
  'Munger Inversion', 'Russell-Wefald EVC', '\nC / ', '\nAlien collision ', '\nUNVERIFIED_SURFACE (Kahneman WYSIATI): list each claim',
  '\nReturn DELETED, PHYSICS_FLOOR, KILLS_IT, DECISIVE_PROBE, UNVERIFIED_SURFACE. Give'];
const rated = (r: { tier: string; rating10: number }) => `${r.tier} ${(r.rating10 / 10).toFixed(1)}`;

function withinBudget(realm: string) {
  const text = composeRealm(realm);
  const tokens = estimateTokens(text);
  assert.ok(tokens <= 650);
  assert.equal(composeRealm(realm, tokens), text);
  assert.throws(() => composeRealm(realm, tokens - 1), /token budget/);
  for (const part of PARTS) assert.ok(text.includes(part), part);
  assert.ok(text.startsWith(PARTS[0] ?? 'x'));
  assert.equal(text.split('\n').length, 12);
  assert.ok(!text.includes('undefined'));
  return text;
}

test('each v1 realm keeps its checklist and independent lens and now taps a rated realm', () => {
  const taps = { architecture: 'R04', ui: 'R08', security: 'R07', database: 'R04', strategy: 'R06', debugging: 'R01', performance: 'R14', general: 'R01' };
  assert.deepEqual(LEGACY.map(l => [l.name, l.realm]), Object.entries(taps));
  const lenses = new Set<string>();
  for (const [realm, id] of Object.entries(taps)) {
    const text = withinBudget(realm);
    assert.ok(text.includes('\nB / ' + realm + ': '), realm);
    const { realm: home, alien } = pickAlienCollision(id);
    assert.ok(text.includes(`\n${id} ${home.name} (${rated(home)}). Legends: `), realm);
    assert.ok(text.includes(`\nAlien collision ${id} x ${alien.id} ${alien.name}: `), realm);
    assert.ok(!text.includes(home.operators), realm);
    lenses.add(text.split('C / ')[1]?.split(':')[0] ?? '');
  }
  assert.equal(lenses.size, 8);
  assert.match(composeRealm('database'), /serial execution/);
  for (const bad of ['constructor', 'toString', 'R00', 'R17', 'r01', '']) assert.throws(() => composeRealm(bad), /Unknown realm/);
  assert.throws(() => pickAlienCollision('__proto__'), /Unknown realm/);
});

test('all 16 rated realms carry tier, rating, legends, operators, world-graph shards and an orthogonal alien', () => {
  assert.deepEqual(REALMS.map(r => r.id + ' ' + rated(r)), ['R01 S+ 10.0', 'R02 S+ 10.0', 'R03 S+ 9.9', 'R04 S+ 9.8', 'R05 S+ 9.7',
    'R06 S 9.5', 'R07 S 9.4', 'R08 S 9.3', 'R09 S 9.2', 'R10 S 9.1', 'R11 A+ 8.9', 'R12 A+ 8.8', 'R13 A+ 8.7', 'R14 A 8.5', 'R15 A 8.4', 'R16 A 8.3']);
  assert.deepEqual(WORLD_GRAPH_SHARDS, ['ai-code', 'bio-ecology', 'books-media', 'companies', 'declassified-gov', 'earth-physics',
    'geospatial', 'legal', 'papers-specs', 'people', 'security', 'web-culture']);
  assert.equal(KERNEL.length, 6);
  assert.equal(CLOSING.length, 2);
  assert.deepEqual(REALMS.map(r => r.slug), ['epistemology', 'math', 'ai', 'systems', 'business', 'game-theory', 'crypto', 'design',
    'cognition', 'organizations', 'biology', 'law', 'distribution', 'energy', 'negotiation', 'mastery']);
  const covered = new Set<string>();
  for (const r of REALMS) {
    assert.ok(r.legends.length >= 4 && r.legends.every(l => l.trim() === l && l !== ''), r.id);
    assert.ok(r.shards.length >= 2 && r.shards.every(s => WORLD_GRAPH_SHARDS.includes(s)), r.id);
    for (const s of r.shards) covered.add(s);
    const { realm, alien, lens } = pickAlienCollision(r.id);
    assert.equal(realm, r);
    assert.notEqual(alien.id, r.id);
    assert.equal(lens, `${alien.name} (${alien.legends.join(', ')}): ${alien.operators}`);
    const text = withinBudget(r.id);
    assert.equal(composeRealm(r.slug), text);
    assert.ok(text.includes(`\nB / ${r.id}: ${r.operators}\n`), r.id);
    assert.ok(text.includes(`\n${r.id} ${r.name} (${rated(r)}). Legends: ${r.legends.join(', ')}. Shards: ${r.shards.join(', ')}.\n`), r.id);
    assert.ok(text.includes(`\nC / ${lens} Test the analogy against one local failure.\n`), r.id);
    assert.ok(text.includes(`\nAlien collision ${r.id} x ${alien.id} ${alien.name}: argue the alien side first to break the hivemind.\n`), r.id);
  }
  assert.equal(covered.size, 12);
  const pairs = ['R07', 'R02', 'R14', 'R11', 'R12', 'R06'].map(id => pickAlienCollision(id).alien.id);
  assert.deepEqual(pairs, ['R11', 'R08', 'R04', 'R10', 'R03', 'R05']);
});

test('realm records are typed before use: every text field, list and integer rating is checked', () => {
  const [good] = REALMS;
  assert.ok(good && isRealm(good));
  for (const key of ['id', 'slug', 'name', 'tier', 'operators', 'alien', 'rating10', 'legends', 'shards']) {
    const without: Record<string, unknown> = { ...good };
    delete without[key];
    assert.equal(isRealm(without), false, key);
  }
  for (const bad of [{ rating10: 9.5 }, { rating10: '95' }, { legends: 'Hamming' }, { shards: [1] }, { legends: [null] }, { id: 1 }]) {
    assert.equal(isRealm({ ...good, ...bad }), false, JSON.stringify(bad));
  }
  assert.equal(isRealm(null), false);
  const [legacy] = LEGACY;
  assert.ok(legacy && isLegacy(legacy));
  for (const key of ['name', 'realm', 'operators', 'lens']) assert.equal(isLegacy({ ...legacy, [key]: 1 }), false, key);
  assert.equal(isLegacy('general'), false);
});

test('the decision contract requires four filled fields and a non-blank disclosure when given', () => {
  const answer = { DELETED: 'polling', PHYSICS_FLOOR: '1 RTT', KILLS_IT: 'lost event', DECISIVE_PROBE: 'node --test' };
  assert.ok(validOutput(answer));
  assert.ok(validOutput({ ...answer, UNVERIFIED_SURFACE: 'none' }));
  for (const bad of ['', '  ', 0, null]) assert.equal(validOutput({ ...answer, UNVERIFIED_SURFACE: bad }), false);
  for (const key of Object.keys(answer)) {
    for (const bad of [undefined, '', '  ', 'TBD', ' n/a ', 'None', 'todo', 1]) assert.equal(validOutput({ ...answer, [key]: bad }), false);
    assert.ok(validOutput({ ...answer, [key]: 'none yet' }));
  }
  assert.equal(validOutput(null), false);
  assert.equal(validOutput([]), false);
});

test('Pack 13 canary has 12 ordered, unique, actionable records with distinct exit contracts, under the byte cap', () => {
  const bank = read(join(repo, 'GOD-QUESTIONS/moonshot-pack/moonshot-questions.jsonl'));
  const ctx = read(join(repo, 'GOD-QUESTIONS/moonshot-pack/context.json'));
  const rows = bank.trim().split('\n').map(parseJson), context = parseJson(ctx);
  assert.equal(rows.length, 12);
  assert.ok(Buffer.byteLength(bank) + Buffer.byteLength(ctx) <= 20_480);
  const ids = rows.map(row => String(field(row, 'id')));
  assert.equal(ids[0], 'MGQ-001');
  assert.equal(ids.at(-1), 'MGQ-260');
  assert.deepEqual(ids, [...new Set(ids)].toSorted());
  assert.deepEqual(Object.keys(isRecord(context) ? context : {}), ids);
  assert.equal(new Set(rows.map(row => field(row, 'frontier'))).size >= 8, true);
  for (const row of rows) {
    const extra = field(context, String(field(row, 'id')));
    for (const key of ['cheat_code', 'cliff']) {
      const value = field(extra, key);
      assert.ok(typeof value === 'string' && value.trim(), key);
    }
    for (const key of ['frontier', 'question', 'lever', 'metric', 'decision_gate', 'falsifier']) {
      const value = field(row, key);
      assert.ok(typeof value === 'string' && value.trim(), key);
    }
    const contract = String(field(row, 'falsifier'));
    for (const code of [0, 1, 2]) assert.match(contract, new RegExp('exit ' + code + '\\b', 'i'));
  }
  assert.match(read(join(repo, 'GOD-QUESTIONS/moonshot-pack/README.md')), /sisodias\/siso[\s\S]*docs\/spells-and-god-questions-2026-12-14\/moonshot-1000x\//);
});
