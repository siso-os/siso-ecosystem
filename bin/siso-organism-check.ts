#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Inspect live machine-checked receipts on disk for the 4 Closed SISO Organism Loops
// and emit deterministic siso.organism-status/1 (honest MISSING / STALE / VERIFIED — zero green theater).
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  OUTCOME_RECEIPT_SCHEMA,
  isRecord,
  isoDay,
  parseJson,
  validateOutcomeReceipt,
} from '../packages/contract/contract.api.ts';
import { ARENA_RECEIPT_SCHEMA, validateArenaReceipt } from '../packages/bench/arena/index.ts';

export const ORGANISM_STATUS_SCHEMA = 'siso.organism-status/1' as const;
export const ORGANISM_LOOPS = [
  'knowledge_to_product',
  'proof_to_trust',
  'factory_to_autonomy',
  'production_to_memory',
] as const;

export type OrganismLoopId = (typeof ORGANISM_LOOPS)[number];
export type LoopStatusKind = 'VERIFIED' | 'STALE' | 'MISSING';

export interface LoopAssessment {
  readonly status: LoopStatusKind;
  readonly receipt_file: string | null;
  readonly schema: string | null;
  readonly ts: string | null;
  readonly age_hours: number | null;
  readonly rejected_count: number;
  readonly reason: string;
}

export interface OrganismStatusReport {
  readonly schema: typeof ORGANISM_STATUS_SCHEMA;
  readonly ts: string;
  readonly max_age_hours: number;
  readonly closedLoops: number;
  readonly totalLoops: number;
  readonly ok: boolean;
  readonly loops: Readonly<Record<OrganismLoopId, LoopAssessment>>;
}

export interface OrganismCheckOptions {
  readonly repo?: string;
  readonly receiptsDirs?: readonly string[];
  readonly maxAgeHours?: number;
  readonly nowIso?: string;
}

interface CandidateReceipt {
  readonly loop: OrganismLoopId;
  readonly file: string;
  readonly schema: string;
  readonly ts: string;
  readonly tsMs: number;
  readonly valid: boolean;
  readonly reason: string;
}

const DEFAULT_MAX_AGE_HOURS = 168;
const MAX_FUTURE_SKEW_MS = 60_000;
const TS_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/;
const FAIL_VERDICTS = new Set(['fail', 'failed', 'refused', 'invalid', 'error', 'red']);

const USAGE = [
  'usage: siso organism-check [--receipts-dir DIR]... [--repo DIR]',
  '[--max-age-hours N] [--now ISO-UTC] [--strict]',
].join(' ') + '\n';

