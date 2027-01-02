import { appendFileSync, closeSync, constants, openSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, parseJson, sha256 } from '../../contract/contract.api.ts';
import type { Spell } from './schema.ts';

type Channel = 'spell' | 'gq';
const INBOX = { spell: 'spell-observations.jsonl', gq: 'gq-echoes.jsonl' };
const DAY = 86_400_000;
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

// Keep evidence references only. Free-form worker output never becomes instructions or log content.
function evidence(raw: unknown) {
  if (!isRecord(raw)) return null;
  const trace = raw['trace_sha'], failure = raw['exitCode'], correction = raw['correctionSha256'], delta = raw['metricDelta'];
  if (digest(trace)) return { trace_sha: trace };
  if (typeof failure === 'number' && Number.isInteger(failure) && failure > 0 && failure <= 255) return { exitCode: failure };
  if (digest(correction)) return { correctionSha256: correction };
  if (typeof delta === 'number' && Number.isFinite(delta) && delta !== 0) return { metricDelta: delta };
  return null;
}

function ledger(root: string, name: string): string {
  const dir = join(root, '.siso');
  mkdirSync(dir, { recursive: true });
  if (!lstatSync(dir).isDirectory()) throw new Error('Invalid ledger directory');
  const file = join(dir, name);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error('Invalid ledger');
  return file;
}

function append(file: string, row: Record<string, unknown>): void {
  const flag = constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
  const fd = openSync(file, flag, 0o600);
  try { appendFileSync(fd, JSON.stringify(row) + '\n'); } finally { closeSync(fd); }
}

function rows(file: string, id: string) {
  if (!lstatSync(file, { throwIfNoEntry: false })) return [];
  return readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean).map(parseJson)
    .filter(row => isRecord(row) && row['id'] === id).filter(isRecord);
}

export function emitEcho(root: string, channel: Channel, id: string, raw: unknown): boolean {
  const valid = channel === 'gq' ? /^M?GQ-[A-Z0-9-]+$/ : /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const proof = evidence(raw);
  if (!valid.test(id) || !proof || !isRecord(raw)) return false;
  const severity = raw['severity'] === 'scar' ? 'scar' : 'normal';
  append(ledger(root, INBOX[channel]), { id, severity, ...proof });
  return true;
}

export function tombstone(root: string, id: string, candidate: string, reason: 'budget' | 'ablation' | 'tier-c'): void {
  append(ledger(root, 'spell-tombstones.jsonl'), { id, candidateSha256: sha256(candidate), reason });
}

export function evaluateSteward(root: string, subject: Spell | { question: string }, now: number,
  before: number, after: number, depth = 0, record = false) {
  const gq = 'question' in subject;
  const id = gq ? subject.question : subject.id;
  const inbox = rows(ledger(root, gq ? INBOX.gq : INBOX.spell), id).filter(evidence);
  const wakes = ledger(root, 'steward-wakes.jsonl');
  const last = rows(wakes, id).at(-1);
  const fresh = inbox.slice(Number(last?.['count'] ?? 0));
  const scar = fresh.some(row => row['severity'] === 'scar');
  const ready = !last || now - Number(last['at']) >= DAY;
  const wake = depth === 0 && (scar || (ready && fresh.length >= 3));
  const cap = gq ? 450 : subject.maxTokens;
  const conserved = Number.isSafeInteger(after) && after >= 0 && after <= Math.min(before, cap);
  const tierC = gq || subject.school === 'abjuration' ||
    /credential|prod(?:uction)?\b|security|legal|secret/i.test([id, subject.title, ...subject.triggers, subject.body].join(' '));
  const autoMerge = wake && conserved && !tierC && subject.policy === 'direct-on-green';
  if (wake && record) append(wakes, { id, at: now, count: inbox.length });
  return { id, echoes: fresh.length, wake, conserved, tierC, autoMerge };
}
