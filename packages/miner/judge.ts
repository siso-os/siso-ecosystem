import type { KeyObject } from 'node:crypto';
import { verifyReceipt, type Commitment, type Measurement, type ReceiptBody } from './receipt.ts';
import { readSuite, type MetricRule, type SuiteManifest } from './suite.ts';

export interface Judgment {
  readonly verdict: 'KEEP' | 'PASS' | 'REVERT';
  readonly reason: string;
}

export interface Challenge {
  readonly suite: SuiteManifest | string;
  readonly publicKey: KeyObject;
  /** Trusted externally persisted witness, null only at genesis. Never derive it from the submitted ledger. */
  readonly expectedHead: string | null;
  readonly ledger: readonly unknown[];
  readonly revision: string;
  readonly candidate: unknown;
}

function checkScope(body: ReceiptBody, suite: Commitment, rules: readonly MetricRule[]): Map<string, Measurement> {
  const s = body.suite;
  if (s.digest !== suite.digest || s.id !== suite.id || s.version !== suite.version || s.caseCount !== suite.caseCount) {
    throw new Error('suite commitment mismatch');
  }
  const rows = new Map(body.metrics.map(m => [m.id, m]));
  if (rows.size !== rules.length) throw new Error('incomplete or extra metrics');
  for (const rule of rules) {
    const row = rows.get(rule.id);
    if (row?.unit !== rule.unit) throw new Error(`missing metric or wrong unit: ${rule.id}`);
    if (rule.partnerIds.some(id => !rows.get(id)?.passed)) throw new Error(`missing or failing partner: ${rule.id}`);
    if (!row.passed) throw new Error(`failed metric: ${rule.id}`);
  }
  return rows;
}

/** Stage every gain before changing replay state. No failed run can bank a partial improvement. */
function compare(rows: Map<string, Measurement>, rules: readonly MetricRule[], best: Map<string, number>): Judgment {
  const gains = new Map<string, number>();
  for (const rule of rules) {
    const value = rows.get(rule.id)?.value;
    if (value === undefined) throw new Error('missing measurement');
    const prior = best.get(rule.id) ?? rule.best;
    const loss = rule.direction === 'min' ? value - prior : prior - value;
    if (loss > rule.tolerance || (rule.kind === 'hard-zero' && value !== 0)) {
      return { verdict: 'REVERT', reason: `regression against best: ${rule.id}` };
    }
    if (loss < 0) gains.set(rule.id, value);
  }
  if (!gains.size) return { verdict: 'PASS', reason: 'no improvement over best' };
  for (const [id, value] of gains) best.set(id, value);
  return { verdict: 'KEEP', reason: 'improved ' + [...gains.keys()].toSorted().join(', ') };
}

/** One versioned suite per ledger. Authenticate every observation, including the pending one. */
export function judge(input: Challenge): Judgment {
  try {
    const { commitment: suite, rules } = readSuite(input.suite);
    const best = new Map<string, number>();
    const used = new Set<string>();
    let head: string | null = null;
    function event(raw: unknown): ReceiptBody {
      const { body, witness } = verifyReceipt(raw, input.publicKey);
      if (body.sequence !== used.size + 1 || body.previousHead !== head) throw new Error('broken sequence or previous head');
      if (used.has(body.nonce)) throw new Error('replayed nonce');
      used.add(body.nonce);
      head = witness;
      return body;
    }
    for (const raw of input.ledger) compare(checkScope(event(raw), suite, rules), rules, best);
    if (input.expectedHead !== head) throw new Error('ledger head mismatch');
    const candidate = event(input.candidate);
    if (candidate.revision !== input.revision) throw new Error('revision mismatch');
    return compare(checkScope(candidate, suite, rules), rules, best);
  } catch (error) {
    return { verdict: 'REVERT', reason: error instanceof Error ? error.message : 'invalid receipt' };
  }
}
