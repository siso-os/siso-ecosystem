// Stage 1 — Raw Capture. The `siso.compound-packet/1` contract every agent returns instead of (or alongside) prose.
// The parser is strict: unknown keys, empty packets, prose-only packets, unproven laws/beads, and any personal path,
// email or secret-shaped string are refused with a message that names the field and the fix.
import { parseJson } from '../../contract/contract.api.ts';
import { findLeaks, isRecord } from './util.ts';

export const PACKET_SCHEMA = 'siso.compound-packet/1';
const IMPORTANCE = ['T0_LAW', 'T1_BEAD', 'T2_CORPUS', 'T3_TOMBSTONE'] as const;
const PRIORITY = ['P0', 'P1', 'P2'] as const;
export type Importance = (typeof IMPORTANCE)[number];
export type Priority = (typeof PRIORITY)[number];

export interface Idea {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly importance: Importance;
  readonly target: string;
  readonly proofCmd?: string;
  readonly sourceRef: string;
}

export interface CorpusAtom {
  readonly id: string;
  readonly domain: string;
  readonly claim: string;
  readonly evidenceRef: string;
  readonly supersedes?: string;
}

export interface Bead {
  readonly id: string;
  readonly priority: Priority;
  readonly title: string;
  readonly reproCmd: string;
  readonly sourceRef: string;
}

export interface BenchSample {
  readonly category: string;
  readonly metric: string;
  readonly value: number;
  readonly unit: string;
}

export interface SelfIteration {
  readonly tsUtc: string;
  readonly friction: string;
  readonly fixPath: string;
  readonly verifyCmd: string;
  readonly expectedGain: string;
}

export interface CompoundPacket {
  readonly schema: typeof PACKET_SCHEMA;
  readonly producedAtUtc: string;
  readonly agentRole: string;
  readonly taskId: string;
  readonly sourceSha256: string;
  readonly ideas: readonly Idea[];
  readonly corpusAtoms: readonly CorpusAtom[];
  readonly beads: readonly Bead[];
  readonly benchSamples: readonly BenchSample[];
  readonly selfIterations: readonly SelfIteration[];
}

export type ParseResult = { readonly ok: true; readonly packet: CompoundPacket } | { readonly ok: false; readonly errors: readonly string[] };

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,95}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const MAX_TEXT = 1200;
const MAX_ROWS = 500;

class Reader {
  readonly errors: string[] = [];

  fail(path: string, message: string): void {
    this.errors.push(`${path}: ${message}`);
  }

  keys(obj: Record<string, unknown>, path: string, allowed: readonly string[]): void {
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) this.fail(`${path}.${key}`, 'unknown key (remove it)');
  }

  text(obj: Record<string, unknown>, key: string, path: string, opts: { min?: number; max?: number; re?: RegExp } = {}): string {
    const value = obj[key];
    const at = `${path}.${key}`;
    if (typeof value !== 'string') {
      this.fail(at, 'must be a string');
      return '';
    }
    const trimmed = value.trim();
    const min = opts.min ?? 1;
    if (trimmed.length < min) this.fail(at, `must be at least ${min} non-blank chars`);
    if (trimmed.length > (opts.max ?? MAX_TEXT)) this.fail(at, `exceeds ${opts.max ?? MAX_TEXT} chars (distil it, do not paste prose)`);
    if (opts.re && !opts.re.test(trimmed)) this.fail(at, `does not match ${opts.re.source}`);
    return trimmed;
  }

  optText(obj: Record<string, unknown>, key: string, path: string): string | undefined {
    return obj[key] === undefined ? undefined : this.text(obj, key, path);
  }

  oneOf<T extends string>(obj: Record<string, unknown>, key: string, path: string, allowed: readonly T[]): T {
    const value = obj[key];
    const hit = allowed.find((item) => item === value);
    if (hit === undefined) this.fail(`${path}.${key}`, `must be one of ${allowed.join('|')}`);
    return hit ?? (allowed[0] as T);
  }

  rows(obj: Record<string, unknown>, key: string): Record<string, unknown>[] {
    const value = obj[key];
    if (!Array.isArray(value)) {
      this.fail(key, 'must be an array (use [] when empty)');
      return [];
    }
    if (value.length > MAX_ROWS) this.fail(key, `more than ${MAX_ROWS} rows; split the packet`);
    const out: Record<string, unknown>[] = [];
    for (const [index, row] of value.entries()) {
      if (isRecord(row)) out.push(row);
      else this.fail(`${key}[${index}]`, 'must be an object');
    }
    return out;
  }
}

