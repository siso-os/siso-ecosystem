/** The plan is trusted. Verdicts come from receipt verifiers, never from an override. */
export interface GateVerdict {
  readonly gateId: string;
  readonly status: 'PASS' | 'FAIL' | 'VOID';
  readonly verified: boolean;
  readonly receiptId: string;
}

export interface Invariant {
  readonly id: string;
  readonly gateId: string;
  /** A pure predicate over the candidate and its verified gate result. */
  readonly test: (gate: GateVerdict) => boolean;
}

export interface VerificationInput {
  readonly verdicts: readonly GateVerdict[];
  readonly override?: never;
}

export interface VerificationProof {
  readonly verdict: 'ACCEPT' | 'REJECT';
  readonly failingInvariantIds: readonly string[];
}

export function proof(failures: readonly string[]): VerificationProof {
  const failingInvariantIds = [...new Set(failures)].toSorted();
  return { verdict: failingInvariantIds.length === 0 ? 'ACCEPT' : 'REJECT', failingInvariantIds };
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/.test(value) && value.toUpperCase() !== 'VOID';
}

function satisfied(rule: Invariant, gate: GateVerdict): boolean {
  if (gate.status !== 'PASS' || gate.verified !== true || !validId(gate.receiptId) || Object.hasOwn(gate, 'override')) return false;
  try {
    return rule.test(gate) === true;
  } catch {
    return false;
  }
}

/** Each rule names a required gate. Missing or ambiguous evidence fails every rule relying on it. */
export function solveVerification(plan: readonly Invariant[], input: VerificationInput): VerificationProof {
  if (!Array.isArray(plan) || plan.length === 0) return proof(['plan']);
  const failures: string[] = [];
  const gates = new Map<string, GateVerdict | null>();
  if (!Array.isArray(input?.verdicts)) failures.push('verdicts');
  if (input && Object.hasOwn(input, 'override')) failures.push('override');
  for (const gate of Array.isArray(input?.verdicts) ? input.verdicts : []) {
    if (!validId(gate?.gateId)) failures.push('verdicts');
    else gates.set(gate.gateId, gates.has(gate.gateId) ? null : gate);
  }

  const ids = new Set<string>();
  const required = new Set<string>();
  for (const rule of plan) {
    if (!validId(rule?.id) || !validId(rule.gateId)) {
      failures.push('plan');
      continue;
    }
    const gate = gates.get(rule.gateId);
    if (ids.has(rule.id) || !gate || !satisfied(rule, gate)) failures.push(rule.id);
    ids.add(rule.id);
    required.add(rule.gateId);
  }
  for (const name of gates.keys()) if (!required.has(name)) failures.push('unexpected.' + name);
  return proof(failures);
}
