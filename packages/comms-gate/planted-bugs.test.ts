// Planted-fault and clean tests for packages/comms-gate: every failure class must fail closed and clean fixtures pass.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { main } from './bin/siso-comms-gate.ts';
import {
  checkHumanSendWall,
  checkMailAuth,
  countSpfLookups,
  createReconcilePolicy,
  reconcileReceipts,
} from './index.ts';
import type { ChannelHealth, MailAuthFixture, OutboundMessage, SendRecord } from './index.ts';

const CLEAN_TX_MAIL: MailAuthFixture = {
  domain: 'app.example.com',
  purpose: 'transactional',
  spf: {
    record: 'v=spf1 include:_spf.mail.example.com ip4:203.0.113.10 -all',
    includeRecords: { '_spf.mail.example.com': 'v=spf1 ip4:203.0.113.0/24 -all' },
  },
  dkim: [{ selector: 's2026', keyBits: 2048, algorithm: 'rsa-sha256', publicKeyPresent: true }],
  dmarc: { record: 'v=DMARC1; p=reject; sp=reject; pct=100; rua=mailto:dmarc@example.com' },
  mtaSts: { id: '20261229', mode: 'enforce', maxAgeSeconds: 604_800, mx: ['mx1.example.com'] },
  bimi: { record: 'v=BIMI1; l=https://cdn.example.com/logo.svg' },
};

const CLEAN_BULK_MAIL: MailAuthFixture = {
  domain: 'news.example.com',
  purpose: 'marketing',
  spf: { record: 'v=spf1 ip4:198.51.100.12 ~all' },
  dkim: [{ selector: 'mkt1', keyBits: 2048, publicKeyPresent: true }],
  dmarc: { record: 'v=DMARC1; p=quarantine; pct=100; rua=mailto:dmarc@example.com' },
  headers: {
    listUnsubscribe: '<mailto:unsub@example.com>, <https://news.example.com/unsub/abc>',
    listUnsubscribePost: 'List-Unsubscribe=One-Click',
  },
};

const NOW_MS = Date.parse('2026-12-29T15:00:00Z');

const HEALTHY_CHANNELS: readonly ChannelHealth[] = [
  { channel: 'email', healthy: true, supportsCritical: true },
  { channel: 'whatsapp', healthy: true, supportsCritical: true },
  { channel: 'zalo', healthy: true, supportsCritical: false },
  { channel: 'sms', healthy: true, supportsCritical: true },
  { channel: 'webhook', healthy: true, supportsCritical: true },
];

const CLEAN_SENDS: readonly SendRecord[] = [
  {
    id: 'msg-1',
    channel: 'email',
    criticality: 'critical',
    sentAtMs: NOW_MS - 30_000,
    status: 'delivered',
    providerMessageId: 'prov-email-001',
    ackedAtMs: NOW_MS - 25_000,
    attemptCount: 1,
  },
  {
    id: 'msg-2',
    channel: 'whatsapp',
    criticality: 'transactional',
    sentAtMs: NOW_MS - 60_000,
    status: 'sent',
    providerMessageId: 'wamid.xyz123',
    attemptCount: 1,
  },
  {
    id: 'msg-3',
    channel: 'zalo',
    criticality: 'transactional',
    sentAtMs: NOW_MS - 120_000,
    status: 'failed',
    attemptCount: 3,
    deadLettered: true,
  },
];

const CLEAN_OUTBOUND: OutboundMessage = {
  id: 'out-1',
  channel: 'email',
  audience: 'client',
  firstContact: false,
  senderAgent: 'agent-comms-draft',
  approvedBy: 'alice.ops',
  approvalToken: 'approved-ok',
  sentAtUtc: '2026-12-29T15:00:00Z',
  clientTimeZone: 'America/New_York', // 10:00 local (outside 21:00-08:00 quiet hours)
  recipient: 'buyer@acme.example',
  subject: 'Your monthly usage summary',
  body: 'Hello Acme team, your monthly invoice summary is ready in the portal.',
  tenant: {
    tenantId: 'tenant-acme',
    brandName: 'Acme Portal',
    forbiddenBrands: ['CompetitorCo', 'BetaClient'],
    forbiddenTenantIds: ['tenant-beta'],
    foreignPiiValues: ['secret.person@beta.example'],
    allowedRecipientDomains: ['acme.example'],
  },
};

const rules = (findings: readonly { readonly rule: string }[]): string[] => findings.map((f) => f.rule);

