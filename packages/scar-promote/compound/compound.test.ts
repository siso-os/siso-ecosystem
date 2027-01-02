// Planted-fault suite for @siso/compound. Every fixture is built in a fresh temp dir; leak samples are assembled at
// runtime so this file itself never contains a personal path, email or secret-shaped literal.
import { parseJson } from '../../contract/contract.api.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { query } from '../../knowledge/kb/index.ts';
import { compileCorpusBrief } from '../../think/index.ts';
import {
  type CompoundPacket, LEDGER_FILE, distill, extractPackets, lastAssistantText, parsePacket, runCli, scanIntake, stopCheck, validatePacket,
} from './index.ts';
import { BEADS_REL, BENCH_REL, DISCOVERIES_REL, IMPROVEMENT_REL, promote } from './promote.ts';
import { sha256 } from './util.ts';

const NOW = '2026-12-10T12:00:00Z';
const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'siso-compound-'));
  roots.push(dir);
  return dir;
}

function put(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
  return full;
}

const io = { readStdin: (): string => '', nowUtc: (): string => NOW };

function packet(overrides: Partial<Record<keyof CompoundPacket, unknown>> = {}): Record<string, unknown> {
  return {
    schema: 'siso.compound-packet/1',
    producedAtUtc: '2026-12-10T11:00:00Z',
    agentRole: 'lab-distiller',
    taskId: 'task-refinery-001',
    sourceSha256: sha256('raw dossier bytes'),
    ideas: [
      {
        id: 'CD-001', title: 'Inner loop verify must stay under two seconds', importance: 'T0_LAW', target: 'bench',
        summary: 'Incremental typecheck plus changed-file lint keeps the edit-verify loop under two seconds on a laptop.',
        proofCmd: 'node bin/siso-bench.ts --check', sourceRef: 'lab/bottlenecks/02.md#L10',
      },
      {
        id: 'bd-refinery-gate', title: 'Wire the compound stop gate into every lab lane', importance: 'T1_BEAD', target: 'agent-kit',
        summary: 'Lab lanes return prose with no packet; the stop gate must refuse that return until a packet is attached.',
        proofCmd: 'siso-compound stop-check -', sourceRef: 'lab/bottlenecks/03.md#L4',
      },
      {
        id: 'TS-old-tracker', title: 'Retire the hand-rolled obligation tracker', importance: 'T3_TOMBSTONE', target: 'packages/old-tracker',
        summary: 'Superseded by the adopted beads ledger; keeping both splits the obligations across two homes.',
        sourceRef: 'lab/inbox/x.json',
      },
    ],
    corpusAtoms: [
      { id: 'CD-002', domain: 'pipeline', claim: 'Stranded prose ratio above fifty percent means the lab is producing faster than it distils.',
        evidenceRef: 'siso-compound scan lab/ — verified' },
    ],
    beads: [
      { id: 'bd-refinery-ledger', priority: 'P0', title: 'Stamp every raw dossier into the distill ledger', reproCmd: 'siso-compound scan lab/',
        sourceRef: 'lab/x.md' },
    ],
    benchSamples: [{ category: 'refinery', metric: 'stranded_prose_ratio', value: 1, unit: 'ratio' }],
    selfIterations: [
      {
        tsUtc: '2026-12-10T11:30:00Z', friction: 'Dossiers written but never cross-mapped against the corpus',
          fixPath: 'packages/scar-promote/compound/distill.ts',
        verifyCmd: 'node --test packages/scar-promote/compound/compound.test.ts', expectedGain: 'redundant claims merged instead of re-written',
      },
    ],
    ...overrides,
  };
}

const INDEX_FIXTURE = {
  schema: 'siso.corpus-index/1', fileCount: 1, totalItems: 2, totalBytes: 10, entries: [{ id: 'strata/01-physics', bytes: 10, itemCount: 2 }],
};

