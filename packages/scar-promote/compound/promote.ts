// Stage 3 — Immutable Promotion Gate.
// Lands a validated packet into append-only, SHA-256-stamped homes inside a repo:
//   T0_LAW / T2_CORPUS ideas + corpusAtoms -> corpus/12-compounded-discoveries.json (+ corpus/corpus-index.json entry)
//   T1_BEAD ideas + beads                 -> .beads/issues.jsonl
//   T3_TOMBSTONE ideas                    -> tombstones[] of the discoveries stratum
//   selfIterations / benchSamples         -> docs/bench/IMPROVEMENT-LOG.jsonl / docs/bench/BENCH-SAMPLES.jsonl
//   every raw input                       -> DISTILL-LEDGER.jsonl { rawPath, rawSha256, distilledAtUtc, promotedIds }
// Existing rows are never rewritten. A duplicate merges its evidence instead of adding a row; an id collision with
// different content is refused and nothing is written. Re-running the same packet writes zero new rows.
import { parseJson } from '../../contract/contract.api.ts';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { type KnownItem, LEDGER_FILE, loadKnowledge, similarity } from './distill.ts';
import { type CompoundPacket, validatePacket } from './schema.ts';
import { atomicWrite, canonicalJson, findLeaks, isRecord, normKey, parseJsonOrUndefined, prettyJson, sha256, tokenSet } from './util.ts';

export const DISCOVERIES_REL = 'corpus/12-compounded-discoveries.json';
const DISCOVERIES_ID = '12-compounded-discoveries';
export const BEADS_REL = '.beads/issues.jsonl';
export const IMPROVEMENT_REL = 'docs/bench/IMPROVEMENT-LOG.jsonl';
export const BENCH_REL = 'docs/bench/BENCH-SAMPLES.jsonl';
const STRATUM_SCHEMA = 'siso.corpus-stratum/1';
const DUPLICATE_SCORE = 0.5;

export interface RawInput {
  readonly path: string;
  readonly sha256: string;
}

export interface PromoteOptions {
  readonly nowUtc: string;
  readonly raw?: readonly RawInput[];
  readonly ledgerPath?: string;
}

export interface PromotionReceipt {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly promotedAtoms: readonly string[];
  readonly promotedBeads: readonly string[];
  readonly tombstones: readonly string[];
  readonly merged: readonly { readonly id: string; readonly intoId: string }[];
  readonly skippedIdentical: readonly string[];
  readonly iterationsLogged: number;
  readonly benchLogged: number;
  readonly ledgerRows: number;
  readonly written: readonly string[];
}

interface AtomDraft {
  readonly id: string;
  readonly importance: 'T0_LAW' | 'T2_CORPUS';
  readonly domain: string;
  readonly title: string;
  readonly claim: string;
  readonly evidenceRef: string;
  readonly supersedes?: string;
}

interface DiscoveryAtom extends AtomDraft {
  readonly status: 'LAW' | 'PROVEN';
  readonly taskId: string;
  readonly agentRole: string;
  readonly promotedAtUtc: string;
  readonly sourceSha256: string;
  readonly contentSha256: string;
}

interface Discoveries {
  readonly schema: string;
  readonly stratum: string;
  readonly id: string;
  readonly title: string;
  updatedAt: string;
  readonly atoms: Record<string, unknown>[];
  readonly tombstones: Record<string, unknown>[];
  readonly mergedEvidence: Record<string, unknown>[];
}

function readJsonl(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  // Ignore partial rows while reading. Appends preserve the original bytes.
  return readFileSync(path, 'utf8').split('\n').filter(line => line.trim()).map(parseJsonOrUndefined).filter(isRecord);
}

function appendJsonl(path: string, rows: readonly unknown[]): void {
  const prior = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const sep2 = prior === '' || prior.endsWith('\n') ? '' : '\n';
  atomicWrite(path, `${prior}${sep2}${rows.map((row) => canonicalJson(row)).join('\n')}\n`);
}