test('clean transactional and marketing mail fixtures pass mail-auth gate', () => {
  assert.deepEqual(checkMailAuth(CLEAN_TX_MAIL), []);
  assert.deepEqual(checkMailAuth(CLEAN_BULK_MAIL), []);
});

test('planted: SPF +all and bare all fail closed', () => {
  const f1 = checkMailAuth({ ...CLEAN_TX_MAIL, spf: { record: 'v=spf1 ip4:203.0.113.10 +all' } });
  const f2 = checkMailAuth({ ...CLEAN_TX_MAIL, spf: { record: 'v=spf1 ip4:203.0.113.10 all' } });
  assert.ok(rules(f1).includes('comms/spf-plus-all'));
  assert.ok(rules(f2).includes('comms/spf-plus-all'));
});

test('planted: SPF lookup chain > 10 DNS queries and cycle fail closed', () => {
  const includes: Record<string, string> = {};
  for (let i = 1; i <= 11; i++) {
    includes[`s${i}.example.com`] = i < 11 ? `v=spf1 include:s${i + 1}.example.com -all` : 'v=spf1 ip4:203.0.113.9 -all';
  }
  const over = checkMailAuth({
    ...CLEAN_TX_MAIL,
    spf: { record: 'v=spf1 include:s1.example.com -all', includeRecords: includes },
  });
  assert.equal(countSpfLookups({ record: 'v=spf1 include:s1.example.com -all', includeRecords: includes }).lookups, 11);
  assert.ok(rules(over).includes('comms/spf-lookup-limit'));

  const cyclic = checkMailAuth({
    ...CLEAN_TX_MAIL,
    spf: {
      record: 'v=spf1 include:a.example.com -all',
      includeRecords: { 'a.example.com': 'v=spf1 include:b.example.com -all', 'b.example.com': 'v=spf1 include:a.example.com -all' },
    },
  });
  assert.ok(rules(cyclic).includes('comms/spf-cycle'));
});

test('planted: DMARC p=none on transactional domain fails closed', () => {
  const { bimi: _bimi, ...withoutBimi } = CLEAN_TX_MAIL;
  const f = checkMailAuth({
    ...withoutBimi,
    dmarc: { record: 'v=DMARC1; p=none; rua=mailto:dmarc@example.com' },
  });
  assert.ok(rules(f).includes('comms/dmarc-policy-none'));
});

test('planted: DKIM < 2048 bits or missing public key or SHA-1 fails closed', () => {
  const weak = checkMailAuth({
    ...CLEAN_TX_MAIL,
    dkim: [{ selector: 'legacy', keyBits: 1024, algorithm: 'rsa-sha1', publicKeyPresent: false }],
  });
  const got = rules(weak);
  assert.ok(got.includes('comms/dkim-weak-key'));
  assert.ok(got.includes('comms/dkim-weak-alg'));
  assert.ok(got.includes('comms/dkim-empty-key'));
});

test('planted: missing RFC 8058 List-Unsubscribe headers on bulk/marketing mail fails closed', () => {
  const { headers: _headers, ...withoutHeaders } = CLEAN_BULK_MAIL;
  const missing = checkMailAuth(withoutHeaders);
  assert.ok(rules(missing).includes('comms/unsub-missing'));
  assert.ok(rules(missing).includes('comms/unsub-post-invalid'));

  const httpOnly = checkMailAuth({
    ...CLEAN_BULK_MAIL,
    headers: { listUnsubscribe: '<http://news.example.com/unsub>', listUnsubscribePost: 'wrong' },
  });
  assert.ok(rules(httpOnly).includes('comms/unsub-no-https'));
  assert.ok(rules(httpOnly).includes('comms/unsub-post-invalid'));
});

test('planted: weak MTA-STS and BIMI with p=none DMARC fail closed', () => {
  const f = checkMailAuth({
    ...CLEAN_BULK_MAIL,
    dmarc: { record: 'v=DMARC1; p=none; rua=mailto:dmarc@example.com' },
    mtaSts: { id: 'v1', mode: 'none', maxAgeSeconds: 60, mx: [] },
    bimi: { record: 'v=BIMI1; l=http://insecure.example.com/logo.png' },
  });
  const got = rules(f);
  assert.ok(got.includes('comms/mta-sts-none'));
  assert.ok(got.includes('comms/mta-sts-max-age'));
  assert.ok(got.includes('comms/mta-sts-mx'));
  assert.ok(got.includes('comms/bimi-logo-url'));
  assert.ok(got.includes('comms/bimi-dmarc-unmet'));
});