function repoFixture(): string {
  const repo = tmp();
  put(repo, 'corpus/strata/01-physics.json', JSON.stringify({
    schema: 'siso.corpus-stratum/1', stratum: '01-physics', atoms: [
      { id: 'S1-001', status: 'PROVEN', title: 'Observed inputs beat declared inputs',
        summary: 'Record the files a check actually reads and key its cache on exactly that read set.' },
      { id: 'S1-002', status: 'PROVEN', title: 'Warm template pools cut database suite time',
        summary: 'A warm pool of template databases cut the full suite from minutes to under one minute.' },
    ],
  }));
  put(repo, 'corpus/RETIRED-CLAIMS.json', JSON.stringify({ claims: [{ id: 'R-001', title: 'Hand roll a custom obligation tracker per repo',
    claim: 'Each repo writes its own tracker for deferred work and caveats.' }] }));
  put(repo, 'corpus/corpus-index.json',
    `${JSON.stringify(INDEX_FIXTURE, null, 1)}\n`);
  put(repo, BEADS_REL, [
    JSON.stringify({ id: 'bd-existing', status: 'open', priority: 'P1', title: 'Ship the sub-second inner verify loop with incremental typecheck' }),
    JSON.stringify({ id: 'bd-closed', status: 'closed', priority: 'P2', title: 'Harden the agent kit against hostile red-team reviews' }),
    '',
  ].join('\n'));
  put(repo, 'docs/adr/ADR-001-ladder.md',
    '# ADR-001: Ladder\n\n## Decision\n- Every bug class has exactly one home: the lowest rung of the ladder that can stop it.\n');
  put(repo, 'INVARIANTS.json', JSON.stringify({ invariants: [{ id: 'contract.integer-cents',
    statement: 'Money enters and stays as integer minor units and splits sum back exactly' }] }));
  return repo;
}

function intakeFixture(): string {
  const intake = tmp();
  put(intake, 'lab/a/01-DOSSIER.md', [
    '# Dossier A',
    '## Observed inputs beat declared inputs',
    '- Record the files a check actually reads and key its cache on exactly that read set.',
    '- Every bug class has exactly one home: the lowest rung of the ladder that can stop it.',
    '- Brand new claim about refinery throughput measured across twelve parallel research lanes today.',
    '- Do not hand roll a custom obligation tracker per repo for deferred work and caveats anymore.',
  ].join('\n'));
  put(intake, 'lab/b/02-DOSSIER.md', [
    '# Dossier B',
    '- Brand new claim about refinery throughput measured across twelve parallel research lanes today.',
    '- Completely separate insight regarding vault custody manifests and their hashing discipline.',
  ].join('\n'));
  put(intake, 'lab/b/03-items.json', JSON.stringify({ items: [{ id: 'x1', title: 'Warm template pools cut database suite time',
    summary: 'A warm pool of template databases cut the full suite from minutes to under one minute.' }] }));
  put(intake, 'tools/helper.ts', 'export const x = 1;\n');
  return intake;
}

describe('stage 1 — capture schema', () => {
  test('valid packet round-trips through parse and fenced extraction', () => {
    const json = JSON.stringify(packet());
    const parsed = parsePacket(json);
    assert.ok(parsed.ok, JSON.stringify(parsed));
    assert.equal(parsed.packet.ideas.length, 3);
    const reply = `Done. Summary prose here.\n\n\`\`\`json COMPOUND-PACKET\n${json}\n\`\`\`\n`;
    assert.deepEqual(extractPackets(reply), { found: 1, packets: [parsed.packet], errors: [] });
  });

  test('empty / prose-only packet is refused', () => {
    const result = validatePacket(packet({ ideas: [], corpusAtoms: [], beads: [], selfIterations: [] }));
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.errors.join('\n'), /prose-only/u);
  });

  test('unproven law/bead, unknown keys, bad schema and duplicate ids are refused', () => {
    const base = packet();
    const ideas = base['ideas'] as Record<string, unknown>[];
    const unproven = ideas.map((idea, i) => (i === 0 ? { ...idea, proofCmd: undefined, extra: 1 } : idea));
    const result = validatePacket({ ...base, schema: 'siso.compound-packet/0', ideas: [...unproven, ideas[1]] });
    assert.equal(result.ok, false);
    const text = result.ok ? '' : result.errors.join('\n');
    assert.match(text, /unproven/u);
    assert.match(text, /unknown key/u);
    assert.match(text, /schema/u);
    assert.match(text, /duplicate id "bd-refinery-gate"/u);
  });

  test('home-path, email and secret leaks are refused', () => {
    const home = ['', 'Users', 'someone', 'notes.md'].join('/');
    const linuxHome = ['', 'home', 'someone', 'x'].join('/');
    const email = ['someone', 'example.com'].join('@');
    const secret = ['sk', 'ant', 'a'.repeat(32)].join('-');
    for (const [needle, kind] of [[home, 'HOME_PATH'], [linuxHome, 'HOME_PATH'], [email, 'EMAIL'], [secret, 'SECRET']] as const) {
      const atoms = [{ id: 'CD-9', domain: 'x', claim: `A claim that carries a leak ${needle} inside it somewhere.`, evidenceRef: 'cmd' }];
      const result = validatePacket(packet({ corpusAtoms: atoms }));
      assert.equal(result.ok, false, kind);
      assert.match(result.ok ? '' : result.errors.join('\n'), new RegExp(kind, 'u'));
      assert.doesNotMatch(result.ok ? '' : result.errors.join('\n'), /someone/u, 'samples are redacted');
    }
  });
});

