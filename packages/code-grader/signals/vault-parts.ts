// Readers for vault documents: a FLOW-MAP.json step DAG, and path -> sha256 entries in a lock-style JSON file.
import { cyclesOf, isRecord } from '../kit/index.ts';

const HEX64 = /^[0-9a-f]{64}$/;
const DEP_KEYS = ['after', 'deps', 'dependsOn', 'needs', 'requires'];

interface FlowScore { readonly steps: number; readonly passed: number; readonly cycles: number }

function records(v: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const queue: unknown[] = [v];
  for (let i = 0; i < queue.length && i < 20_000; i += 1) {
    const cur = queue[i];
    if (Array.isArray(cur)) queue.push(...cur);
    else if (isRecord(cur)) {
      out.push(cur);
      queue.push(...Object.values(cur).filter((x) => typeof x === 'object' && x !== null));
    }
  }
  return out;
}

function stepPassed(r: Record<string, unknown>): boolean {
  for (const k of ['pass', 'passed', 'ok', 'green']) if (typeof r[k] === 'boolean') return r[k] === true;
  for (const k of ['status', 'result', 'verdict']) {
    const v = r[k];
    if (typeof v === 'string') return /^(?:pass|passed|green|ok|success)$/i.test(v);
  }
  return false;
}

function stepId(r: Record<string, unknown>): string | null {
  const id = r['stepId'] ?? r['id'];
  return typeof id === 'string' ? id : null;
}

const RESULT_KEYS = ['pass', 'passed', 'ok', 'green', 'status', 'result', 'verdict'];

/** Step id -> passed, from any result-bearing records (a flow-results receipt). */
export function stepResults(data: unknown): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const r of records(data)) {
    const id = stepId(r);
    if (id !== null && RESULT_KEYS.some((k) => k in r)) out.set(id, stepPassed(r));
  }
  return out;
}

/** Steps: records with a `stepId` (or an `id` beside a result or dependency key); edges from after/deps/dependsOn/needs/requires. */
export function flowScore(data: unknown, results: ReadonlyMap<string, boolean>): FlowScore {
  const steps = records(data).filter((r) => typeof r['stepId'] === 'string' || (typeof r['id'] === 'string' && [...RESULT_KEYS, ...DEP_KEYS].some((k) =>
    k in r)));
  const deps = new Map<string, string[]>();
  for (const s of steps) {
    const after = DEP_KEYS.flatMap((k) => {
      const v = s[k];
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : [];
    });
    deps.set(stepId(s) ?? '', after);
  }
  const ids = [...deps.keys()].toSorted();
  const cycles = cyclesOf(ids, (id) => (deps.get(id) ?? []).filter((d) => deps.has(d))).length;
  const selfLoops = ids.filter((id) => (deps.get(id) ?? []).includes(id)).length;
  const passed = steps.filter((r) => (RESULT_KEYS.some((k) => k in r) ? stepPassed(r) : results.get(stepId(r) ?? '') === true)).length;
  return { steps: steps.length, passed, cycles: cycles + selfLoops };
}

interface HashEntry { readonly path: string; readonly hash: string }

/** `{ "some/path.ts": "<sha256>" }` maps and `{ path|file, sha256|hash }` records, at any depth. */
export function hashEntries(data: unknown): HashEntry[] {
  const out: HashEntry[] = [];
  for (const r of records(data)) {
    const p = r['path'] ?? r['file'];
    const h = r['sha256'] ?? r['hash'];
    if (typeof p === 'string' && typeof h === 'string' && HEX64.test(h)) out.push({ path: p, hash: h });
    for (const [k, v] of Object.entries(r)) if (typeof v === 'string' && HEX64.test(v) && /[/.]/.test(k) && !k.startsWith('.')) out.push({ path: k, hash: v });
  }
  return out.filter((e) => !e.path.startsWith('/') && !e.path.includes('..')).toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