const TOP_KEYS = ['schema', 'producedAtUtc', 'agentRole', 'taskId', 'sourceSha256', 'ideas', 'corpusAtoms', 'beads', 'benchSamples', 'selfIterations'];

function readIdea(r: Reader, row: Record<string, unknown>, path: string): Idea {
  r.keys(row, path, ['id', 'title', 'summary', 'importance', 'target', 'proofCmd', 'sourceRef']);
  const importance = r.oneOf(row, 'importance', path, IMPORTANCE);
  const proofCmd = r.optText(row, 'proofCmd', path);
  if ((importance === 'T0_LAW' || importance === 'T1_BEAD') && proofCmd === undefined) {
    r.fail(`${path}.proofCmd`, `${importance} is unproven: add the command that proves or reproduces it`);
  }
  const idea = {
    id: r.text(row, 'id', path, { re: ID }),
    title: r.text(row, 'title', path, { min: 8, max: 200 }),
    summary: r.text(row, 'summary', path, { min: 20, max: 600 }),
    importance,
    target: r.text(row, 'target', path),
    sourceRef: r.text(row, 'sourceRef', path),
  };
  return proofCmd === undefined ? idea : { ...idea, proofCmd };
}

function readAtom(r: Reader, row: Record<string, unknown>, path: string): CorpusAtom {
  r.keys(row, path, ['id', 'domain', 'claim', 'evidenceRef', 'supersedes']);
  const supersedes = r.optText(row, 'supersedes', path);
  const atom = {
    id: r.text(row, 'id', path, { re: ID }),
    domain: r.text(row, 'domain', path, { max: 80 }),
    claim: r.text(row, 'claim', path, { min: 20, max: 600 }),
    evidenceRef: r.text(row, 'evidenceRef', path, { min: 3 }),
  };
  return supersedes === undefined ? atom : { ...atom, supersedes };
}

function readBead(r: Reader, row: Record<string, unknown>, path: string): Bead {
  r.keys(row, path, ['id', 'priority', 'title', 'reproCmd', 'sourceRef']);
  return {
    id: r.text(row, 'id', path, { re: ID }),
    priority: r.oneOf(row, 'priority', path, PRIORITY),
    title: r.text(row, 'title', path, { min: 8, max: 240 }),
    reproCmd: r.text(row, 'reproCmd', path, { min: 3 }),
    sourceRef: r.text(row, 'sourceRef', path),
  };
}

function readBench(r: Reader, row: Record<string, unknown>, path: string): BenchSample {
  r.keys(row, path, ['category', 'metric', 'value', 'unit']);
  const value = row['value'];
  if (typeof value !== 'number' || !Number.isFinite(value)) r.fail(`${path}.value`, 'must be a finite number');
  return {
    category: r.text(row, 'category', path, { max: 80 }),
    metric: r.text(row, 'metric', path, { max: 120 }),
    value: typeof value === 'number' && Number.isFinite(value) ? value : 0,
    unit: r.text(row, 'unit', path, { max: 40 }),
  };
}

function readIteration(r: Reader, row: Record<string, unknown>, path: string): SelfIteration {
  r.keys(row, path, ['tsUtc', 'friction', 'fixPath', 'verifyCmd', 'expectedGain']);
  return {
    tsUtc: r.text(row, 'tsUtc', path, { re: UTC }),
    friction: r.text(row, 'friction', path, { min: 8, max: 400 }),
    fixPath: r.text(row, 'fixPath', path),
    verifyCmd: r.text(row, 'verifyCmd', path, { min: 3 }),
    expectedGain: r.text(row, 'expectedGain', path, { max: 200 }),
  };
}