function readDiscoveries(path: string, nowUtc: string): Discoveries {
  const fresh: Discoveries = {
    schema: STRATUM_SCHEMA, stratum: DISCOVERIES_ID, id: DISCOVERIES_ID,
    title: 'Compounded Discoveries — atoms promoted from validated COMPOUND-PACKETs', updatedAt: nowUtc.slice(0, 10),
    atoms: [], tombstones: [], mergedEvidence: [],
  };
  if (!existsSync(path)) return fresh;
  const value: unknown = parseJson(readFileSync(path, 'utf8'));
  if (!isRecord(value)) return fresh;
  const list = (key: string): Record<string, unknown>[] => (Array.isArray(value[key]) ? value[key].filter(isRecord) : []);
  return { ...fresh, ...value, atoms: list('atoms'), tombstones: list('tombstones'), mergedEvidence: list('mergedEvidence') };
}

function str(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  return typeof value === 'string' ? value : '';
}

function displayRaw(repoDir: string, path: string): string {
  if (!isAbsolute(path)) return path.split(sep).join('/');
  const rel = relative(repoDir, path);
  return rel.startsWith('..') || isAbsolute(rel) ? `external:${sha256(path).slice(0, 12)}` : rel.split(sep).join('/');
}

function upsertCorpusIndex(repoDir: string, discoveries: Uint8Array, itemCount: number): string | undefined {
  const indexPath = join(repoDir, 'corpus', 'corpus-index.json');
  if (!existsSync(indexPath)) return undefined;
  const index: unknown = parseJson(readFileSync(indexPath, 'utf8'));
  if (!isRecord(index) || !Array.isArray(index['entries'])) return undefined;
  const entry = {
    id: DISCOVERIES_ID, path: `${DISCOVERIES_ID}.json`, group: 'ledgers', schema: STRATUM_SCHEMA,
    bytes: discoveries.byteLength, sha256: sha256(discoveries), itemCount,
  };
  const matches = (row: Record<string, unknown>): boolean => row['id'] === DISCOVERIES_ID || row['path'] === entry.path;
  const rows = index['entries'].filter(isRecord);
  const position = rows.findIndex(matches);
  const entries = rows.filter((row) => !matches(row));
  entries.splice(position < 0 ? entries.length : position, 0, { ...rows[position], ...entry });
  const num = (row: Record<string, unknown>, key: string): number => (typeof row[key] === 'number' ? row[key] : 0);
  const next = {
    ...index, entries,
    fileCount: entries.length,
    totalItems: entries.reduce((sum, row) => sum + num(row, 'itemCount'), 0),
    totalBytes: entries.reduce((sum, row) => sum + num(row, 'bytes'), 0),
  };
  if (JSON.stringify(next) === JSON.stringify(index)) return undefined;
  atomicWrite(indexPath, `${JSON.stringify(next, null, 1)}\n`);
  return 'corpus/corpus-index.json';
}

function findDuplicate(text: string, pool: readonly KnownItem[]): KnownItem | undefined {
  const key = normKey(text);
  const tokens = tokenSet(text);
  let best: { item: KnownItem; score: number } | undefined;
  for (const item of pool) {
    const score = item.key === key ? 1 : similarity(tokens, item.tokens);
    if (score >= DUPLICATE_SCORE && (!best || score > best.score)) best = { item, score };
  }
  return best?.item;
}

