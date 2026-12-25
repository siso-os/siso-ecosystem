// Clean-baseline deduplication and same-tree baseline cache for siso-ach-mutate.
// Every key is strictly scoped to (kind, canonicalCommand, treeDigest, envDigest, utcDay):
//   - NEVER reused across any edit to the repo (treeDigest = full treeSha).
//   - NEVER persists a failing (red) baseline; a planted clean-baseline failure always breaks immediately.
//   - Within a single batch, identical clean-baseline requests coalesce via singleflight deduplication.
import { readFileSync } from 'node:fs';
import { isRecord, parseJson, sha256 } from '../../contract/contract.api.ts';

export const BASELINE_CACHE_SCHEMA = 'siso.ach-baseline/1';

export type BaselineKind = 'baseline' | 'pattern-green';

export interface EnvDigestInputs {
  readonly nodeVersion: string;
  readonly arch: string;
  readonly platform: string;
  readonly runnerSha: string;
  readonly envKey: readonly string[];
  readonly mode: string;
  readonly killPattern: string | null;
}

export interface CachedBaseline {
  readonly schema: typeof BASELINE_CACHE_SCHEMA;
  readonly green: true;
  readonly tests: number | null;
  readonly durationMs: number;
}

/** Canonicalizes whitespace in a test command so equivalent commands deduplicate within a batch. */
export const normalizeBaselineCommand = (cmd: string): string => cmd.trim().replace(/\s+/g, ' ');

/** Stable digest of runtime, runner code, and relevant environment variables. */
export function buildEnvDigest(input: EnvDigestInputs): string {
  return sha256(JSON.stringify([
    input.nodeVersion,
    input.arch,
    input.platform,
    input.runnerSha,
    input.envKey,
    input.mode,
    input.killPattern,
  ]));
}

/** Content-addressed key for a clean-baseline run: strictly bound to command, tree, env, and UTC day. */
export function baselineKey(
  kind: BaselineKind,
  cmd: string,
  treeDigest: string,
  envDigest: string,
  utcDay: string,
): string {
  return sha256(JSON.stringify([
    BASELINE_CACHE_SCHEMA,
    kind,
    normalizeBaselineCommand(cmd),
    treeDigest,
    envDigest,
    utcDay,
  ]));
}

/** Reads a persisted clean-baseline cache entry. Missing, malformed, or non-green entries always miss (fail closed). */
export function readCachedBaseline(file: string): CachedBaseline | null {
  try {
    const raw: unknown = parseJson(readFileSync(file, 'utf8'));
    if (!isRecord(raw)) return null;
    if (raw['schema'] !== BASELINE_CACHE_SCHEMA || raw['green'] !== true) return null;
    const tests = raw['tests'];
    const durationMs = raw['durationMs'];
    if (tests !== null && (typeof tests !== 'number' || !Number.isInteger(tests) || tests < 1)) return null;
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return null;
    return { schema: BASELINE_CACHE_SCHEMA, green: true, tests, durationMs };
  } catch {
    return null;
  }
}

/** Serializes a verified green clean-baseline record for atomic persistence after tree re-verification. */
export function serializeCachedBaseline(entry: { readonly tests: number | null; readonly durationMs: number }): string {
  const doc: CachedBaseline = {
    schema: BASELINE_CACHE_SCHEMA,
    green: true,
    tests: entry.tests,
    durationMs: Math.max(0, Math.round(entry.durationMs)),
  };
  return `${JSON.stringify(doc)}\n`;
}

/** Singleflight in-batch deduplicator keyed strictly by (kind, canonicalCommand, treeDigest, envDigest, utcDay). */
export class BaselineDeduper<T> {
  readonly #inflight = new Map<string, Promise<T>>();
  #executed = 0;
  #deduped = 0;

  run(key: string, execute: () => Promise<T>): Promise<T> {
    const existing = this.#inflight.get(key);
    if (existing !== undefined) {
      this.#deduped++;
      return existing;
    }
    this.#executed++;
    const promise = execute();
    this.#inflight.set(key, promise);
    return promise;
  }

  stats(): { readonly executed: number; readonly deduped: number } {
    return { executed: this.#executed, deduped: this.#deduped };
  }
}