test('clean multi-channel receipts pass reconciler', () => {
  assert.deepEqual(reconcileReceipts(CLEAN_SENDS, HEALTHY_CHANNELS, createReconcilePolicy(NOW_MS)), []);
});

test('planted: silent drop (sent without providerMessageId) fails closed', () => {
  const silent: SendRecord = {
    id: 'silent-1',
    channel: 'sms',
    criticality: 'transactional',
    sentAtMs: NOW_MS - 10_000,
    status: 'sent',
    attemptCount: 1,
  };
  const got = rules(reconcileReceipts([silent], HEALTHY_CHANNELS, createReconcilePolicy(NOW_MS)));
  assert.ok(got.includes('comms/receipt-silent-drop'));
});

test('planted: unacknowledged send past SLA and failed send without DLQ fail closed', () => {
  const stuck: SendRecord = {
    id: 'stuck-1',
    channel: 'webhook',
    criticality: 'critical',
    sentAtMs: NOW_MS - 180_000,
    status: 'sent',
    providerMessageId: 'wh-99',
    attemptCount: 1,
  };
  const dropped: SendRecord = {
    id: 'fail-1',
    channel: 'email',
    criticality: 'transactional',
    sentAtMs: NOW_MS - 10_000,
    status: 'failed',
    attemptCount: 2,
    deadLettered: false,
  };
  const got = rules(reconcileReceipts([stuck, dropped], HEALTHY_CHANNELS, createReconcilePolicy(NOW_MS)));
  assert.ok(got.includes('comms/receipt-sla-breach'));
  assert.ok(got.includes('comms/receipt-no-dlq'));
});

test('planted: retry storm and single-channel SPOF fail closed', () => {
  const stormSends: SendRecord[] = Array.from({ length: 6 }, (_, i) => ({
    id: `storm-${i}`,
    channel: 'whatsapp',
    criticality: 'transactional',
    sentAtMs: NOW_MS - 5_000 + i * 500,
    status: 'sent',
    providerMessageId: `wa-${i}`,
    attemptCount: 6,
  }));
  const spofChannels: readonly ChannelHealth[] = [
    { channel: 'email', healthy: true, supportsCritical: true },
    { channel: 'sms', healthy: false, supportsCritical: true },
  ];
  const got = rules(reconcileReceipts(stormSends, spofChannels, createReconcilePolicy(NOW_MS)));
  assert.ok(got.includes('comms/receipt-retry-limit'));
  assert.ok(got.includes('comms/receipt-retry-storm'));
  assert.ok(got.includes('comms/receipt-channel-spof'));
});

test('clean human-approved outbound message passes send wall', () => {
  assert.deepEqual(checkHumanSendWall(CLEAN_OUTBOUND), []);
});

test('planted: unapproved autonomous first-contact and bot approver fail closed', () => {
  const { approvedBy: _approvedBy, approvalToken: _approvalToken, ...base } = CLEAN_OUTBOUND;
  const unapproved = checkHumanSendWall({
    ...base,
    firstContact: true,
  });
  assert.ok(rules(unapproved).includes('comms/wall-first-contact-unapproved'));

  const botApproved = checkHumanSendWall({
    ...CLEAN_OUTBOUND,
    approvedBy: 'agent-outreach-bot',
    approvalToken: 'approved-ok',
  });
  assert.ok(rules(botApproved).includes('comms/wall-non-human-approver'));

  const selfApproved = checkHumanSendWall({
    ...CLEAN_OUTBOUND,
    senderAgent: 'alice.ops',
    approvedBy: 'alice.ops',
  });
  assert.ok(rules(selfApproved).includes('comms/wall-self-approval'));
});

test('planted: client local quiet hours and non-UTC timestamp fail closed', () => {
  // 2026-12-29T04:00:00Z is 23:00 in America/New_York (inside 21:00-08:00 quiet window).
  const late = checkHumanSendWall({
    ...CLEAN_OUTBOUND,
    sentAtUtc: '2026-12-29T04:00:00Z',
    clientTimeZone: 'America/New_York',
  });
  assert.ok(rules(late).includes('comms/wall-quiet-hours'));

  // Emergency urgency overrides quiet hours when policy allows it.
  const emergency = checkHumanSendWall({
    ...CLEAN_OUTBOUND,
    sentAtUtc: '2026-12-29T04:00:00Z',
    clientTimeZone: 'America/New_York',
    urgency: 'emergency',
  });
  assert.deepEqual(emergency, []);

  const nonUtc = checkHumanSendWall({
    ...CLEAN_OUTBOUND,
    sentAtUtc: '2026-12-29T10:00:00-05:00',
  });
  assert.ok(rules(nonUtc).includes('comms/wall-non-utc-time'));
});

