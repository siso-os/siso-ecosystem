// Deterministic Support SLA and Meeting/Call Governance gate for comms-gate.
// Pure: zero wall clock, zero randomness, zero I/O. Fails closed on SLA breaches, silent orphaned tickets,
// priority misrouting, unescalated reopen loops, missing recording/transcript consent proof, raw TTL leaks,
// and dropped or overdue post-meeting action items.
import { err, ok, type Parsed } from '../contract/index.ts';
import { isRecord } from '../contract/contract.api.ts';
import { finding } from './finding.ts';
import type { Finding } from './finding.ts';

export const COMMS_SUPPORT_MEETING_SCHEMA = 'siso.comms-support-meeting/1' as const;

export type SupportPriority = 'p0' | 'p1' | 'p2' | 'p3';
export type SupportTicketStatus = 'open' | 'in_progress' | 'waiting_customer' | 'resolved' | 'closed';
export type SupportQueueTier = 'incident' | 'urgent' | 'standard' | 'backlog';

export interface SupportTicket {
  readonly id: string;
  readonly priority: SupportPriority;
  readonly status: SupportTicketStatus;
  readonly createdAt: string;
  readonly firstRespondedAt?: string;
  readonly lastUpdatedAt?: string;
  readonly resolvedAt?: string;
  readonly ownerId?: string;
  readonly queueTier?: SupportQueueTier;
  readonly impactTags?: readonly string[];
  readonly reopenCount: number;
  readonly rootCauseEscalated?: boolean;
  readonly rootCauseTicketId?: string;
}

export interface SupportSlaInput {
  readonly evaluatedAt: string;
  readonly tickets: readonly SupportTicket[];
}

export interface SupportSlaPolicy {
  readonly firstResponseSlaMinutes?: Readonly<Partial<Record<SupportPriority, number>>>;
  readonly resolutionSlaMinutes?: Readonly<Partial<Record<SupportPriority, number>>>;
  readonly orphanNoOwnerMinutes?: Readonly<Partial<Record<SupportPriority, number>>>;
  readonly staleUpdateEscalationMinutes?: Readonly<Partial<Record<SupportPriority, number>>>;
  readonly reopenLoopThreshold?: number;
  readonly criticalImpactTags?: readonly string[];
}

export interface SupportSlaMetrics {
  readonly ticketsEvaluated: number;
  readonly activeTickets: number;
  readonly firstResponseBreaches: number;
  readonly resolutionBreaches: number;
  readonly orphanedTickets: number;
  readonly priorityMisroutes: number;
  readonly reopenLoops: number;
}

export interface SupportSlaReport {
  readonly schema: typeof COMMS_SUPPORT_MEETING_SCHEMA;
  readonly kind: 'support';
  readonly ok: boolean;
  readonly evaluatedAt: string;
  readonly metrics: SupportSlaMetrics;
  readonly findings: readonly Finding[];
}

export type ConsentJurisdiction = 'all-party' | 'one-party' | 'gdpr-eu' | 'unknown';
export type MeetingStatus = 'scheduled' | 'in_progress' | 'completed' | 'cancelled';
export type ActionItemStatus = 'open' | 'in_progress' | 'done' | 'dropped';

export interface MeetingParticipantConsent {
  readonly participantId: string;
  readonly partyType?: 'host' | 'internal' | 'external' | 'guest';
  readonly consented: boolean;
  readonly consentedAt?: string;
  readonly consentProofId?: string;
}

export interface MeetingRecordingSpec {
  readonly recordingId: string;
  readonly startedAt: string;
  readonly retentionDays?: number;
  readonly expiresAt?: string;
  readonly rawRetained: boolean;
}

export interface MeetingActionItem {
  readonly id: string;
  readonly summary: string;
  readonly ownerId?: string;
  readonly dueAt?: string;
  readonly linkedTicketId?: string;
  readonly receiptId?: string;
  readonly status: ActionItemStatus;
}

export interface MeetingRecord {
  readonly id: string;
  readonly status: MeetingStatus;
  readonly jurisdiction?: ConsentJurisdiction;
  readonly recorded: boolean;
  readonly transcribed: boolean;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly transcriptGeneratedAt?: string;
  readonly participants: readonly MeetingParticipantConsent[];
  readonly recording?: MeetingRecordingSpec;
  readonly actionItems: readonly MeetingActionItem[];
  readonly expectedActionItemCount?: number;
}

export interface MeetingGovernanceInput {
  readonly evaluatedAt: string;
  readonly meetings: readonly MeetingRecord[];
}

export interface MeetingGovernancePolicy {
  /** Maximum retention TTL in days for raw call/meeting recordings. Default 30. */
  readonly maxRawRecordingRetentionDays?: number;
  /** Grace window in minutes after action item dueAt before flagging overdue. Default 0. */
  readonly actionOverdueGraceMinutes?: number;
  /** Allow one-party consent when jurisdiction is explicitly 'one-party'. Default true. */
  readonly allowOnePartyJurisdiction?: boolean;
}

export interface MeetingGovernanceMetrics {
  readonly meetingsEvaluated: number;
  readonly recordedOrTranscribedMeetings: number;
  readonly consentViolations: number;
  readonly retentionViolations: number;
  readonly actionItemsEvaluated: number;
  readonly actionItemViolations: number;
}

export interface MeetingGovernanceReport {
  readonly schema: typeof COMMS_SUPPORT_MEETING_SCHEMA;
  readonly kind: 'meetings';
  readonly ok: boolean;
  readonly evaluatedAt: string;
  readonly metrics: MeetingGovernanceMetrics;
  readonly findings: readonly Finding[];
}

