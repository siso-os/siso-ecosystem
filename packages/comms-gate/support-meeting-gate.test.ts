// Planted-fault and clean tests for support-meeting-gate.ts and siso-comms-gate support/meetings CLI verbs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-comms-gate.ts';
import {
  COMMS_SUPPORT_MEETING_SCHEMA,
  evaluateMeetingGovernance,
  evaluateSupportSla,
  parseMeetingGovernanceInput,
  parseSupportSlaInput,
  type MeetingGovernanceInput,
  type SupportSlaInput,
} from './index.ts';

function rulesOf(findings: readonly { rule: string }[]): string[] {
  return findings.map((f) => f.rule);
}

const CLEAN_SUPPORT: SupportSlaInput = {
  evaluatedAt: '2026-12-29T15:00:00Z',
  tickets: [
    {
      id: 'sup-101',
      priority: 'p0',
      status: 'in_progress',
      createdAt: '2026-12-29T14:30:00Z',
      firstRespondedAt: '2026-12-29T14:36:00Z',
      lastUpdatedAt: '2026-12-29T14:50:00Z',
      ownerId: 'oncall-eng-1',
      queueTier: 'incident',
      impactTags: ['outage'],
      reopenCount: 0,
    },
    {
      id: 'sup-102',
      priority: 'p2',
      status: 'resolved',
      createdAt: '2026-12-28T10:00:00Z',
      firstRespondedAt: '2026-12-28T11:30:00Z',
      resolvedAt: '2026-12-29T09:00:00Z',
      ownerId: 'support-2',
      queueTier: 'standard',
      reopenCount: 3,
      rootCauseEscalated: true,
      rootCauseTicketId: 'RCA-404',
    },
  ],
};

const CLEAN_MEETINGS: MeetingGovernanceInput = {
  evaluatedAt: '2026-12-29T15:00:00Z',
  meetings: [
    {
      id: 'mtg-201',
      status: 'completed',
      jurisdiction: 'all-party',
      recorded: true,
      transcribed: true,
      startedAt: '2026-12-20T10:00:00Z',
      endedAt: '2026-12-20T10:45:00Z',
      transcriptGeneratedAt: '2026-12-20T10:46:00Z',
      participants: [
        {
          participantId: 'host-alice',
          partyType: 'host',
          consented: true,
          consentedAt: '2026-12-20T09:59:10Z',
          consentProofId: 'consent-proof-a1',
        },
        {
          participantId: 'guest-bob',
          partyType: 'external',
          consented: true,
          consentedAt: '2026-12-20T09:59:45Z',
          consentProofId: 'consent-proof-b2',
        },
      ],
      recording: {
        recordingId: 'rec-201',
        startedAt: '2026-12-20T10:00:00Z',
        retentionDays: 14,
        expiresAt: '2026-12-29T23:59:00Z',
        rawRetained: true,
      },
      expectedActionItemCount: 2,
      actionItems: [
        {
          id: 'act-1',
          summary: 'Send revised onboarding checklist',
          ownerId: 'host-alice',
          dueAt: '2026-12-28T17:00:00Z',
          linkedTicketId: 'OPS-910',
          status: 'done',
        },
        {
          id: 'act-2',
          summary: 'Share security questionnaire answers',
          ownerId: 'sec-carol',
          dueAt: '2026-12-30T17:00:00Z',
          receiptId: 'rcpt-sec-88',
          status: 'in_progress',
        },
      ],
    },
  ],
};

test('clean support SLA queue passes with zero findings and accurate metrics', () => {
  const report = evaluateSupportSla(CLEAN_SUPPORT);
  assert.equal(report.schema, COMMS_SUPPORT_MEETING_SCHEMA);
  assert.equal(report.kind, 'support');
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);
  assert.equal(report.metrics.ticketsEvaluated, 2);
  assert.equal(report.metrics.activeTickets, 1);
  assert.equal(report.metrics.reopenLoops, 0);
});

