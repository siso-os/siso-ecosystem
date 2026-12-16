// WI-01 / WG-02 runtime copy, replay-key, bounded-admission, and heartbeat-freshness guards.
import { extractBareDomains, foldForMatching } from '../contract/contract.api.ts';
import { finding, report, type Finding, type GateReport } from './types.ts';

export interface CopyField {
  readonly field: string;
  readonly text: string;
  readonly public: boolean;
}

/** Folded word tokens; runs of single characters (`b a n n e d`, `b.a.n`) are joined so spacing cannot split a word. */
export function matchTokens(text: string): readonly string[] {
  const out: string[] = [];
  let run = '';
  for (const tok of foldForMatching(text).split(/[^\p{L}\p{N}]+/u).filter((t) => t !== '')) {
    if (tok.length === 1) run += tok;
    else {
      if (run !== '') out.push(run);
      run = '';
      out.push(tok);
    }
  }
  if (run !== '') out.push(run);
  return out;
}

function containsWords(hay: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0) return false;
  for (let i = 0; i + needle.length <= hay.length; i += 1) if (needle.every((w, j) => hay[i + j] === w)) return true;
  return false;
}

/**
 * WG02-R12 / WI01 separate-copy-from-routing: every public field passes the folded deny-list (whole words, so ordinary
 * prose with a short word stays usable) and names no bare domain outside `allowDomains`. Internal fields are skipped.
 */
export function checkPublicCopy(fields: readonly CopyField[], denyTerms: readonly string[], allowDomains: readonly string[] = []): GateReport {
  const gate = 'wi01-public-copy';
  const deny = denyTerms.map((t) => ({ term: t, words: matchTokens(t) }));
  const findings: Finding[] = [];
  for (const f of fields.filter((x) => x.public)) {
    const words = matchTokens(f.text);
    for (const d of deny) if (containsWords(words, d.words)) findings.push(finding(gate, 'denied-term', 'hard', f.field, `contains "${d.term}"`));
    for (const dom of extractBareDomains(f.text)) {
      if (!allowDomains.includes(dom)) findings.push(finding(gate, 'bare-domain', 'hard', f.field, `names ${dom} in public copy`));
    }
  }
  return report(gate, findings, { fields: fields.length });
}

/** WG02-R5: an idempotency key is namespaced by source; length-prefixed so no source/receipt pair can collide. */
export function scopedReplayKey(source: string, receipt: string): string {
  const s = foldForMatching(source);
  return `${s.length}:${s}|${receipt}`;
}

export type Admission = { readonly verdict: 'credit'; readonly amount: number } | { readonly verdict: 'quarantine' | 'reject'; readonly reason: string };

/** WG02-R9 / WI01 bounded-event-admission: integer amount in source units, positive, at most the source's ceiling. */
export function admitEventAmount(amount: unknown, source: string, ceilings: Readonly<Record<string, number>>): Admission {
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) return { verdict: 'reject', reason: `not a safe integer (${typeof amount})` };
  if (amount <= 0) return { verdict: 'reject', reason: 'amount must be positive' };
  const ceiling = Object.hasOwn(ceilings, source) ? ceilings[source] : undefined;
  if (ceiling === undefined) return { verdict: 'quarantine', reason: `no ceiling for source ${source}` };
  if (amount > ceiling) return { verdict: 'quarantine', reason: `amount ${amount} above ceiling ${ceiling}` };
  return { verdict: 'credit', amount };
}

/** WG02-R10 / WI01 heartbeat-freshness: a gauge is known only while `now - lastSeen < ttl`; a future lastSeen is unknown. */
export function gaugeIsFresh(lastSeenMs: number, nowMs: number, ttlMs: number, maxFutureSkewMs: number): boolean {
  if (![lastSeenMs, nowMs, ttlMs, maxFutureSkewMs].every(Number.isFinite) || ttlMs <= 0) return false;
  if (lastSeenMs > nowMs + maxFutureSkewMs) return false;
  return nowMs - lastSeenMs < ttlMs;
}