export const DEFAULT_SUPPORT_SLA_POLICY: Readonly<{
  firstResponseSlaMinutes: Readonly<Record<SupportPriority, number>>;
  resolutionSlaMinutes: Readonly<Record<SupportPriority, number>>;
  orphanNoOwnerMinutes: Readonly<Record<SupportPriority, number>>;
  staleUpdateEscalationMinutes: Readonly<Record<SupportPriority, number>>;
  reopenLoopThreshold: number;
  criticalImpactTags: readonly string[];
}> = {
  firstResponseSlaMinutes: { p0: 15, p1: 60, p2: 240, p3: 1_440 },
  resolutionSlaMinutes: { p0: 240, p1: 1_440, p2: 4_320, p3: 10_080 },
  orphanNoOwnerMinutes: { p0: 5, p1: 30, p2: 120, p3: 480 },
  staleUpdateEscalationMinutes: { p0: 30, p1: 240, p2: 1_440, p3: 4_320 },
  reopenLoopThreshold: 3,
  criticalImpactTags: ['outage', 'security', 'data-loss', 'payment-down'],
};

export const DEFAULT_MEETING_GOVERNANCE_POLICY: Required<MeetingGovernancePolicy> = {
  maxRawRecordingRetentionDays: 30,
  actionOverdueGraceMinutes: 0,
  allowOnePartyJurisdiction: true,
};

const VALID_PRIORITIES: ReadonlySet<SupportPriority> = new Set(['p0', 'p1', 'p2', 'p3']);
const VALID_TICKET_STATUSES: ReadonlySet<SupportTicketStatus> = new Set([
  'open',
  'in_progress',
  'waiting_customer',
  'resolved',
  'closed',
]);
const VALID_QUEUE_TIERS: ReadonlySet<SupportQueueTier> = new Set(['incident', 'urgent', 'standard', 'backlog']);
const VALID_JURISDICTIONS: ReadonlySet<ConsentJurisdiction> = new Set(['all-party', 'one-party', 'gdpr-eu', 'unknown']);
const VALID_MEETING_STATUSES: ReadonlySet<MeetingStatus> = new Set(['scheduled', 'in_progress', 'completed', 'cancelled']);
const VALID_ACTION_STATUSES: ReadonlySet<ActionItemStatus> = new Set(['open', 'in_progress', 'done', 'dropped']);
const VALID_PARTY_TYPES: ReadonlySet<'host' | 'internal' | 'external' | 'guest'> = new Set([
  'host',
  'internal',
  'external',
  'guest',
]);

const MS_PER_MIN = 60_000;
const MS_PER_DAY = 86_400_000;