describe('stage 2 — distill & cross-map', () => {
  test('scan measures stranded prose and honours the distill ledger', () => {
    const intake = intakeFixture();
    const a = readFileSync(join(intake, 'lab/a/01-DOSSIER.md'));
    const before = distill(intake);
    assert.equal(before.metrics.strandedRawRatio, 1);
    assert.equal(before.metrics.codeFiles, 1);
    put(intake, LEDGER_FILE, `${JSON.stringify({ rawPath: 'lab/a/01-DOSSIER.md', rawSha256: sha256(a), distilledAtUtc: NOW, promotedIds: ['X-1', 'X-2'] })}\n`);
    const after2 = distill(intake);
    const total = after2.metrics.rawBytes;
    assert.equal(after2.metrics.undistilledRawBytes, total - a.length);
    assert.equal(after2.metrics.strandedRawRatio, Math.round(((total - a.length) / total) * 10_000) / 10_000);
    assert.equal(after2.metrics.verifiedPromotions, 2);
    assert.ok(after2.metrics.tyr > 0);
    assert.equal(scanIntake(intake).files.find((f) => f.path === 'lab/a/01-DOSSIER.md')?.distilledBy, 'ledger');
  });

  test('duplicates vs corpus/ADR, intra-intake re-inventions and tombstone re-inventions are detected', () => {
    const repo = repoFixture();
    const plan = distill(intakeFixture(), {
      corpusDir: join(repo, 'corpus'), beadsFile: join(repo, BEADS_REL), adrDir: join(repo, 'docs/adr'), invariantsFile: join(repo, 'INVARIANTS.json'),
    });
    const byText = (needle: string): string | undefined => plan.rows.find((row) => row.text?.includes(needle))?.verdict;
    assert.equal(byText('Record the files a check'), 'DUPLICATE');
    assert.equal(plan.rows.find((row) => row.text?.includes('Record the files'))?.matchId, 'S1-001');
    assert.equal(byText('exactly one home'), 'DUPLICATE');
    assert.equal(byText('Warm template pools'), 'DUPLICATE');
    assert.equal(byText('obligation tracker'), 'REINVENTS_TOMBSTONE');
    const reinvented = plan.rows.filter((row) => row.text?.includes('refinery throughput'));
    assert.deepEqual(reinvented.map((row) => row.verdict), ['NOVEL', 'REINVENTION']);
    assert.equal(byText('vault custody manifests'), 'NOVEL');
    assert.ok(plan.metrics.redundancyRatio > 0);
    assert.deepEqual(plan.knowledge, { corpus: 3, beads: 2, adr: 1, invariants: 1 });
  });

  test('plan is deterministic and content-hashed; redaction drops text and file names', () => {
    const repo = repoFixture();
    const intake = intakeFixture();
    const opts = { corpusDir: join(repo, 'corpus'), beadsFile: join(repo, BEADS_REL) };
    const one = distill(intake, opts);
    const two = distill(intake, opts);
    assert.equal(JSON.stringify(one), JSON.stringify(two));
    const red = distill(intake, { ...opts, redact: true });
    const blob = JSON.stringify(red);
    assert.doesNotMatch(blob, /DOSSIER|refinery throughput/u);
    assert.ok(red.rows.every((row) => row.text === undefined));
    assert.ok(red.rows.every((row) => row.matchId === undefined || row.matchId.startsWith('id:')), 'redaction hashes match ids');
    put(intake, 'lab/c/new.md', '- One more claim about lanes producing dossiers without distilling them first.\n');
    assert.notEqual(distill(intake, opts).planSha256, one.planSha256, 'new raw bytes change the plan hash');
  });
});