function parseUtcMs(value: unknown): { readonly ts: string; readonly ms: number } | null {
  if (typeof value !== 'string') return null;
  const m = TS_RE.exec(value);
  if (!m || isoDay(m[1] ?? '') === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? { ts: value, ms } : null;
}

function extractTimestamp(doc: Record<string, unknown>): { readonly ts: string; readonly ms: number } | null {
  for (const key of ['ts', 'timestamp', 'generated_at', 'recorded_at']) {
    const parsed = parseUtcMs(doc[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function hasPassingStatus(doc: Record<string, unknown>): { readonly ok: boolean; readonly reason: string } {
  if (typeof doc['ok'] === 'boolean' && !doc['ok']) {
    return { ok: false, reason: 'receipt has ok=false' };
  }
  for (const key of ['verdict', 'status']) {
    const val = doc[key];
    if (typeof val === 'string' && FAIL_VERDICTS.has(val.trim().toLowerCase())) {
      return { ok: false, reason: `receipt has failing ${key}="${val}"` };
    }
  }
  return { ok: true, reason: 'ok' };
}

function classifySchemaLoop(schema: string, doc: Record<string, unknown>): OrganismLoopId | null {
  if (
    schema.startsWith('siso.parts-graph/')
    || schema.startsWith('siso.bom/')
    || schema.startsWith('siso.kit-lock/')
    || schema.startsWith('siso.knowledge-to-product/')
  ) {
    return 'knowledge_to_product';
  }
  if (
    schema === ARENA_RECEIPT_SCHEMA
    || schema.startsWith('siso.canary-receipt/')
    || schema.startsWith('siso.formal-proof/')
    || schema.startsWith('siso.ci-proof/')
    || schema.startsWith('siso.proof-to-trust/')
  ) {
    return 'proof_to_trust';
  }
  if (schema === OUTCOME_RECEIPT_SCHEMA) {
    const receiptSource = typeof doc['role'] === 'string' ? doc['role'] : '';
    const gate = typeof doc['gate'] === 'string' ? doc['gate'] : '';
    if (receiptSource === 'canary' || /^(?:bedrock-canary|canary|arena|formal)\b/i.test(gate)) {
      return 'proof_to_trust';
    }
    return 'factory_to_autonomy';
  }
  if (schema.startsWith('siso.hook-receipt/') || schema.startsWith('siso.factory-to-autonomy/')) {
    return 'factory_to_autonomy';
  }
  if (
    schema.startsWith('siso.telemetry/')
    || schema.startsWith('siso.ci-telemetry/')
    || schema.startsWith('siso.fault-regression/')
    || schema.startsWith('siso.scar-receipt/')
    || schema.startsWith('siso.production-to-memory/')
  ) {
    return 'production_to_memory';
  }
  return null;
}

function inspectDocument(raw: unknown, relFile: string): CandidateReceipt | null {
  if (!isRecord(raw)) return null;
  const schema = raw['schema'];
  if (typeof schema !== 'string' || schema.trim().length === 0) return null;
  const loop = classifySchemaLoop(schema, raw);
  if (loop === null) return null;

  if (schema === ARENA_RECEIPT_SCHEMA) {
    const checked = validateArenaReceipt(raw);
    if (!checked.ok) {
      return { loop, file: relFile, schema, ts: '', tsMs: 0, valid: false, reason: checked.error };
    }
    if (checked.value.verdict === 'invalid') {
      return { loop, file: relFile, schema, ts: checked.value.ts, tsMs: Date.parse(checked.value.ts), valid: false, reason: 'arena verdict is invalid' };
    }
    return {
      loop,
      file: relFile,
      schema,
      ts: checked.value.ts,
      tsMs: Date.parse(checked.value.ts),
      valid: true,
      reason: `verified via ${schema} (verdict=${checked.value.verdict})`,
    };
  }

  if (schema === OUTCOME_RECEIPT_SCHEMA) {
    const checked = validateOutcomeReceipt(raw);
    if (!checked.ok) {
      return { loop, file: relFile, schema, ts: '', tsMs: 0, valid: false, reason: checked.error };
    }
    if (checked.value.verdict !== 'pass') {
      return {
        loop,
        file: relFile,
        schema,
        ts: checked.value.ts,
        tsMs: Date.parse(checked.value.ts),
        valid: false,
        reason: `outcome receipt verdict is "${checked.value.verdict}"`,
      };
    }
    return {
      loop,
      file: relFile,
      schema,
      ts: checked.value.ts,
      tsMs: Date.parse(checked.value.ts),
      valid: true,
      reason: `verified via ${schema} (gate=${checked.value.gate})`,
    };
  }

  const parsedTs = extractTimestamp(raw);
  if (parsedTs === null) {
    return { loop, file: relFile, schema, ts: '', tsMs: 0, valid: false, reason: 'missing or invalid UTC ISO timestamp' };
  }
  const statusCheck = hasPassingStatus(raw);
  if (!statusCheck.ok) {
    return { loop, file: relFile, schema, ts: parsedTs.ts, tsMs: parsedTs.ms, valid: false, reason: statusCheck.reason };
  }
  return {
    loop,
    file: relFile,
    schema,
    ts: parsedTs.ts,
    tsMs: parsedTs.ms,
    valid: true,
    reason: `verified via ${schema}`,
  };
}

function walkReceiptFiles(rootDir: string, curDir = ''): string[] {
  const abs = join(rootDir, curDir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(abs, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.name.startsWith('.') && curDir !== '') continue;
    const rel = curDir ? join(curDir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkReceiptFiles(rootDir, rel));
    } else if (entry.isFile() && /\.(?:json|jsonl|ndjson)$/i.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function tryParseReceiptJson(raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, value: parseJson(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function readCandidatesFromDir(dir: string): CandidateReceipt[] {
  const candidates: CandidateReceipt[] = [];
  for (const rel of walkReceiptFiles(dir)) {
    const abs = join(dir, rel);
    const displayRel = relative(dir, abs).replaceAll('\\', '/');
    let text: string;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (/\.(?:jsonl|ndjson)$/i.test(rel)) {
      const lines = text.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parsed = tryParseReceiptJson(trimmed);
        if (!parsed.ok) continue;
        const cand = inspectDocument(parsed.value, displayRel);
        if (cand !== null) candidates.push(cand);
      }
    } else {
      const parsed = tryParseReceiptJson(text);
      if (!parsed.ok) continue;
      const cand = inspectDocument(parsed.value, displayRel);
      if (cand !== null) candidates.push(cand);
    }
  }
  return candidates;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function evaluateLoop(
  candidates: readonly CandidateReceipt[],
  nowMs: number,
  maxAgeMs: number,
  maxAgeHours: number,
): LoopAssessment {
  const validCandidates = candidates.filter((c) => c.valid);
  const rejected = candidates.filter((c) => !c.valid);
  const fresh: Array<{ readonly cand: CandidateReceipt; readonly ageMs: number }> = [];
  const stale: Array<{ readonly cand: CandidateReceipt; readonly ageMs: number }> = [];

  for (const cand of validCandidates) {
    const ageMs = nowMs - cand.tsMs;
    if (ageMs < -MAX_FUTURE_SKEW_MS) {
      stale.push({ cand, ageMs });
    } else if (ageMs <= maxAgeMs) {
      fresh.push({ cand, ageMs: Math.max(0, ageMs) });
    } else {
      stale.push({ cand, ageMs });
    }
  }

  if (fresh.length > 0) {
    const sortedFresh = fresh.toSorted((a, b) => b.cand.tsMs - a.cand.tsMs || a.cand.file.localeCompare(b.cand.file, 'en'));
    const best = sortedFresh[0];
    if (best !== undefined) {
      return {
        status: 'VERIFIED',
        receipt_file: best.cand.file,
        schema: best.cand.schema,
        ts: best.cand.ts,
        age_hours: round2(best.ageMs / 3_600_000),
        rejected_count: rejected.length,
        reason: best.cand.reason,
      };
    }
  }

  if (stale.length > 0) {
    const sortedStale = stale.toSorted((a, b) => b.cand.tsMs - a.cand.tsMs || a.cand.file.localeCompare(b.cand.file, 'en'));
    const newest = sortedStale[0];
    if (newest !== undefined) {
      const ageHours = round2(newest.ageMs / 3_600_000);
      const why = newest.ageMs < -MAX_FUTURE_SKEW_MS
        ? `receipt timestamp ${newest.cand.ts} is in the future`
        : `receipt is stale (${String(ageHours)}h > ${String(maxAgeHours)}h limit)`;
      return {
        status: 'STALE',
        receipt_file: newest.cand.file,
        schema: newest.cand.schema,
        ts: newest.cand.ts,
        age_hours: ageHours,
        rejected_count: rejected.length,
        reason: why,
      };
    }
  }

  const lastRejected = rejected.at(-1);
  return {
    status: 'MISSING',
    receipt_file: lastRejected?.file ?? null,
    schema: lastRejected?.schema ?? null,
    ts: null,
    age_hours: null,
    rejected_count: rejected.length,
    reason: lastRejected !== undefined
      ? `no valid receipt (${String(rejected.length)} rejected; latest: ${lastRejected.reason})`
      : 'no receipt found on disk',
  };
}

/** Inspect receipts on disk and return a deterministic `siso.organism-status/1` report. */
export function checkOrganismLoops(options: OrganismCheckOptions = {}): OrganismStatusReport {
  const repo = resolve(options.repo ?? process.cwd());
  const maxAgeHours = options.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    throw new Error(`maxAgeHours must be finite > 0 (got ${String(maxAgeHours)})`);
  }
  const nowIso = options.nowIso ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const parsedNow = parseUtcMs(nowIso);
  if (parsedNow === null) throw new Error(`invalid --now UTC ISO timestamp: ${nowIso}`);

  const dirs = options.receiptsDirs && options.receiptsDirs.length > 0
    ? options.receiptsDirs.map((d) => resolve(d))
    : [join(repo, 'docs', 'receipts'), join(repo, '.siso', 'receipts')];

  const byLoop: Record<OrganismLoopId, CandidateReceipt[]> = {
    knowledge_to_product: [],
    proof_to_trust: [],
    factory_to_autonomy: [],
    production_to_memory: [],
  };

  for (const dir of dirs) {
    for (const cand of readCandidatesFromDir(dir)) {
      byLoop[cand.loop].push(cand);
    }
  }

  const maxAgeMs = maxAgeHours * 3_600_000;
  const loops: Record<OrganismLoopId, LoopAssessment> = {
    knowledge_to_product: evaluateLoop(byLoop.knowledge_to_product, parsedNow.ms, maxAgeMs, maxAgeHours),
    proof_to_trust: evaluateLoop(byLoop.proof_to_trust, parsedNow.ms, maxAgeMs, maxAgeHours),
    factory_to_autonomy: evaluateLoop(byLoop.factory_to_autonomy, parsedNow.ms, maxAgeMs, maxAgeHours),
    production_to_memory: evaluateLoop(byLoop.production_to_memory, parsedNow.ms, maxAgeMs, maxAgeHours),
  };

  let closedLoops = 0;
  for (const id of ORGANISM_LOOPS) {
    if (loops[id].status === 'VERIFIED') closedLoops += 1;
  }

  return {
    schema: ORGANISM_STATUS_SCHEMA,
    ts: parsedNow.ts,
    max_age_hours: maxAgeHours,
    closedLoops,
    totalLoops: ORGANISM_LOOPS.length,
    ok: closedLoops === ORGANISM_LOOPS.length,
    loops,
  };
}

export function main(argv: readonly string[]): number {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        repo: { type: 'string' },
        'receipts-dir': { type: 'string', multiple: true },
        'max-age-hours': { type: 'string' },
        now: { type: 'string' },
        strict: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });

    if (values.help) {
      process.stdout.write(USAGE);
      return 0;
    }

    const maxAgeHours = values['max-age-hours'] !== undefined
      ? Number(values['max-age-hours'])
      : DEFAULT_MAX_AGE_HOURS;

    const report = checkOrganismLoops({
      ...(values.repo !== undefined ? { repo: values.repo } : {}),
      ...(values['receipts-dir'] !== undefined ? { receiptsDirs: values['receipts-dir'] } : {}),
      maxAgeHours,
      ...(values.now !== undefined ? { nowIso: values.now } : {}),
    });

    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (values.strict && !report.ok) return 1;
    return 0;
  } catch (err) {
    process.stderr.write(`siso organism-check: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