function parseIsoMs(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isActiveTicket(status: SupportTicketStatus): boolean {
  return status === 'open' || status === 'in_progress' || status === 'waiting_customer';
}

/** Deterministic Support SLA evaluator: first-response, resolution, orphans, priority misrouting, and reopen loops. */
export function evaluateSupportSla(
  input: SupportSlaInput,
  policyOverrides: SupportSlaPolicy = {},
): SupportSlaReport {
  const firstResponseSla: Record<SupportPriority, number> = {
    ...DEFAULT_SUPPORT_SLA_POLICY.firstResponseSlaMinutes,
    ...policyOverrides.firstResponseSlaMinutes,
  };
  const resolutionSla: Record<SupportPriority, number> = {
    ...DEFAULT_SUPPORT_SLA_POLICY.resolutionSlaMinutes,
    ...policyOverrides.resolutionSlaMinutes,
  };
  const orphanNoOwner: Record<SupportPriority, number> = {
    ...DEFAULT_SUPPORT_SLA_POLICY.orphanNoOwnerMinutes,
    ...policyOverrides.orphanNoOwnerMinutes,
  };
  const staleUpdateSla: Record<SupportPriority, number> = {
    ...DEFAULT_SUPPORT_SLA_POLICY.staleUpdateEscalationMinutes,
    ...policyOverrides.staleUpdateEscalationMinutes,
  };
  const reopenThreshold = policyOverrides.reopenLoopThreshold ?? DEFAULT_SUPPORT_SLA_POLICY.reopenLoopThreshold;
  const criticalTags = new Set(
    (policyOverrides.criticalImpactTags ?? DEFAULT_SUPPORT_SLA_POLICY.criticalImpactTags).map((t) => t.toLowerCase()),
  );

  const findings: Finding[] = [];
  const evalMs = parseIsoMs(input.evaluatedAt);
  if (evalMs === null) {
    findings.push(
      finding(
        'comms/support-invalid-timestamp',
        'evaluatedAt',
        `Invalid evaluatedAt timestamp "${input.evaluatedAt}".`,
        'Provide a valid ISO-8601 UTC timestamp for evaluatedAt.',
      ),
    );
  }

  let activeTickets = 0;
  let firstResponseBreaches = 0;
  let resolutionBreaches = 0;
  let orphanedTickets = 0;
  let priorityMisroutes = 0;
  let reopenLoops = 0;

  const seenIds = new Set<string>();
  for (const ticket of input.tickets) {
    const at = `tickets.${ticket.id}`;
    if (seenIds.has(ticket.id)) {
      findings.push(
        finding(
          'comms/support-duplicate-ticket-id',
          at,
          `Duplicate support ticket id "${ticket.id}" in queue snapshot.`,
          'Deduplicate support queue export so every ticket id appears once.',
        ),
      );
    }
    seenIds.add(ticket.id);

    const active = isActiveTicket(ticket.status);
    if (active) activeTickets += 1;

    const createdMs = parseIsoMs(ticket.createdAt);
    if (createdMs === null) {
      findings.push(
        finding(
          'comms/support-invalid-timestamp',
          `${at}.createdAt`,
          `Ticket "${ticket.id}" has invalid createdAt timestamp "${ticket.createdAt}".`,
          'Emit a valid ISO-8601 UTC createdAt timestamp.',
        ),
      );
      continue;
    }

    const firstRespMs = ticket.firstRespondedAt === undefined ? null : parseIsoMs(ticket.firstRespondedAt);
    if (ticket.firstRespondedAt !== undefined && (firstRespMs === null || firstRespMs < createdMs)) {
      findings.push(
        finding(
          'comms/support-invalid-timestamp',
          `${at}.firstRespondedAt`,
          `Ticket "${ticket.id}" has invalid or pre-creation firstRespondedAt "${ticket.firstRespondedAt}".`,
          'Ensure firstRespondedAt is a valid ISO timestamp >= createdAt.',
        ),
      );
    }

    const resolvedMs = ticket.resolvedAt === undefined ? null : parseIsoMs(ticket.resolvedAt);
    if (ticket.resolvedAt !== undefined && (resolvedMs === null || resolvedMs < createdMs)) {
      findings.push(
        finding(
          'comms/support-invalid-timestamp',
          `${at}.resolvedAt`,
          `Ticket "${ticket.id}" has invalid or pre-creation resolvedAt "${ticket.resolvedAt}".`,
          'Ensure resolvedAt is a valid ISO timestamp >= createdAt.',
        ),
      );
    }

    const updatedMs = ticket.lastUpdatedAt === undefined ? null : parseIsoMs(ticket.lastUpdatedAt);
    if (ticket.lastUpdatedAt !== undefined && (updatedMs === null || updatedMs < createdMs)) {
      findings.push(
        finding(
          'comms/support-invalid-timestamp',
          `${at}.lastUpdatedAt`,
          `Ticket "${ticket.id}" has invalid or pre-creation lastUpdatedAt "${ticket.lastUpdatedAt}".`,
          'Ensure lastUpdatedAt is a valid ISO timestamp >= createdAt.',
        ),
      );
    }

    // 1. First-response SLA
    const frLimit = firstResponseSla[ticket.priority];
    if (firstRespMs !== null) {
      const frElapsedMin = (firstRespMs - createdMs) / MS_PER_MIN;
      if (frElapsedMin > frLimit) {
        firstResponseBreaches += 1;
        findings.push(
          finding(
            'comms/support-first-response-sla-breach',
            at,
            `Ticket "${ticket.id}" (${ticket.priority}) first response took ${Math.round(frElapsedMin)}m (SLA ${frLimit}m).`,
            `Page on-call / escalate ${ticket.priority} queue to meet the ${frLimit}m first-response SLA.`,
          ),
        );
      }
    } else if (evalMs !== null) {
      const openAgeMin = (evalMs - createdMs) / MS_PER_MIN;
      if (openAgeMin > frLimit) {
        firstResponseBreaches += 1;
        findings.push(
          finding(
            'comms/support-first-response-sla-breach',
            at,
            `Ticket "${ticket.id}" (${ticket.priority}) has no first response after ${Math.round(openAgeMin)}m (SLA ${frLimit}m).`,
            'Assign an owner and send an immediate first response with triage status.',
          ),
        );
      }
    }

    // 2. Resolution SLA
    const resLimit = resolutionSla[ticket.priority];
    if (resolvedMs !== null) {
      const resElapsedMin = (resolvedMs - createdMs) / MS_PER_MIN;
      if (resElapsedMin > resLimit) {
        resolutionBreaches += 1;
        findings.push(
          finding(
            'comms/support-resolution-sla-breach',
            at,
            `Ticket "${ticket.id}" (${ticket.priority}) resolved in ${Math.round(resElapsedMin)}m (SLA ${resLimit}m).`,
            'Review bottleneck and tighten escalation before resolution SLA expires.',
          ),
        );
      }
    } else if ((ticket.status === 'open' || ticket.status === 'in_progress') && evalMs !== null) {
      const ageMin = (evalMs - createdMs) / MS_PER_MIN;
      if (ageMin > resLimit) {
        resolutionBreaches += 1;
        findings.push(
          finding(
            'comms/support-resolution-sla-breach',
            at,
            `Active ticket "${ticket.id}" (${ticket.priority}) exceeded resolution SLA (${Math.round(ageMin)}m > ${resLimit}m).`,
            'Escalate unresolved ticket to incident commander or engineering owner.',
          ),
        );
      }
    }

    // 3. Silent orphaned tickets (no owner or stale without update past escalation threshold)
    let isOrphan = false;
    if (active && evalMs !== null) {
      const ageMin = (evalMs - createdMs) / MS_PER_MIN;
      const hasOwner = isNonEmpty(ticket.ownerId);
      const ownerGrace = orphanNoOwner[ticket.priority];
      if (!hasOwner && (ageMin > ownerGrace || ticket.status === 'in_progress')) {
        isOrphan = true;
        findings.push(
          finding(
            'comms/support-orphan-no-owner',
            at,
            `Active ticket "${ticket.id}" (${ticket.priority}, ${ticket.status}) has no assigned owner after ${Math.round(ageMin)}m (limit ${ownerGrace}m).`,
            'Assign an accountable owner via triage rotation immediately.',
          ),
        );
      }
      if (ticket.status === 'open' || ticket.status === 'in_progress') {
        const lastActivityMs = updatedMs ?? firstRespMs ?? createdMs;
        const silenceMin = (evalMs - lastActivityMs) / MS_PER_MIN;
        const staleLimit = staleUpdateSla[ticket.priority];
        if (silenceMin > staleLimit) {
          isOrphan = true;
          findings.push(
            finding(
              'comms/support-orphan-stale-update',
              at,
              `Active ticket "${ticket.id}" (${ticket.priority}) has been silent for ${Math.round(silenceMin)}m (escalation threshold ${staleLimit}m).`,
              'Post a status update or escalate to backup owner.',
            ),
          );
        }
      }
    }
    if (isOrphan) orphanedTickets += 1;

    // 4. Priority misrouting (tier mismatch or critical impact tags routed to low priority)
    let misrouted = false;
    if (ticket.priority === 'p0' && ticket.queueTier !== undefined && ticket.queueTier !== 'incident') {
      misrouted = true;
      findings.push(
        finding(
          'comms/support-priority-misrouting',
          at,
          `P0 ticket "${ticket.id}" is misrouted to queue tier "${ticket.queueTier}" instead of "incident".`,
          'Route P0 tickets directly into the incident response queue.',
        ),
      );
    } else if (ticket.priority === 'p1' && (ticket.queueTier === 'standard' || ticket.queueTier === 'backlog')) {
      misrouted = true;
      findings.push(
        finding(
          'comms/support-priority-misrouting',
          at,
          `P1 ticket "${ticket.id}" is misrouted to low-priority queue tier "${ticket.queueTier}".`,
          'Route P1 tickets to "urgent" or "incident" queue tier.',
        ),
      );
    }
    const matchedCriticalTag = (ticket.impactTags ?? []).find((tag) => criticalTags.has(tag.toLowerCase()));
    if (matchedCriticalTag !== undefined && (ticket.priority === 'p2' || ticket.priority === 'p3')) {
      misrouted = true;
      findings.push(
        finding(
          'comms/support-priority-misrouting',
          at,
          `Ticket "${ticket.id}" carries critical impact tag "${matchedCriticalTag}" but is classified as ${ticket.priority}.`,
          'Upgrade ticket priority to p0/p1 and route to incident/urgent queue.',
        ),
      );
    }
    if (misrouted) priorityMisroutes += 1;

    // 5. Reopening loops (>= threshold without root-cause escalation proof)
    if (ticket.reopenCount >= reopenThreshold) {
      const escalated = ticket.rootCauseEscalated === true && isNonEmpty(ticket.rootCauseTicketId);
      if (!escalated) {
        reopenLoops += 1;
        findings.push(
          finding(
            'comms/support-reopen-loop',
            at,
            `Ticket "${ticket.id}" reopened ${ticket.reopenCount} times `
              + `(threshold ${reopenThreshold}) without root-cause escalation and linked rootCauseTicketId.`,
            'Escalate to engineering with a linked root-cause problem ticket before closing again.',
          ),
        );
      }
    }
  }

  return {
    schema: COMMS_SUPPORT_MEETING_SCHEMA,
    kind: 'support',
    ok: findings.length === 0,
    evaluatedAt: input.evaluatedAt,
    metrics: {
      ticketsEvaluated: input.tickets.length,
      activeTickets,
      firstResponseBreaches,
      resolutionBreaches,
      orphanedTickets,
      priorityMisroutes,
      reopenLoops,
    },
    findings,
  };
}

/** Deterministic Meeting/Call Governance evaluator: consent proof, raw recording TTL, and post-meeting action items. */
export function evaluateMeetingGovernance(
  input: MeetingGovernanceInput,
  policyOverrides: MeetingGovernancePolicy = {},
): MeetingGovernanceReport {
  const policy: Required<MeetingGovernancePolicy> = {
    maxRawRecordingRetentionDays:
      policyOverrides.maxRawRecordingRetentionDays ?? DEFAULT_MEETING_GOVERNANCE_POLICY.maxRawRecordingRetentionDays,
    actionOverdueGraceMinutes:
      policyOverrides.actionOverdueGraceMinutes ?? DEFAULT_MEETING_GOVERNANCE_POLICY.actionOverdueGraceMinutes,
    allowOnePartyJurisdiction:
      policyOverrides.allowOnePartyJurisdiction ?? DEFAULT_MEETING_GOVERNANCE_POLICY.allowOnePartyJurisdiction,
  };

  const findings: Finding[] = [];
  const evalMs = parseIsoMs(input.evaluatedAt);
  if (evalMs === null) {
    findings.push(
      finding(
        'comms/meeting-invalid-timestamp',
        'evaluatedAt',
        `Invalid evaluatedAt timestamp "${input.evaluatedAt}".`,
        'Provide a valid ISO-8601 UTC timestamp for evaluatedAt.',
      ),
    );
  }

  let recordedOrTranscribedMeetings = 0;
  let consentViolations = 0;
  let retentionViolations = 0;
  let actionItemsEvaluated = 0;
  let actionItemViolations = 0;

  const seenMeetingIds = new Set<string>();
  for (const meeting of input.meetings) {
    const at = `meetings.${meeting.id}`;
    if (seenMeetingIds.has(meeting.id)) {
      findings.push(
        finding(
          'comms/meeting-duplicate-id',
          at,
          `Duplicate meeting id "${meeting.id}" in governance payload.`,
          'Ensure each meeting id is unique in the governance audit snapshot.',
        ),
      );
    }
    seenMeetingIds.add(meeting.id);

    const startedMs = parseIsoMs(meeting.startedAt);
    if (startedMs === null) {
      findings.push(
        finding(
          'comms/meeting-invalid-timestamp',
          `${at}.startedAt`,
          `Meeting "${meeting.id}" has invalid startedAt timestamp "${meeting.startedAt}".`,
          'Provide a valid ISO-8601 UTC startedAt timestamp.',
        ),
      );
    }

    const captureActive = meeting.recorded || meeting.transcribed;
    if (captureActive) {
      recordedOrTranscribedMeetings += 1;
      const beforeConsentCount = findings.length;

      const jurisdiction = meeting.jurisdiction ?? 'unknown';
      const requireAllParty =
        jurisdiction === 'all-party'
        || jurisdiction === 'gdpr-eu'
        || jurisdiction === 'unknown'
        || !policy.allowOnePartyJurisdiction;

      if (jurisdiction === 'unknown') {
        findings.push(
          finding(
            'comms/meeting-unknown-jurisdiction',
            at,
            `Recorded/transcribed meeting "${meeting.id}" has unknown jurisdiction; failing closed to all-party consent requirement.`,
            'Record explicit participant jurisdiction (all-party, gdpr-eu, or verified one-party) before capturing audio/transcripts.',
          ),
        );
      }

      const captureStartCandidates: number[] = [];
      if (meeting.recorded) {
        const recStartMs = parseIsoMs(meeting.recording?.startedAt ?? meeting.startedAt);
        if (recStartMs !== null) captureStartCandidates.push(recStartMs);
      }
      if (meeting.transcribed) {
        const txStartMs = parseIsoMs(meeting.transcriptGeneratedAt ?? meeting.startedAt);
        if (txStartMs !== null) captureStartCandidates.push(txStartMs);
      }
      const captureStartMs = captureStartCandidates.length > 0 ? Math.min(...captureStartCandidates) : startedMs;

      if (meeting.participants.length === 0) {
        findings.push(
          finding(
            'comms/meeting-consent-missing',
            at,
            `Recorded/transcribed meeting "${meeting.id}" lists zero participants; cannot prove consent.`,
            'Attach full participant roster with explicit pre-recording consent proof receipts.',
          ),
        );
      } else if (requireAllParty) {
        for (const p of meeting.participants) {
          const pAt = `${at}.participants.${p.participantId}`;
          const consentedMs = parseIsoMs(p.consentedAt);
          if (!p.consented || !isNonEmpty(p.consentProofId) || consentedMs === null) {
            findings.push(
              finding(
                'comms/meeting-consent-missing',
                pAt,
                `Participant "${p.participantId}" lacks explicit consent proof `
                  + `(consented, consentedAt, consentProofId) for ${jurisdiction} meeting "${meeting.id}".`,
                'Disable recording/transcription unless every participant grants explicit, receipted consent before capture starts.',
              ),
            );
          } else if (captureStartMs !== null && consentedMs > captureStartMs) {
            findings.push(
              finding(
                'comms/meeting-consent-after-start',
                pAt,
                `Participant "${p.participantId}" consented at ${p.consentedAt}, AFTER recording/transcription began.`,
                'Block recording/transcription start until all required consent receipts are collected.',
              ),
            );
          }
        }
      } else {
        // Explicit one-party jurisdiction: require at least one valid prior consent proof receipt
        const validPriorConsents = meeting.participants.filter((p) => {
          const consentedMs = parseIsoMs(p.consentedAt);
          if (!p.consented || !isNonEmpty(p.consentProofId) || consentedMs === null) return false;
          return captureStartMs === null || consentedMs <= captureStartMs;
        });
        if (validPriorConsents.length === 0) {
          findings.push(
            finding(
              'comms/meeting-consent-missing',
              at,
              `One-party meeting "${meeting.id}" has zero participants with valid pre-capture consent proof.`,
              'Capture explicit pre-recording consent proof from at least one participating party.',
            ),
          );
        }
      }

      if (findings.length > beforeConsentCount) consentViolations += findings.length - beforeConsentCount;
    }

    // 2. Raw recording retention / TTL bounds
    if (meeting.recorded || meeting.recording !== undefined) {
      const beforeRet = findings.length;
      const rec = meeting.recording;
      if (rec === undefined) {
        findings.push(
          finding(
            'comms/meeting-recording-ttl-exceeded',
            at,
            `Recorded meeting "${meeting.id}" is missing recording retention/TTL metadata.`,
            `Attach recording metadata with retentionDays <= ${policy.maxRawRecordingRetentionDays} and expiresAt.`,
          ),
        );
      } else {
        const recStartMs = parseIsoMs(rec.startedAt);
        const expMs = parseIsoMs(rec.expiresAt);
        if (recStartMs === null) {
          findings.push(
            finding(
              'comms/meeting-invalid-timestamp',
              `${at}.recording.startedAt`,
              `Recording "${rec.recordingId}" has invalid startedAt "${rec.startedAt}".`,
              'Emit a valid ISO-8601 UTC startedAt timestamp on recording metadata.',
            ),
          );
        }
        if (rec.retentionDays === undefined || !Number.isFinite(rec.retentionDays) || rec.retentionDays <= 0
          || rec.retentionDays > policy.maxRawRecordingRetentionDays) {
          findings.push(
            finding(
              'comms/meeting-recording-ttl-exceeded',
              `${at}.recording`,
              `Recording "${rec.recordingId}" retentionDays (${String(rec.retentionDays)}) violates cap 1..${policy.maxRawRecordingRetentionDays} days.`,
              `Set raw recording retention TTL to <= ${policy.maxRawRecordingRetentionDays} days and enforce automated purge.`,
            ),
          );
        }
        if (expMs === null) {
          findings.push(
            finding(
              'comms/meeting-recording-ttl-exceeded',
              `${at}.recording.expiresAt`,
              `Recording "${rec.recordingId}" is missing a valid expiresAt purge timestamp.`,
              'Compute and persist an explicit expiresAt purge deadline for every raw recording.',
            ),
          );
        } else {
          if (recStartMs !== null) {
            const actualTtlDays = (expMs - recStartMs) / MS_PER_DAY;
            if (actualTtlDays > policy.maxRawRecordingRetentionDays + 0.001) {
              findings.push(
                finding(
                  'comms/meeting-recording-ttl-exceeded',
                  `${at}.recording.expiresAt`,
                  `Recording "${rec.recordingId}" expiresAt spans ${actualTtlDays.toFixed(1)} days (limit ${policy.maxRawRecordingRetentionDays} days).`,
                  `Shorten raw recording expiresAt to at most ${policy.maxRawRecordingRetentionDays} days from capture.`,
                ),
              );
            }
          }
          if (rec.rawRetained && evalMs !== null && evalMs > expMs) {
            findings.push(
              finding(
                'comms/meeting-recording-retention-expired',
                `${at}.recording`,
                `Raw recording "${rec.recordingId}" is still retained past expiresAt (${rec.expiresAt}).`,
                'Purge expired raw recording immediately and verify TTL sweeper health.',
              ),
            );
          }
        }
      }
      if (findings.length > beforeRet) retentionViolations += findings.length - beforeRet;
    }

    // 3. Post-meeting action items (owner + due date + linked ticket/receipt, none dropped or overdue)
    if (meeting.status === 'completed'
      && meeting.expectedActionItemCount !== undefined
      && meeting.actionItems.length < meeting.expectedActionItemCount) {
      actionItemViolations += 1;
      findings.push(
        finding(
          'comms/meeting-action-dropped',
          `${at}.actionItems`,
          `Completed meeting "${meeting.id}" captured only ${meeting.actionItems.length} of ${meeting.expectedActionItemCount} expected action items.`,
          'Reconcile meeting notes and capture every committed action item with owner, due date, and ticket/receipt link.',
        ),
      );
    }

    for (const item of meeting.actionItems) {
      actionItemsEvaluated += 1;
      const itemAt = `${at}.actionItems.${item.id}`;
      const beforeAction = findings.length;

      if (item.status === 'dropped') {
        findings.push(
          finding(
            'comms/meeting-action-dropped',
            itemAt,
            `Post-meeting action item "${item.id}" ("${item.summary}") was dropped.`,
            'Re-open or formally hand off dropped action item with an accountable owner and ticket.',
          ),
        );
      }
      if (!isNonEmpty(item.ownerId)) {
        findings.push(
          finding(
            'comms/meeting-action-missing-owner',
            itemAt,
            `Action item "${item.id}" has no assigned ownerId.`,
            'Assign a single accountable ownerId to every post-meeting action item.',
          ),
        );
      }
      const dueMs = parseIsoMs(item.dueAt);
      if (dueMs === null) {
        findings.push(
          finding(
            'comms/meeting-action-missing-due-date',
            itemAt,
            `Action item "${item.id}" has no valid ISO dueAt deadline.`,
            'Set an explicit ISO-8601 dueAt deadline on every action item.',
          ),
        );
      } else if (item.status !== 'done' && item.status !== 'dropped' && evalMs !== null) {
        const overdueMin = (evalMs - dueMs) / MS_PER_MIN;
        if (overdueMin > policy.actionOverdueGraceMinutes) {
          findings.push(
            finding(
              'comms/meeting-action-overdue',
              itemAt,
              `Action item "${item.id}" owned by "${item.ownerId ?? 'unassigned'}" is overdue by ${Math.round(overdueMin)}m (due ${item.dueAt}).`,
              'Complete the overdue action item or escalate with a revised committed deadline.',
            ),
          );
        }
      }
      if (!isNonEmpty(item.linkedTicketId) && !isNonEmpty(item.receiptId)) {
        findings.push(
          finding(
            'comms/meeting-action-unlinked',
            itemAt,
            `Action item "${item.id}" has neither a linkedTicketId nor a receiptId.`,
            'Link every post-meeting action item to a tracked ticket or delivery receipt so commitments cannot vanish.',
          ),
        );
      }

      if (findings.length > beforeAction) actionItemViolations += findings.length - beforeAction;
    }
  }

  return {
    schema: COMMS_SUPPORT_MEETING_SCHEMA,
    kind: 'meetings',
    ok: findings.length === 0,
    evaluatedAt: input.evaluatedAt,
    metrics: {
      meetingsEvaluated: input.meetings.length,
      recordedOrTranscribedMeetings,
      consentViolations,
      retentionViolations,
      actionItemsEvaluated,
      actionItemViolations,
    },
    findings,
  };
}

/** Validate untrusted JSON into a typed SupportSlaInput without throwing. */
export function parseSupportSlaInput(raw: unknown): Parsed<SupportSlaInput> {
  if (!isRecord(raw)) return err('support config must be an object');
  if (!isNonEmpty(raw['evaluatedAt'])) return err('evaluatedAt must be a non-empty ISO string');
  if (!Array.isArray(raw['tickets'])) return err('tickets must be an array');
  const tickets: SupportTicket[] = [];
  for (let i = 0; i < raw['tickets'].length; i++) {
    const t = raw['tickets'][i];
    const at = `tickets[${i}]`;
    if (!isRecord(t)) return err(`${at}: must be an object`);
    if (!isNonEmpty(t['id'])) return err(`${at}.id: must be a non-empty string`);
    const priority = t['priority'];
    if (typeof priority !== 'string' || !VALID_PRIORITIES.has(priority as SupportPriority)) {
      return err(`${at}.priority: must be p0, p1, p2, or p3`);
    }
    const status = t['status'];
    if (typeof status !== 'string' || !VALID_TICKET_STATUSES.has(status as SupportTicketStatus)) {
      return err(`${at}.status: must be open, in_progress, waiting_customer, resolved, or closed`);
    }
    if (typeof t['createdAt'] !== 'string') return err(`${at}.createdAt: must be a string`);
    if (!isNonNegativeInt(t['reopenCount'])) return err(`${at}.reopenCount: must be a non-negative integer`);
    const firstRespondedAt = t['firstRespondedAt'];
    if (firstRespondedAt !== undefined && typeof firstRespondedAt !== 'string') return err(`${at}.firstRespondedAt: must be a string`);
    const lastUpdatedAt = t['lastUpdatedAt'];
    if (lastUpdatedAt !== undefined && typeof lastUpdatedAt !== 'string') return err(`${at}.lastUpdatedAt: must be a string`);
    const resolvedAt = t['resolvedAt'];
    if (resolvedAt !== undefined && typeof resolvedAt !== 'string') return err(`${at}.resolvedAt: must be a string`);
    const ownerId = t['ownerId'];
    if (ownerId !== undefined && typeof ownerId !== 'string') return err(`${at}.ownerId: must be a string`);
    const queueTier = t['queueTier'];
    if (queueTier !== undefined && (typeof queueTier !== 'string' || !VALID_QUEUE_TIERS.has(queueTier as SupportQueueTier))) {
      return err(`${at}.queueTier: must be incident, urgent, standard, or backlog`);
    }
    let impactTags: string[] | undefined;
    if (t['impactTags'] !== undefined) {
      if (!Array.isArray(t['impactTags']) || !t['impactTags'].every((x: unknown) => typeof x === 'string')) {
        return err(`${at}.impactTags: must be an array of strings`);
      }
      impactTags = t['impactTags'];
    }
    const rootCauseEscalated = t['rootCauseEscalated'];
    if (rootCauseEscalated !== undefined && typeof rootCauseEscalated !== 'boolean') {
      return err(`${at}.rootCauseEscalated: must be a boolean`);
    }
    const rootCauseTicketId = t['rootCauseTicketId'];
    if (rootCauseTicketId !== undefined && typeof rootCauseTicketId !== 'string') {
      return err(`${at}.rootCauseTicketId: must be a string`);
    }
    tickets.push({
      id: t['id'],
      priority: priority as SupportPriority,
      status: status as SupportTicketStatus,
      createdAt: t['createdAt'],
      reopenCount: t['reopenCount'],
      ...(firstRespondedAt !== undefined ? { firstRespondedAt } : {}),
      ...(lastUpdatedAt !== undefined ? { lastUpdatedAt } : {}),
      ...(resolvedAt !== undefined ? { resolvedAt } : {}),
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...(queueTier !== undefined ? { queueTier: queueTier as SupportQueueTier } : {}),
      ...(impactTags !== undefined ? { impactTags } : {}),
      ...(rootCauseEscalated !== undefined ? { rootCauseEscalated } : {}),
      ...(rootCauseTicketId !== undefined ? { rootCauseTicketId } : {}),
    });
  }
  return ok({ evaluatedAt: raw['evaluatedAt'], tickets });
}

/** Validate untrusted JSON into a typed MeetingGovernanceInput without throwing. */
export function parseMeetingGovernanceInput(raw: unknown): Parsed<MeetingGovernanceInput> {
  if (!isRecord(raw)) return err('meetings config must be an object');
  if (!isNonEmpty(raw['evaluatedAt'])) return err('evaluatedAt must be a non-empty ISO string');
  if (!Array.isArray(raw['meetings'])) return err('meetings must be an array');
  const meetings: MeetingRecord[] = [];
  for (let i = 0; i < raw['meetings'].length; i++) {
    const m = raw['meetings'][i];
    const at = `meetings[${i}]`;
    if (!isRecord(m)) return err(`${at}: must be an object`);
    if (!isNonEmpty(m['id'])) return err(`${at}.id: must be a non-empty string`);
    const status = m['status'];
    if (typeof status !== 'string' || !VALID_MEETING_STATUSES.has(status as MeetingStatus)) {
      return err(`${at}.status: must be scheduled, in_progress, completed, or cancelled`);
    }
    const jurisdiction = m['jurisdiction'];
    if (jurisdiction !== undefined && (typeof jurisdiction !== 'string' || !VALID_JURISDICTIONS.has(jurisdiction as ConsentJurisdiction))) {
      return err(`${at}.jurisdiction: must be all-party, one-party, gdpr-eu, or unknown`);
    }
    if (typeof m['recorded'] !== 'boolean') return err(`${at}.recorded: must be a boolean`);
    if (typeof m['transcribed'] !== 'boolean') return err(`${at}.transcribed: must be a boolean`);
    if (typeof m['startedAt'] !== 'string') return err(`${at}.startedAt: must be a string`);
    const endedAt = m['endedAt'];
    if (endedAt !== undefined && typeof endedAt !== 'string') return err(`${at}.endedAt: must be a string`);
    const transcriptGeneratedAt = m['transcriptGeneratedAt'];
    if (transcriptGeneratedAt !== undefined && typeof transcriptGeneratedAt !== 'string') {
      return err(`${at}.transcriptGeneratedAt: must be a string`);
    }
    if (!Array.isArray(m['participants'])) return err(`${at}.participants: must be an array`);
    const participants: MeetingParticipantConsent[] = [];
    for (let j = 0; j < m['participants'].length; j++) {
      const p = m['participants'][j];
      const pAt = `${at}.participants[${j}]`;
      if (!isRecord(p)) return err(`${pAt}: must be an object`);
      if (!isNonEmpty(p['participantId'])) return err(`${pAt}.participantId: must be a non-empty string`);
      if (typeof p['consented'] !== 'boolean') return err(`${pAt}.consented: must be a boolean`);
      const partyType = p['partyType'];
      if (partyType !== undefined && (typeof partyType !== 'string' || !VALID_PARTY_TYPES.has(partyType as 'host' | 'internal' | 'external' | 'guest'))) {
        return err(`${pAt}.partyType: must be host, internal, external, or guest`);
      }
      const consentedAt = p['consentedAt'];
      if (consentedAt !== undefined && typeof consentedAt !== 'string') return err(`${pAt}.consentedAt: must be a string`);
      const consentProofId = p['consentProofId'];
      if (consentProofId !== undefined && typeof consentProofId !== 'string') return err(`${pAt}.consentProofId: must be a string`);
      participants.push({
        participantId: p['participantId'],
        consented: p['consented'],
        ...(partyType !== undefined ? { partyType: partyType as 'host' | 'internal' | 'external' | 'guest' } : {}),
        ...(consentedAt !== undefined ? { consentedAt } : {}),
        ...(consentProofId !== undefined ? { consentProofId } : {}),
      });
    }

    let recording: MeetingRecordingSpec | undefined;
    if (m['recording'] !== undefined) {
      const r = m['recording'];
      const rAt = `${at}.recording`;
      if (!isRecord(r)) return err(`${rAt}: must be an object`);
      if (!isNonEmpty(r['recordingId'])) return err(`${rAt}.recordingId: must be a non-empty string`);
      if (typeof r['startedAt'] !== 'string') return err(`${rAt}.startedAt: must be a string`);
      if (typeof r['rawRetained'] !== 'boolean') return err(`${rAt}.rawRetained: must be a boolean`);
      const retentionDays = r['retentionDays'];
      if (retentionDays !== undefined && typeof retentionDays !== 'number') return err(`${rAt}.retentionDays: must be a number`);
      const expiresAt = r['expiresAt'];
      if (expiresAt !== undefined && typeof expiresAt !== 'string') return err(`${rAt}.expiresAt: must be a string`);
      recording = {
        recordingId: r['recordingId'],
        startedAt: r['startedAt'],
        rawRetained: r['rawRetained'],
        ...(retentionDays !== undefined ? { retentionDays } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      };
    }

    if (!Array.isArray(m['actionItems'])) return err(`${at}.actionItems: must be an array`);
    const actionItems: MeetingActionItem[] = [];
    for (let k = 0; k < m['actionItems'].length; k++) {
      const item = m['actionItems'][k];
      const iAt = `${at}.actionItems[${k}]`;
      if (!isRecord(item)) return err(`${iAt}: must be an object`);
      if (!isNonEmpty(item['id'])) return err(`${iAt}.id: must be a non-empty string`);
      if (typeof item['summary'] !== 'string') return err(`${iAt}.summary: must be a string`);
      const itemStatus = item['status'];
      if (typeof itemStatus !== 'string' || !VALID_ACTION_STATUSES.has(itemStatus as ActionItemStatus)) {
        return err(`${iAt}.status: must be open, in_progress, done, or dropped`);
      }
      const ownerId = item['ownerId'];
      if (ownerId !== undefined && typeof ownerId !== 'string') return err(`${iAt}.ownerId: must be a string`);
      const dueAt = item['dueAt'];
      if (dueAt !== undefined && typeof dueAt !== 'string') return err(`${iAt}.dueAt: must be a string`);
      const linkedTicketId = item['linkedTicketId'];
      if (linkedTicketId !== undefined && typeof linkedTicketId !== 'string') return err(`${iAt}.linkedTicketId: must be a string`);
      const receiptId = item['receiptId'];
      if (receiptId !== undefined && typeof receiptId !== 'string') return err(`${iAt}.receiptId: must be a string`);
      actionItems.push({
        id: item['id'],
        summary: item['summary'],
        status: itemStatus as ActionItemStatus,
        ...(ownerId !== undefined ? { ownerId } : {}),
        ...(dueAt !== undefined ? { dueAt } : {}),
        ...(linkedTicketId !== undefined ? { linkedTicketId } : {}),
        ...(receiptId !== undefined ? { receiptId } : {}),
      });
    }

    const expectedActionItemCount = m['expectedActionItemCount'];
    if (expectedActionItemCount !== undefined && !isNonNegativeInt(expectedActionItemCount)) {
      return err(`${at}.expectedActionItemCount: must be a non-negative integer`);
    }

    meetings.push({
      id: m['id'],
      status: status as MeetingStatus,
      recorded: m['recorded'],
      transcribed: m['transcribed'],
      startedAt: m['startedAt'],
      participants,
      actionItems,
      ...(jurisdiction !== undefined ? { jurisdiction: jurisdiction as ConsentJurisdiction } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(transcriptGeneratedAt !== undefined ? { transcriptGeneratedAt } : {}),
      ...(recording !== undefined ? { recording } : {}),
      ...(expectedActionItemCount !== undefined ? { expectedActionItemCount } : {}),
    });
  }
  return ok({ evaluatedAt: raw['evaluatedAt'], meetings });
}
