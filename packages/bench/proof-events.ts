// SPDX-License-Identifier: MIT
// Normalized traces are ordered JSON arrays or JSONL. References are 1-based event numbers,
// never argv, paths from the environment, cache keys or the contents of a proof.
import { parseJson } from '../contract/contract.api.ts';
import { expect, rows } from './actions-timing/snapshot.ts';

type Row = Record<string, unknown>;
export interface Finding {
  id: 'ACTIONS_WAIT_COMPUTE' | 'SINGLE_BOX_CONTENTION' | 'MISSING_TEST_CAS' | 'DUPLICATE_STATIC_SCAN' | 'NODE22_STRIP_CACHE_MISSING';
  confidence: 'candidate' | 'confirmed';
  evidence: readonly (readonly number[])[];
  savings_seconds: { lower: number; upper: number | null };
}

export function finding(id: Finding['id'], evidence: Finding['evidence'], upper: number | null, candidate = false): Finding {
  return { id, confidence: candidate ? 'candidate' : 'confirmed', evidence, savings_seconds: { lower: 0, upper } };
}

function words(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}
function digest(value: unknown): boolean {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function parseEvents(text: string): Row[] {
  const input = text.trim();
  const events = rows(input.startsWith('[') ? parseJson(input) : input.split(/\r?\n/).filter(Boolean).map(parseJson));
  for (const e of events) {
    const kind = e['kind'], duration = e['duration_ms'];
    expect(kind === 'test' || kind === 'scan' || kind === 'worker' || kind === 'write', 'unknown proof event kind');
    expect(duration === undefined || (typeof duration === 'number' && Number.isFinite(duration) && duration >= 0), 'bad duration');
    if (kind === 'test' || kind === 'scan') {
      expect(words(e['argv']) && typeof e['binary'] === 'string' && typeof e['success'] === 'boolean', 'invalid command event');
    }
    if (kind === 'worker') {
      expect(Number.isSafeInteger(e['node_major']) && words(e['sources']) && Number.isSafeInteger(e['pid']), 'invalid worker');
    }
  }
  return events;
}

export function cachedCommand(command: string, supported: boolean, traced: boolean): boolean {
  return (supported && /(?:^|\s)--test-cas(?:\s|$)/.test(command))
    || (/\bsiso-test\b/.test(command) && !/--mode[= ]cold\b/.test(command))
    || (traced && /\bci-run\b.*--cache-dir[= ]\S/.test(command));
}

function complete(e: Row, fields: string[]): boolean {
  return fields.every((k) => typeof e[k] === 'string' && e[k].length);
}

function cacheCovered(e: Row): boolean {
  const args = e['argv'];
  const cmd = [e['binary'], ...(words(args) ? args : [])].join(' ');
  return cachedCommand(cmd, e['cas_supported'] === true, e['traced'] === true)
    || complete(e, ['proof_id']) || e['manifest_verified'] === true;
}

function testKey(e: Row): string | null {
  const miss = e['cache'] === 'recoverable_miss';
  if (e['cache'] !== 'no_lookup' && e['cache'] !== 'disabled' && !miss) return null;
  if (!miss && cacheCovered(e)) return null;
  if (!digest(e['input_digest']) || !digest(e['env_digest']) || e['complete'] !== true) return null;
  return JSON.stringify([e['binary'], e['argv'], e['cwd'], e['version'], e['purpose'], e['input_digest'], e['env_digest']]);
}

function scanKey(e: Row, generation: number): string | null {
  const fields = ['scope', 'binary', 'version', 'cwd', 'config', 'rules', 'output', 'purpose'];
  if (!complete(e, fields) || !words(e['paths']) || !digest(e['env_digest']) || e['independent'] === true) return null;
  return JSON.stringify([generation, fields.map((k) => e[k]), e['argv'], e['paths'], e['env_digest'], e['input_digest']]);
}

function uncovered(e: Row): boolean {
  if (e['node_major'] !== 22 || e['fresh'] !== true || e['strip'] !== true || e['transpiled'] === true) return false;
  const inherited = e['env_reset'] !== true;
  const preload = e['preload'] === true || (inherited && e['inherited_preload'] === true);
  const cache = e['compile_cache'] === true || (inherited && e['inherited_cache'] === true);
  return !preload && !(cache && e['shared'] === true && e['writable'] === true);
}

function workerFindings(events: readonly Row[]) {
  const sources = new Map<string, Map<unknown, number>>();
  for (const [index, e] of events.entries()) {
    const paths = e['sources'];
    if (e['kind'] !== 'worker' || !uncovered(e) || !words(paths)) continue;
    for (const path of paths) {
      if (!/\.[mc]?ts$/.test(path)) continue;
      const key = JSON.stringify([e['scope'], path]);
      const pids = sources.get(key) ?? new Map<unknown, number>();
      pids.set(e['pid'], index + 1);
      sources.set(key, pids);
    }
  }
  const refs = new Set<number>();
  for (const pids of sources.values()) if (pids.size >= 2) for (const n of pids.values()) refs.add(n);
  return refs.size ? [finding('NODE22_STRIP_CACHE_MISSING', [...refs].map((i) => [i]), null)] : [];
}

export function proofFindings(events: readonly Row[]): Finding[] {
  const seen = new Map<string, number>(), results: Finding[] = [];
  let generation = 0;
  for (const [index, e] of events.entries()) {
    if (e['kind'] === 'write') generation++;
    if (e['success'] !== true || e['fresh'] === true || e['flaky'] === true ||
      /^(fresh|flaky|mutation[-_]baseline|certification)$/.test(String(e['purpose']))) continue;
    const test = e['kind'] === 'test';
    if (test && e['cache'] === undefined && !cacheCovered(e)) {
      results.push(finding('MISSING_TEST_CAS', [[index + 1]], null, true));
      continue;
    }
    const key = test ? testKey(e) : e['kind'] === 'scan' ? scanKey(e, generation) : null;
    if (key === null) continue;
    const previous = seen.get(key);
    const duration = e['duration_ms'];
    if (previous !== undefined) {
      results.push(finding(test ? 'MISSING_TEST_CAS' : 'DUPLICATE_STATIC_SCAN', [[previous], [index + 1]],
        typeof duration === 'number' ? duration / 1000 : null));
    }
    seen.set(key, index + 1);
  }
  return [...results, ...workerFindings(events)];
}