test('planted support fault: first-response SLA breach (late response and missing response)', () => {
  const report = evaluateSupportSla({
    evaluatedAt: '2026-12-29T15:00:00Z',
    tickets: [
      {
        id: 'sup-late-fr',
        priority: 'p0',
        status: 'in_progress',
        createdAt: '2026-12-29T14:00:00Z',
        firstRespondedAt: '2026-12-29T14:25:00Z', // 25m > 15m p0 SLA
        lastUpdatedAt: '2026-12-29T14:55:00Z',
        ownerId: 'eng-1',
        queueTier: 'incident',
        reopenCount: 0,
      },
      {
        id: 'sup-no-fr',
        priority: 'p1',
        status: 'open',
        createdAt: '2026-12-29T13:30:00Z', // 90m > 60m p1 SLA, no response
        lastUpdatedAt: '2026-12-29T14:40:00Z',
        ownerId: 'eng-2',
        queueTier: 'urgent',
        reopenCount: 0,
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.metrics.firstResponseBreaches, 2);
  assert.ok(rulesOf(report.findings).every((r) => r === 'comms/support-first-response-sla-breach'));
});

test('planted support fault: resolution SLA breach on active and resolved tickets', () => {
  const report = evaluateSupportSla({
    evaluatedAt: '2026-12-29T15:00:00Z',
    tickets: [
      {
        id: 'sup-res-active',
        priority: 'p0',
        status: 'in_progress',
        createdAt: '2026-12-29T09:00:00Z', // 360m > 240m p0 resolution SLA
        firstRespondedAt: '2026-12-29T09:05:00Z',
        lastUpdatedAt: '2026-12-29T14:50:00Z',
        ownerId: 'eng-1',
        queueTier: 'incident',
        reopenCount: 0,
      },
      {
        id: 'sup-res-done',
        priority: 'p1',
        status: 'resolved',
        createdAt: '2026-12-27T10:00:00Z',
        firstRespondedAt: '2026-12-27T10:15:00Z',
        resolvedAt: '2026-12-29T12:00:00Z', // 50h > 24h p1 resolution SLA
        ownerId: 'eng-2',
        queueTier: 'urgent',
        reopenCount: 0,
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.metrics.resolutionBreaches, 2);
  assert.ok(rulesOf(report.findings).includes('comms/support-resolution-sla-breach'));
});

test('planted support fault: silent orphaned tickets (no owner and stale update past threshold)', () => {
  const report = evaluateSupportSla({
    evaluatedAt: '2026-12-29T15:00:00Z',
    tickets: [
      {
        id: 'sup-no-owner',
        priority: 'p1',
        status: 'open',
        createdAt: '2026-12-29T14:15:00Z',
        firstRespondedAt: '2026-12-29T14:20:00Z',
        lastUpdatedAt: '2026-12-29T14:20:00Z',
        queueTier: 'urgent',
        reopenCount: 0,
      },
      {
        id: 'sup-stale',
        priority: 'p0',
        status: 'in_progress',
        createdAt: '2026-12-29T13:30:00Z',
        firstRespondedAt: '2026-12-29T13:35:00Z',
        lastUpdatedAt: '2026-12-29T13:45:00Z', // 75m silence > 30m p0 escalation
        ownerId: 'eng-1',
        queueTier: 'incident',
        reopenCount: 0,
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.metrics.orphanedTickets, 2);
  const rules = rulesOf(report.findings);
  assert.ok(rules.includes('comms/support-orphan-no-owner'));
  assert.ok(rules.includes('comms/support-orphan-stale-update'));
});

test('planted support fault: priority misrouting by queue tier and by critical impact tag', () => {
  const report = evaluateSupportSla({
    evaluatedAt: '2026-12-29T15:00:00Z',
    tickets: [
      {
        id: 'sup-p0-wrong-tier',
        priority: 'p0',
        status: 'open',
        createdAt: '2026-12-29T14:58:00Z',
        firstRespondedAt: '2026-12-29T14:59:00Z',
        ownerId: 'eng-1',
        queueTier: 'standard',
        reopenCount: 0,
      },
      {
        id: 'sup-security-p3',
        priority: 'p3',
        status: 'open',
        createdAt: '2026-12-29T14:00:00Z',
        firstRespondedAt: '2026-12-29T14:10:00Z',
        ownerId: 'support-1',
        queueTier: 'backlog',
        impactTags: ['security'],
        reopenCount: 0,
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.metrics.priorityMisroutes, 2);
  assert.ok(rulesOf(report.findings).every((r) => r === 'comms/support-priority-misrouting'));
});

test('planted support fault: reopening loop (>= 3 reopens without root-cause escalation)', () => {
  const report = evaluateSupportSla({
    evaluatedAt: '2026-12-29T15:00:00Z',
    tickets: [
      {
        id: 'sup-loop-1',
        priority: 'p2',
        status: 'in_progress',
        createdAt: '2026-12-29T12:00:00Z',
        firstRespondedAt: '2026-12-29T12:20:00Z',
        lastUpdatedAt: '2026-12-29T14:30:00Z',
        ownerId: 'support-3',
        queueTier: 'standard',
        reopenCount: 3,
        rootCauseEscalated: false,
      },
      {
        id: 'sup-loop-no-id',
        priority: 'p2',
        status: 'in_progress',
        createdAt: '2026-12-29T12:00:00Z',
        firstRespondedAt: '2026-12-29T12:20:00Z',
        lastUpdatedAt: '2026-12-29T14:30:00Z',
        ownerId: 'support-3',
        queueTier: 'standard',
        reopenCount: 4,
        rootCauseEscalated: true,
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.metrics.reopenLoops, 2);
  assert.ok(rulesOf(report.findings).every((r) => r === 'comms/support-reopen-loop'));
});

test('clean meeting governance passes with all-party prior consent, valid TTL, and linked action items', () => {
  const report = evaluateMeetingGovernance(CLEAN_MEETINGS);
  assert.equal(report.schema, COMMS_SUPPORT_MEETING_SCHEMA);
  assert.equal(report.kind, 'meetings');
  assert.equal(report.ok, true);
  assert.deepEqual(report.findings, []);
  assert.equal(report.metrics.meetingsEvaluated, 1);
  assert.equal(report.metrics.recordedOrTranscribedMeetings, 1);
  assert.equal(report.metrics.actionItemsEvaluated, 2);
});

test('clean one-party jurisdiction passes when at least one participant grants prior proofed consent', () => {
  const report = evaluateMeetingGovernance({
    evaluatedAt: '2026-12-29T15:00:00Z',
    meetings: [
      {
        id: 'mtg-one-party',
        status: 'completed',
        jurisdiction: 'one-party',
        recorded: false,
        transcribed: true,
        startedAt: '2026-12-29T12:00:00Z',
        transcriptGeneratedAt: '2026-12-29T12:30:00Z',
        participants: [
          {
            participantId: 'host-1',
            partyType: 'host',
            consented: true,
            consentedAt: '2026-12-29T11:59:00Z',
            consentProofId: 'proof-1',
          },
          { participantId: 'guest-2', partyType: 'external', consented: false },
        ],
        actionItems: [],
      },
    ],
  });
  assert.equal(report.ok, true);
});

test('planted meeting fault: missing participant consent and post-start consent fail closed', () => {
  const report = evaluateMeetingGovernance({
    evaluatedAt: '2026-12-29T15:00:00Z',
    meetings: [
      {
        id: 'mtg-no-consent',
        status: 'completed',
        jurisdiction: 'gdpr-eu',
        recorded: true,
        transcribed: true,
        startedAt: '2026-12-29T10:00:00Z',
        participants: [
          {
            participantId: 'host-a',
            consented: true,
            consentedAt: '2026-12-29T10:05:00Z', // AFTER recording start!
            consentProofId: 'late-proof',
          },
          {
            participantId: 'guest-b',
            consented: false,
          },
        ],
        recording: {
          recordingId: 'rec-no-c',
          startedAt: '2026-12-29T10:00:00Z',
          retentionDays: 14,
          expiresAt: '2027-01-12T10:00:00Z',
          rawRetained: true,
        },
        actionItems: [],
      },
    ],
  });
  assert.equal(report.ok, false);
  const rules = rulesOf(report.findings);
  assert.ok(rules.includes('comms/meeting-consent-after-start'));
  assert.ok(rules.includes('comms/meeting-consent-missing'));
  assert.equal(report.metrics.consentViolations, 2);
});

test('planted meeting fault: unknown jurisdiction fails closed even if one participant consented', () => {
  const report = evaluateMeetingGovernance({
    evaluatedAt: '2026-12-29T15:00:00Z',
    meetings: [
      {
        id: 'mtg-unknown-jur',
        status: 'completed',
        recorded: false,
        transcribed: true,
        startedAt: '2026-12-29T10:00:00Z',
        participants: [
          {
            participantId: 'host-a',
            consented: true,
            consentedAt: '2026-12-29T09:59:00Z',
            consentProofId: 'proof-a',
          },
          { participantId: 'guest-b', consented: false },
        ],
        actionItems: [],
      },
    ],
  });
  assert.equal(report.ok, false);
  const rules = rulesOf(report.findings);
  assert.ok(rules.includes('comms/meeting-unknown-jurisdiction'));
  assert.ok(rules.includes('comms/meeting-consent-missing'));
});

test('planted meeting fault: raw recording TTL cap exceeded and expired recording still retained', () => {
  const report = evaluateMeetingGovernance({
    evaluatedAt: '2026-12-29T15:00:00Z',
    meetings: [
      {
        id: 'mtg-ttl-leak',
        status: 'completed',
        jurisdiction: 'all-party',
        recorded: true,
        transcribed: false,
        startedAt: '2026-11-01T10:00:00Z',
        participants: [
          {
            participantId: 'host-a',
            consented: true,
            consentedAt: '2026-11-01T09:59:00Z',
            consentProofId: 'p-1',
          },
        ],
        recording: {
          recordingId: 'rec-forever',
          startedAt: '2026-11-01T10:00:00Z',
          retentionDays: 365,
          expiresAt: '2026-12-15T10:00:00Z', // expired AND > 30d span from startedAt
          rawRetained: true,
        },
        actionItems: [],
      },
    ],
  });
  assert.equal(report.ok, false);
  const rules = rulesOf(report.findings);
  assert.ok(rules.includes('comms/meeting-recording-ttl-exceeded'));
  assert.ok(rules.includes('comms/meeting-recording-retention-expired'));
});

test('planted meeting fault: dropped, ownerless, dateless, unlinked, and overdue action items fail closed', () => {
  const report = evaluateMeetingGovernance({
    evaluatedAt: '2026-12-29T15:00:00Z',
    meetings: [
      {
        id: 'mtg-actions-bad',
        status: 'completed',
        recorded: false,
        transcribed: false,
        startedAt: '2026-12-20T10:00:00Z',
        participants: [],
        expectedActionItemCount: 4,
        actionItems: [
          {
            id: 'act-dropped',
            summary: 'Send contract redlines',
            ownerId: 'legal-1',
            dueAt: '2026-12-30T10:00:00Z',
            linkedTicketId: 'LEG-1',
            status: 'dropped',
          },
          {
            id: 'act-unassigned-unlinked',
            summary: 'Follow up on DNS cutover',
            status: 'open',
          },
          {
            id: 'act-overdue',
            summary: 'Publish incident summary',
            ownerId: 'eng-9',
            dueAt: '2026-12-28T10:00:00Z',
            linkedTicketId: 'INC-22',
            status: 'in_progress',
          },
        ],
      },
    ],
  });
  assert.equal(report.ok, false);
  const rules = rulesOf(report.findings);
  assert.ok(rules.includes('comms/meeting-action-dropped'));
  assert.ok(rules.includes('comms/meeting-action-missing-owner'));
  assert.ok(rules.includes('comms/meeting-action-missing-due-date'));
  assert.ok(rules.includes('comms/meeting-action-unlinked'));
  assert.ok(rules.includes('comms/meeting-action-overdue'));
});

test('parsers reject malformed support and meetings inputs without throwing', () => {
  assert.equal(parseSupportSlaInput(null).ok, false);
  assert.equal(parseSupportSlaInput({ evaluatedAt: '2026-12-29T00:00:00Z', tickets: [{ id: 'x', priority: 'p9' }] }).ok, false);
  assert.equal(parseSupportSlaInput(CLEAN_SUPPORT).ok, true);

  assert.equal(parseMeetingGovernanceInput('bad').ok, false);
  assert.equal(parseMeetingGovernanceInput({ evaluatedAt: '2026-12-29T00:00:00Z', meetings: [{ id: 'm1' }] }).ok, false);
  assert.equal(parseMeetingGovernanceInput(CLEAN_MEETINGS).ok, true);
});

test('CLI siso-comms-gate support, meetings, and all exit 0 clean, 1 findings, and 2 bad usage/input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'comms-support-meetings-cli-'));
  try {
    const cleanSupportPath = join(dir, 'support-clean.json');
    const badSupportPath = join(dir, 'support-bad.json');
    const cleanMeetingsPath = join(dir, 'meetings-clean.json');
    const badMeetingsPath = join(dir, 'meetings-bad.json');
    const combinedPath = join(dir, 'all-clean.json');
    const corruptPath = join(dir, 'corrupt.json');

    writeFileSync(cleanSupportPath, JSON.stringify(CLEAN_SUPPORT));
    writeFileSync(
      badSupportPath,
      JSON.stringify({
        evaluatedAt: '2026-12-29T15:00:00Z',
        tickets: [{ ...CLEAN_SUPPORT.tickets[0], reopenCount: 4, rootCauseEscalated: false }],
      }),
    );
    writeFileSync(cleanMeetingsPath, JSON.stringify(CLEAN_MEETINGS));
    writeFileSync(
      badMeetingsPath,
      JSON.stringify({
        evaluatedAt: '2026-12-29T15:00:00Z',
        meetings: [{ ...CLEAN_MEETINGS.meetings[0], participants: [] }],
      }),
    );
    writeFileSync(combinedPath, JSON.stringify({ support: CLEAN_SUPPORT, meetings: CLEAN_MEETINGS }));
    writeFileSync(corruptPath, '{not json');

    let out = '';
    assert.equal(main(['support', '--config', cleanSupportPath, '--json'], (t) => { out += t; }), 0);
    const supCleanDoc = parseStrictJson(out);
    assert.equal(supCleanDoc.ok, true);
    if (supCleanDoc.ok) {
      assert.ok(isRecord(supCleanDoc.value));
      assert.equal(supCleanDoc.value['schema'], COMMS_SUPPORT_MEETING_SCHEMA);
      assert.equal(supCleanDoc.value['ok'], true);
    }

    out = '';
    assert.equal(main(['support', '--config', badSupportPath, '--json'], (t) => { out += t; }), 1);
    const supBadDoc = parseStrictJson(out);
    assert.equal(supBadDoc.ok, true);
    if (supBadDoc.ok) {
      assert.ok(isRecord(supBadDoc.value));
      assert.equal(supBadDoc.value['ok'], false);
    }

    out = '';
    assert.equal(main(['meetings', '--config', cleanMeetingsPath, '--json'], (t) => { out += t; }), 0);
    const mtgCleanDoc = parseStrictJson(out);
    assert.equal(mtgCleanDoc.ok, true);
    if (mtgCleanDoc.ok) {
      assert.ok(isRecord(mtgCleanDoc.value));
      assert.equal(mtgCleanDoc.value['schema'], COMMS_SUPPORT_MEETING_SCHEMA);
      assert.equal(mtgCleanDoc.value['ok'], true);
    }

    out = '';
    assert.equal(main(['meetings', '--config', badMeetingsPath, '--json'], (t) => { out += t; }), 1);

    out = '';
    assert.equal(main(['all', '--config', combinedPath, '--now', '2026-12-29T15:00:00Z', '--json'], (t) => { out += t; }), 0);

    out = '';
    assert.equal(main(['meetings', '--config', corruptPath], (t) => { out += t; }), 2);

    out = '';
    assert.equal(main(['support'], (t) => { out += t; }), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