/** Stage 3 entry point. Validates, dedups against the whole corpus + beads, then appends. */
export function promote(input: unknown, repoDir: string, options: PromoteOptions): PromotionReceipt {
  const validated = validatePacket(input);
  const empty = { promotedAtoms: [], promotedBeads: [], tombstones: [], merged: [], skippedIdentical: [], iterationsLogged: 0, benchLogged: 0, ledgerRows: 0,
    written: [] };
  if (!validated.ok) return { ok: false, errors: validated.errors, ...empty };
  const packet: CompoundPacket = validated.packet;
  const now = options.nowUtc;
  const errors: string[] = [];
  const discPath = join(repoDir, DISCOVERIES_REL);
  const disc = readDiscoveries(discPath, now);
  const beadsPath = join(repoDir, BEADS_REL);
  const existingBeads = readJsonl(beadsPath);
  const knowledge = loadKnowledge({ corpusDir: join(repoDir, 'corpus'), beadsFile: beadsPath }).items;
  const corpusPool = knowledge.filter((item) => item.source !== 'beads');
  const beadPool = knowledge.filter((item) => item.source === 'beads');
  const atomById = new Map(disc.atoms.map((atom) => [str(atom, 'id'), atom]));
  const beadIds = new Set(existingBeads.map((row) => str(row, 'id')));

  const candidateAtoms: DiscoveryAtom[] = [];
  const pushAtom = (a: AtomDraft): void => {
    const contentSha256 = sha256(canonicalJson({ domain: a.domain, claim: a.claim, evidenceRef: a.evidenceRef, supersedes: a.supersedes, title: a.title }));
    candidateAtoms.push({
      ...a, status: a.importance === 'T0_LAW' ? 'LAW' : 'PROVEN', taskId: packet.taskId, agentRole: packet.agentRole,
      promotedAtUtc: now, sourceSha256: packet.sourceSha256, contentSha256,
    });
  };
  const candidateBeads: Record<string, unknown>[] = [];
  const newTombstones: Record<string, unknown>[] = [];
  for (const idea of packet.ideas) {
    if (idea.importance === 'T0_LAW' || idea.importance === 'T2_CORPUS') {
      pushAtom({ id: idea.id, importance: idea.importance, domain: idea.target, title: idea.title, claim: idea.summary,
        evidenceRef: idea.proofCmd ?? idea.sourceRef });
    } else if (idea.importance === 'T1_BEAD') {
      candidateBeads.push({ id: idea.id, priority: 'P1', title: idea.title, check: idea.proofCmd ?? '', sourceRef: idea.sourceRef });
    } else {
      newTombstones.push({ id: idea.id, title: idea.title, reason: idea.summary, supersededTarget: idea.target, sourceRef: idea.sourceRef,
        taskId: packet.taskId, tombstonedAtUtc: now });
    }
  }
  for (const atom of packet.corpusAtoms) {
    const base = { id: atom.id, importance: 'T2_CORPUS' as const, domain: atom.domain, title: atom.claim.slice(0, 120), claim: atom.claim,
      evidenceRef: atom.evidenceRef };
    pushAtom(atom.supersedes === undefined ? base : { ...base, supersedes: atom.supersedes });
  }
  for (const bead of packet.beads) {
    candidateBeads.push({ id: bead.id, priority: bead.priority, title: bead.title, check: bead.reproCmd, sourceRef: bead.sourceRef });
  }

  const promotedAtoms: string[] = [];
  const merged: { id: string; intoId: string }[] = [];
  const skippedIdentical: string[] = [];
  const mergeRows: Record<string, unknown>[] = [];
  const mergedKeys = new Set(disc.mergedEvidence.map((row) => str(row, 'mergeSha256')));
  const mergeInto = (id: string, intoId: string, evidenceRef: string): void => {
    merged.push({ id, intoId });
    const mergeSha256 = sha256(`${intoId}\n${evidenceRef}\n${packet.taskId}`);
    if (mergedKeys.has(mergeSha256)) return;
    mergedKeys.add(mergeSha256);
    mergeRows.push({ intoId, fromId: id, evidenceRef, taskId: packet.taskId, mergedAtUtc: now, mergeSha256 });
  };
  for (const atom of candidateAtoms) {
    const prior = atomById.get(atom.id);
    if (prior) {
      if (str(prior, 'contentSha256') === atom.contentSha256) skippedIdentical.push(atom.id);
      else errors.push(`${atom.id}: id already promoted with different content (immutable) — mint a new id and set supersedes`);
      continue;
    }
    const twin = findDuplicate(`${atom.title} — ${atom.claim}`, corpusPool);
    if (twin) {
      mergeInto(atom.id, twin.id, atom.evidenceRef);
      continue;
    }
    promotedAtoms.push(atom.id);
    atomById.set(atom.id, { ...atom });
    corpusPool.push({ id: atom.id, source: DISCOVERIES_REL, text: atom.claim, tokens: tokenSet(`${atom.title} — ${atom.claim}`), key: normKey(atom.claim),
      tombstone: false });
  }
  const tombIds = new Set(disc.tombstones.map((row) => str(row, 'id')));
  const tombstones = newTombstones.filter((row) => !tombIds.has(str(row, 'id')));

  const promotedBeads: string[] = [];
  const beadRows: Record<string, unknown>[] = [];
  for (const bead of candidateBeads) {
    const id = str(bead, 'id');
    if (beadIds.has(id)) {
      skippedIdentical.push(id);
      continue;
    }
    const twin = findDuplicate(str(bead, 'title'), beadPool);
    if (twin) {
      merged.push({ id, intoId: twin.id });
      continue;
    }
    beadIds.add(id);
    promotedBeads.push(id);
    beadPool.push({ id, source: 'beads', text: str(bead, 'title'), tokens: tokenSet(str(bead, 'title')), key: normKey(str(bead, 'title')), tombstone: false });
    beadRows.push({ ...bead, status: 'open', owner: packet.agentRole, taskId: packet.taskId, createdAtUtc: now, contentSha256: sha256(canonicalJson(bead)) });
  }
  if (errors.length > 0) return { ok: false, errors, ...empty };

  const improvementPath = join(repoDir, IMPROVEMENT_REL);
  const seenIter = new Set(readJsonl(improvementPath).map((row) => str(row, 'entrySha256')));
  const iterRows = packet.selfIterations
    .map((it) => ({ schema: 'siso.improvement-log/1', ...it, taskId: packet.taskId, agentRole: packet.agentRole, status: 'PENDING_BENCH',
      entrySha256: sha256(canonicalJson(it)) }))
    .filter((row) => !seenIter.has(row.entrySha256) && seenIter.add(row.entrySha256).size > 0);
  const benchPath = join(repoDir, BENCH_REL);
  const seenBench = new Set(readJsonl(benchPath).map((row) => str(row, 'sampleSha256')));
  const benchRows = packet.benchSamples
    .map((sample) => ({ ...sample, taskId: packet.taskId, producedAtUtc: packet.producedAtUtc, sampleSha256: sha256(canonicalJson({ ...sample,
      taskId: packet.taskId })) }))
    .filter((row) => !seenBench.has(row.sampleSha256) && seenBench.add(row.sampleSha256).size > 0);

  const ledgerPath = options.ledgerPath ?? join(repoDir, LEDGER_FILE);
  const packetSha256 = sha256(canonicalJson(packet));
  const ledgerKeys = new Set(readJsonl(ledgerPath).map((row) => `${str(row, 'rawSha256')}:${str(row, 'packetSha256')}`));
  const raws = options.raw && options.raw.length > 0 ? options.raw : [{ path: `packet:${packet.taskId}`, sha256: packet.sourceSha256 }];
  const landed = [...promotedAtoms, ...promotedBeads, ...tombstones.map((row) => str(row, 'id'))].toSorted();
  const ledgerRows = raws
    .map((raw) => ({
      rawPath: displayRaw(repoDir, raw.path), rawSha256: raw.sha256, distilledAtUtc: now, promotedIds: landed,
      mergedIds: merged.map((row) => row.id).toSorted(), taskId: packet.taskId, packetSha256,
    }))
    .filter((row) => !ledgerKeys.has(`${row.rawSha256}:${row.packetSha256}`));
  for (const row of ledgerRows) {
    const leaks = findLeaks(row.rawPath);
    if (leaks.length > 0) return { ok: false, errors: [`ledger rawPath leaks ${leaks.map((leak) => leak.kind).join(',')}`], ...empty };
  }
  const written: string[] = [];
  const newAtomRows = candidateAtoms.filter((atom) => promotedAtoms.includes(atom.id));
  if (newAtomRows.length + tombstones.length + mergeRows.length > 0) {
    const next = {
      ...disc, updatedAt: now.slice(0, 10),
      atoms: [...disc.atoms, ...newAtomRows], tombstones: [...disc.tombstones, ...tombstones], mergedEvidence: [...disc.mergedEvidence, ...mergeRows],
    };
    atomicWrite(discPath, prettyJson(next));
    written.push(DISCOVERIES_REL);
  }
  // A prior run may have saved the shard and stopped before updating its index entry.
  if (existsSync(discPath)) {
    const count = disc.atoms.length + newAtomRows.length + disc.tombstones.length + tombstones.length;
    const indexWritten = upsertCorpusIndex(repoDir, readFileSync(discPath), count);
    if (indexWritten !== undefined) written.push(indexWritten);
  }
  for (const [path, rel, rows] of [[beadsPath, BEADS_REL, beadRows], [improvementPath, IMPROVEMENT_REL, iterRows],
    [benchPath, BENCH_REL, benchRows], [ledgerPath, displayRaw(repoDir, ledgerPath), ledgerRows]] as const) {
    if (!rows.length) continue;
    appendJsonl(path, rows);
    written.push(rel);
  }
  return {
    ok: true, errors: [], promotedAtoms, promotedBeads, tombstones: tombstones.map((row) => str(row, 'id')), merged, skippedIdentical,
    iterationsLogged: iterRows.length, benchLogged: benchRows.length, ledgerRows: ledgerRows.length, written,
  };
}