describe('stage 3 — promote & stop gate', () => {
  test('full round trip 1 -> 2 -> 3: atoms, beads, tombstones, improvement log, corpus index, ledger', () => {
    const repo = repoFixture();
    const intake = intakeFixture();
    const rawPath = join(intake, 'lab/b/02-DOSSIER.md'), ledgerPath = join(intake, LEDGER_FILE);
    const receipt = promote(packet(), repo, { nowUtc: NOW, raw: [{ path: rawPath, sha256: sha256(readFileSync(rawPath)) }], ledgerPath });
    assert.ok(receipt.ok, receipt.errors.join('\n'));
    assert.deepEqual(receipt.promotedAtoms, ['CD-001', 'CD-002']);
    assert.deepEqual(receipt.promotedBeads, ['bd-refinery-gate', 'bd-refinery-ledger']);
    assert.deepEqual(receipt.tombstones, ['TS-old-tracker']);
    const shard = readFileSync(join(repo, DISCOVERIES_REL));
    const disc = parseJson(shard.toString('utf8')) as { atoms: { id: string; status: string; contentSha256: string }[] };
    assert.deepEqual(disc.atoms.map((a) => [a.id, a.status]), [['CD-001', 'LAW'], ['CD-002', 'PROVEN']]);
    assert.ok(disc.atoms.every((a) => /^[a-f0-9]{64}$/u.test(a.contentSha256)));
    const indexPath = 'corpus/corpus-index.json';
    const index = parseJson(readFileSync(join(repo, indexPath), 'utf8')) as typeof INDEX_FIXTURE;
    assert.deepEqual(index.entries[1], { id: '12-compounded-discoveries', path: '12-compounded-discoveries.json',
      group: 'ledgers', schema: 'siso.corpus-stratum/1', bytes: shard.byteLength, sha256: sha256(shard), itemCount: 3 });
    assert.deepEqual([index.fileCount, index.totalItems, index.totalBytes], [2, 5, 10 + shard.byteLength]);
    const external = `external:${sha256(ledgerPath).slice(0, 12)}`;
    assert.deepEqual(receipt.written, [DISCOVERIES_REL, indexPath, BEADS_REL, IMPROVEMENT_REL, BENCH_REL, external]);
    assert.equal(readFileSync(join(repo, BEADS_REL), 'utf8').trim().split('\n').length, 4);
    const ledger = parseJson(readFileSync(ledgerPath, 'utf8').trim()) as { rawPath: string; promotedIds: string[] };
    assert.match(ledger.rawPath, /^external:[a-f0-9]{12}$/u, 'paths outside the repo are never written verbatim');
    assert.equal(ledger.promotedIds.length, 5);
    const { verifiedPromotions, undistilledRawFiles } = distill(intake).metrics;
    assert.deepEqual([verifiedPromotions, undistilledRawFiles], [5, 2]);
  });

  test('selfIterations are logged with their timestamps, pending bench without a corpus shard', () => {
    const repo = repoFixture();
    const receipt = promote(packet({ ideas: [], corpusAtoms: [], beads: [], benchSamples: [] }), repo, { nowUtc: NOW });
    assert.ok(receipt.ok);
    assert.deepEqual(receipt.written, [IMPROVEMENT_REL, LEDGER_FILE]);
    const row = parseJson(readFileSync(join(repo, IMPROVEMENT_REL), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([row['tsUtc'], row['status'], row['schema']], ['2026-12-10T11:30:00Z', 'PENDING_BENCH', 'siso.improvement-log/1']);
    assert.match(String(row['entrySha256']), /^[a-f0-9]{64}$/u);
  });

  test('both knowledge readers find a promoted claim and its evidence', () => {
    const repo = repoFixture();
    const corpusDir = join(repo, 'corpus');
    const claim = 'A retained source pointer lets the next worker repeat the exact check after restart '
      + 'and confirm the durable receiver state. Verify its cobalt acknowledgment.';
    const evidenceRef = 'docs/bench/receiver-replay.json';
    const atom = { id: 'CD-050', domain: 'pipeline', claim, evidenceRef };
    const receipt = promote(packet({ ideas: [], corpusAtoms: [atom] }), repo, { nowUtc: NOW });
    assert.deepEqual(receipt.promotedAtoms, [atom.id]);
    const byClaim = compileCorpusBrief('cobalt acknowledgment', { corpusDir }).principles.find(row => row.id === atom.id);
    const byEvidence = compileCorpusBrief('receiver-replay', { corpusDir }).principles.find(row => row.id === atom.id);
    const knowledge = query(repo, null, 'receiver-replay', corpusDir).sections.corpus.find(row => row.ref.endsWith('#CD-050'));
    assert.deepEqual([byClaim?.summary, byEvidence?.mapping, knowledge?.why], [claim, evidenceRef, claim]);
  });

  test('idempotent: re-running the same packet writes zero new rows and identical bytes', () => {
    const repo = repoFixture();
    assert.ok(promote(packet(), repo, { nowUtc: NOW }).ok);
    const indexPath = 'corpus/corpus-index.json';
    const files = [DISCOVERIES_REL, BEADS_REL, IMPROVEMENT_REL, BENCH_REL, LEDGER_FILE];
    const snap = () => files.map((rel) => readFileSync(join(repo, rel), 'utf8'));
    const before = snap(), indexBytes = readFileSync(join(repo, indexPath), 'utf8');
    const again = promote(packet(), repo, { nowUtc: '2026-12-11T00:00:00Z' });
    assert.ok(again.ok);
    assert.deepEqual([again.promotedAtoms.length, again.promotedBeads.length, again.iterationsLogged, again.benchLogged, again.ledgerRows], [0, 0, 0, 0, 0]);
    assert.deepEqual(again.written, []);
    assert.deepEqual(snap(), before);
    assert.equal(readFileSync(join(repo, indexPath), 'utf8'), indexBytes);
    const index = parseJson(indexBytes) as { entries: Record<string, unknown>[] };
    const [base, discovery] = index.entries;
    assert.ok(base && discovery);
    for (const [entries, expected] of [[[base], index.entries], [
      [{ ...discovery, path: 'wrong.json', custom: 'preserve' }, base, { ...discovery, id: 'bad-id', sha256: 'bad', itemCount: 0 }],
      [{ ...discovery, custom: 'preserve' }, base],
    ]]) {
      put(repo, indexPath, JSON.stringify({ ...index, entries }));
      const repaired = promote(packet(), repo, { nowUtc: NOW });
      assert.ok(repaired.ok);
      assert.deepEqual(repaired.written, [indexPath]);
      assert.deepEqual(parseJson(readFileSync(join(repo, indexPath), 'utf8')), { ...index, entries: expected });
      assert.deepEqual(snap(), before);
    }
  });

  test('a re-invented atom merges evidence into the existing corpus id instead of duplicating', () => {
    const repo = repoFixture();
    const atoms = [{ id: 'CD-777', domain: 'cache', claim: 'Record the files a check actually reads and key its cache on exactly that read set.',
      evidenceRef: 'bench/run-42' }];
    const receipt = promote(packet({ ideas: [], beads: [], corpusAtoms: atoms }), repo, { nowUtc: NOW });
    assert.ok(receipt.ok);
    assert.deepEqual(receipt.promotedAtoms, []);
    assert.deepEqual(receipt.merged, [{ id: 'CD-777', intoId: 'S1-001' }]);
    const disc = parseJson(readFileSync(join(repo, DISCOVERIES_REL),
      'utf8')) as { atoms: unknown[]; mergedEvidence: { intoId: string; evidenceRef: string }[] };
    assert.equal(disc.atoms.length, 0);
    assert.deepEqual(disc.mergedEvidence.map((m) => [m.intoId, m.evidenceRef]), [['S1-001', 'bench/run-42']]);
  });

  test('immutable: same id with different content is refused and nothing is written', () => {
    const repo = repoFixture();
    assert.ok(promote(packet(), repo, { nowUtc: NOW }).ok);
    const before = readFileSync(join(repo, DISCOVERIES_REL), 'utf8');
    const atoms = [{ id: 'CD-002', domain: 'pipeline', claim: 'A rewritten claim under an old id must never silently overwrite history.',
      evidenceRef: 'bench/x' }];
    const receipt = promote(packet({ taskId: 'task-2', corpusAtoms: atoms }), repo, { nowUtc: NOW });
    assert.equal(receipt.ok, false);
    assert.match(receipt.errors.join('\n'), /immutable/u);
    assert.equal(readFileSync(join(repo, DISCOVERIES_REL), 'utf8'), before);
  });

  test('stop gate fails closed on prose-only, invalid packets and undistilled raw intake', () => {
    const prose = stopCheck('I researched a lot. Here is a long dossier with many great ideas but no packet.');
    assert.equal(prose.ok, false);
    assert.match(prose.reasons.join('\n'), /NO_PACKET/u);
    const bad = stopCheck(`\`\`\`COMPOUND-PACKET\n${JSON.stringify(packet({ ideas: [], corpusAtoms: [], beads: [], selfIterations: [] }))}\n\`\`\``);
    assert.equal(bad.ok, false);
    assert.match(bad.reasons.join('\n'), /INVALID_PACKET.*prose-only/u);
    const good = `\`\`\`COMPOUND-PACKET\n${JSON.stringify(packet())}\n\`\`\``;
    assert.deepEqual(stopCheck(good).ok, true);
    const intake = intakeFixture();
    const stranded = stopCheck(good, { intakeDir: intake });
    assert.equal(stranded.ok, false);
    assert.equal(stranded.strandedFiles.length, 3);
    assert.match(stranded.reasons.join('\n'), /UNDISTILLED_RAW: 3/u);
  });

  test('CLI front door: scan, promote, stop-check exit codes and hook transcript resolution', () => {
    const repo = repoFixture();
    const intake = intakeFixture();
    const scan = runCli(['scan', intake], io);
    assert.equal(scan.code, 0);
    assert.match(scan.stdout, /stranded raw\s+100\.00%/u);
    const pkt = put(tmp(), 'reply.md', `prose\n\`\`\`COMPOUND-PACKET\n${JSON.stringify(packet())}\n\`\`\`\n`);
    const promoted = runCli(['promote', pkt, '--repo', repo], io);
    assert.equal(promoted.code, 0, promoted.stderr);
    assert.match(promoted.stdout, /"promotedAtoms"/u);
    const proseFile = put(tmp(), 'prose.md', 'just prose');
    assert.equal(runCli(['stop-check', proseFile], io).code, 2);
    assert.equal(runCli(['stop-check', pkt], io).code, 0);
    assert.equal(runCli(['promote', proseFile, '--repo', repo], io).code, 2);
    assert.equal(runCli(['bogus'], io).code, 1);
    const transcript = put(tmp(), 't.jsonl', [
      JSON.stringify({ type: 'user', message: { content: 'go' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: readFileSync(pkt, 'utf8') }] } }),
    ].join('\n'));
    const hookIn = JSON.stringify({ transcript_path: transcript, stop_hook_active: false });
    assert.match(lastAssistantText(hookIn), /COMPOUND-PACKET/u);
    assert.equal(runCli(['stop-check', '--hook'], { ...io, readStdin: () => hookIn }).code, 0);
    assert.equal(runCli(['stop-check', '--hook'], { ...io, readStdin: () => '{}' }).code, 2, 'no message found fails closed');
  });
});
