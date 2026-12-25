// handoff-check: deterministic checks for agent-to-agent handover packets (S19-047, S19-020).
// Ensures the owner's request is carried verbatim alongside proof, next step, failed attempts and unchecked gaps.
// Pure: no I/O, no clock, no randomness.

export interface HandoffPacket {
  readonly ownerRequest: string;
  readonly ownerRequestVerbatim: boolean;
  readonly status: 'done' | 'in-progress' | 'blocked';
  readonly provenDone: readonly string[];
  readonly nextStep: string;
  readonly failedAttempts: readonly string[];
  readonly unchecked: readonly string[];
}

export interface HandoffFinding {
  readonly rule: 'missing-owner-request' | 'paraphrased-owner-request' | 'missing-next-step' | 'done-without-proof' | 'done-with-unchecked';
  readonly message: string;
  readonly fix: string;
}

/** Validates that a handover packet preserves the owner's verbatim ask and cleanly separates proven, failed and unchecked work. */
export function checkHandoff(packet: HandoffPacket): HandoffFinding[] {
  const findings: HandoffFinding[] = [];
  if (packet.ownerRequest.trim() === '') {
    findings.push({
      rule: 'missing-owner-request',
      message: 'handover omits the owner request',
      fix: 'Copy the owner request verbatim into ownerRequest before summarizing anything else.',
    });
  } else if (!packet.ownerRequestVerbatim) {
    findings.push({
      rule: 'paraphrased-owner-request',
      message: 'ownerRequest is paraphrased instead of verbatim (wishes are lost on handover)',
      fix: 'Copy the exact owner message word for word and set ownerRequestVerbatim: true.',
    });
  }
  if (packet.status !== 'done' && packet.nextStep.trim() === '') {
    findings.push({
      rule: 'missing-next-step',
      message: `status is "${packet.status}" with no nextStep`,
      fix: 'Name the single next concrete step so the next worker does not repeat finished work.',
    });
  }
  if (packet.status === 'done' && packet.provenDone.length === 0) {
    findings.push({
      rule: 'done-without-proof',
      message: 'status is "done" with no provenDone entries',
      fix: 'List the exact verified checks or receipts under provenDone.',
    });
  }
  if (packet.status === 'done' && packet.unchecked.length > 0) {
    findings.push({
      rule: 'done-with-unchecked',
      message: `status is "done" while ${String(packet.unchecked.length)} item(s) remain unchecked`,
      fix: 'Either verify the unchecked items or set status to "in-progress" / "blocked" so nothing reads as checked.',
    });
  }
  return findings;
}