/** Validate an already-parsed value as a compound packet. */
export function validatePacket(value: unknown): ParseResult {
  const r = new Reader();
  if (!isRecord(value)) return { ok: false, errors: ['packet: must be a JSON object'] };
  r.keys(value, 'packet', TOP_KEYS);
  if (value['schema'] !== PACKET_SCHEMA) r.fail('packet.schema', `must equal "${PACKET_SCHEMA}"`);
  const head = {
    producedAtUtc: r.text(value, 'producedAtUtc', 'packet', { re: UTC }),
    agentRole: r.text(value, 'agentRole', 'packet', { max: 80 }),
    taskId: r.text(value, 'taskId', 'packet', { re: ID }),
    sourceSha256: r.text(value, 'sourceSha256', 'packet', { re: SHA }),
  };
  const ideas = r.rows(value, 'ideas').map((row, i) => readIdea(r, row, `ideas[${i}]`));
  const corpusAtoms = r.rows(value, 'corpusAtoms').map((row, i) => readAtom(r, row, `corpusAtoms[${i}]`));
  const beads = r.rows(value, 'beads').map((row, i) => readBead(r, row, `beads[${i}]`));
  const benchSamples = r.rows(value, 'benchSamples').map((row, i) => readBench(r, row, `benchSamples[${i}]`));
  const selfIterations = r.rows(value, 'selfIterations').map((row, i) => readIteration(r, row, `selfIterations[${i}]`));
  if (ideas.length + corpusAtoms.length + beads.length + selfIterations.length === 0) {
    r.fail('packet', 'empty / prose-only: carries no idea, corpus atom, bead or self-iteration — distil before returning');
  }
  const ids = [...ideas, ...corpusAtoms, ...beads].map((row) => row.id);
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) r.fail('packet', `duplicate id "${id}" (ids are unique across ideas, atoms and beads)`);
    seen.add(id);
  }
  for (const leak of findLeaks(JSON.stringify(value))) r.fail('packet', `${leak.kind} leak ${leak.sample} — strip it before returning`);
  if (r.errors.length > 0) return { ok: false, errors: r.errors };
  return { ok: true, packet: { schema: PACKET_SCHEMA, ...head, ideas, corpusAtoms, beads, benchSamples, selfIterations } };
}

/** Parse packet JSON text. */
export function parsePacket(text: string): ParseResult {
  let value: unknown;
  try {
    value = parseJson(text);
  } catch (error: unknown) {
    return { ok: false, errors: [`packet: not JSON (${error instanceof Error ? error.message : String(error)})`] };
  }
  return validatePacket(value);
}

const FENCE = /```(?:json)?[ \t]*COMPOUND-PACKET[^\n]*\n([\s\S]*?)```/gu;
const MARKER = /COMPOUND-PACKET:[ \t]*\n?```(?:json)?\n([\s\S]*?)```/gu;

/**
 * Pull every COMPOUND-PACKET out of an agent's return text. Accepted carriers:
 * a fenced block whose info string contains COMPOUND-PACKET, a `COMPOUND-PACKET:` line followed by a fenced block,
 * or the whole text being one packet object.
 */
export function extractPackets(text: string): { readonly packets: CompoundPacket[]; readonly errors: string[]; readonly found: number } {
  const bodies: string[] = [];
  for (const match of text.matchAll(FENCE)) bodies.push(match[1] ?? '');
  for (const match of text.matchAll(MARKER)) bodies.push(match[1] ?? '');
  const trimmed = text.trim();
  if (bodies.length === 0 && trimmed.startsWith('{') && trimmed.includes(PACKET_SCHEMA)) bodies.push(trimmed);
  const packets: CompoundPacket[] = [];
  const errors: string[] = [];
  for (const [index, body] of bodies.entries()) {
    const result = parsePacket(body);
    if (result.ok) packets.push(result.packet);
    else errors.push(...result.errors.map((error) => `packet#${index}: ${error}`));
  }
  return { packets, errors, found: bodies.length };
}