test('planted: secret, cross-tenant brand, tenant ID, foreign PII, and recipient boundary leaks fail closed', () => {
  const token = `ghp_${'a'.repeat(36)}`;
  const leaky = checkHumanSendWall({
    ...CLEAN_OUTBOUND,
    recipient: 'someone@wrong-domain.example',
    body: `Switching from CompetitorCo (tenant-beta) for secret.person@beta.example with key ${token} and SSN 123-45-6789`,
  });
  const got = rules(leaky);
  assert.ok(got.includes('comms/wall-secret-leak'));
  assert.ok(got.includes('comms/wall-brand-leak'));
  assert.ok(got.includes('comms/wall-tenant-leak'));
  assert.ok(got.includes('comms/wall-pii-leak'));
  assert.ok(got.includes('comms/wall-sensitive-pii'));
  assert.ok(got.includes('comms/wall-recipient-boundary'));
});

test('planted: parked domain allowing senders or DMARC p=none fails closed', () => {
  const badParked = checkMailAuth({
    domain: 'parked.example.com',
    purpose: 'parked',
    spf: { record: 'v=spf1 ip4:203.0.113.10 -all' },
    dmarc: { record: 'v=DMARC1; p=none; rua=mailto:dmarc@example.com' },
  });
  const got = rules(badParked);
  assert.ok(got.includes('comms/spf-parked-allow'));
  assert.ok(got.includes('comms/dmarc-policy-none'));
});

test('planted: delivered send missing ackedAtMs and duplicate send ID fail closed', () => {
  const bad: readonly SendRecord[] = [
    {
      id: 'dup-1',
      channel: 'email',
      criticality: 'transactional',
      sentAtMs: NOW_MS - 5_000,
      status: 'delivered',
      providerMessageId: 'p-1',
      attemptCount: 1,
    },
    {
      id: 'dup-1',
      channel: 'email',
      criticality: 'transactional',
      sentAtMs: NOW_MS - 4_000,
      status: 'sent',
      providerMessageId: 'p-2',
      attemptCount: 1,
    },
  ];
  const got = rules(reconcileReceipts(bad, HEALTHY_CHANNELS, createReconcilePolicy(NOW_MS)));
  assert.ok(got.includes('comms/receipt-missing-ack'));
  assert.ok(got.includes('comms/receipt-duplicate-id'));
});

test('planted: invalid client timezone fails closed while internal message bypasses approval gate', () => {
  const badTz = checkHumanSendWall({ ...CLEAN_OUTBOUND, clientTimeZone: 'Mars/Olympus_Mons' });
  assert.ok(rules(badTz).includes('comms/wall-invalid-timezone'));

  const { approvedBy: _approvedBy, approvalToken: _approvalToken, ...base } = CLEAN_OUTBOUND;
  const internal = checkHumanSendWall({
    ...base,
    audience: 'internal',
    sentAtUtc: '2026-12-29T04:00:00Z',
  });
  assert.deepEqual(internal, []);
});

test('CLI siso-comms-gate exits 0 on clean combined config and 1 on planted fault', () => {
  const dir = mkdtempSync(join(tmpdir(), 'comms-gate-cli-'));
  try {
    const cleanPath = join(dir, 'clean.json');
    writeFileSync(
      cleanPath,
      JSON.stringify({
        mailAuth: { domains: [CLEAN_TX_MAIL, CLEAN_BULK_MAIL] },
        receipts: { sends: CLEAN_SENDS, channels: HEALTHY_CHANNELS },
        sendWall: { messages: [CLEAN_OUTBOUND] },
      }),
    );
    let out = '';
    const okExit = main(['all', '--config', cleanPath, '--now', '2026-12-29T15:00:00Z', '--json'], (t) => {
      out += t;
    });
    assert.equal(okExit, 0);
    const okDoc = parseJson(out);
    assert.ok(isRecord(okDoc) && okDoc['ok'] === true);

    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, JSON.stringify({ ...CLEAN_TX_MAIL, spf: { record: 'v=spf1 +all' } }));
    let badOut = '';
    const badExit = main(['mail-auth', '--config', badPath, '--json'], (t) => {
      badOut += t;
    });
    assert.equal(badExit, 1);
    const badDoc = parseJson(badOut);
    assert.ok(isRecord(badDoc) && badDoc['ok'] === false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
