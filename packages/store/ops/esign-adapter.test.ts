// Tier B tests for the esign (DocuSeal-shaped) Bedrock Software Store adapter: twin lifecycle, fixture, and live HTTP wire.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeCompletionDigest, computeSignatureDigest, createEsignAdapter, createEsignTwin,
  DEFAULT_ESIGN_FIXTURE_PATH, EsignAdapterError, loadEsignTwinFixture, validateEsignTwinFixture,
  type EsignOutboxEvent, type EsignTwinFixture, type SignatureRequest,
} from './esign-adapter.ts';

const READER = { seatId: 'seat-read', capabilities: ['documents.read'] };
const SENDER = { seatId: 'seat-send', capabilities: ['documents.read', 'documents.send'] };
const SIGNER = { seatId: 'seat-sign', capabilities: ['documents.read', 'documents.sign'] };
const FULL = { seatId: 'seat-full', capabilities: ['documents.read', 'documents.send', 'documents.sign'] };

const hasCode = (code: string) => (err: unknown): boolean => err instanceof EsignAdapterError && err.code === code;
const fetchUrl = (input: string | URL | Request): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

function makeClock(startMs = Date.parse('2026-12-10T10:00:00Z')): () => string {
  let current = startMs;
  return () => {
    const iso = new Date(current).toISOString();
    current += 1_000;
    return iso;
  };
}

function makeFixture(): EsignTwinFixture {
  return loadEsignTwinFixture(DEFAULT_ESIGN_FIXTURE_PATH);
}

test('fixture loader: validates synthetic-only esign fixture, digests, and planted faults', () => {
  const fx = makeFixture();
  assert.equal(fx.schema, 'siso.twin-fixture/1');
  assert.equal(fx.block, 'esign');
  assert.equal(fx.syntheticOnly, true);
  assert.equal(fx.upstream, 'docusealco/docuseal');
  assert.equal(fx.documents.length, 2);
  assert.equal(fx.signatureRequests.length, 2);
  const done = fx.signatureRequests[0];
  assert.ok(done);
  assert.equal(done.status, 'completed');
  assert.equal(fx.signatureRequests[1]?.status, 'sent');
  assert.equal(
    done.signers[0]?.signatureDigest,
    computeSignatureDigest(done.id, 'client-demo@example.com', 'Alex Demo'),
  );
  assert.equal(
    done.completionDigest,
    computeCompletionDigest(fx.documents[0]?.bodyDigest ?? '', done.id, done.signers),
  );
  assert.equal(
    done.completionDigest,
    computeCompletionDigest(fx.documents[0]?.bodyDigest ?? '', done.id, [...done.signers].toReversed()),
  );
  assert.equal(
    computeCompletionDigest(fx.documents[0]?.bodyDigest ?? '', done.id, [done.signers[0], done.signers[0]] as typeof done.signers),
    computeCompletionDigest(fx.documents[0]?.bodyDigest ?? '', done.id, [done.signers[0], done.signers[0]] as typeof done.signers),
  );
  for (const req of fx.signatureRequests) {
    for (const s of req.signers) assert.ok(s.email.endsWith('@example.com'));
  }

  const badErr = new EsignAdapterError('BAD_INPUT', 'boom');
  assert.equal(badErr.name, 'EsignAdapterError');

  assert.throws(() => validateEsignTwinFixture(null), hasCode('BAD_INPUT'));
  assert.throws(() => validateEsignTwinFixture({ ...fx, schema: 'wrong/1' }), hasCode('BAD_INPUT'));
  assert.throws(() => validateEsignTwinFixture({ ...fx, block: 'crm' }), hasCode('BAD_INPUT'));
  assert.throws(() => validateEsignTwinFixture({ ...fx, syntheticOnly: false }), hasCode('BAD_INPUT'));
  assert.throws(() => validateEsignTwinFixture({ ...fx, upstream: '' }), hasCode('BAD_INPUT'));
  assert.throws(() => validateEsignTwinFixture({ ...fx, documents: [] }), hasCode('BAD_INPUT'));
  assert.throws(() => validateEsignTwinFixture({ ...fx, signatureRequests: [] }), hasCode('BAD_INPUT'));
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, documents: [fx.documents[0], fx.documents[0]] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, documents: [{ ...fx.documents[0], id: '' }] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, documents: [{ ...fx.documents[0], version: 0 }] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, documents: [{ ...fx.documents[0], status: 'deleted' }] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, documents: [{ ...fx.documents[0], requiredRoles: [] }] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, signatureRequests: [done, done] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, signatureRequests: [{ ...done, id: '' }] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, signatureRequests: [{ ...done, signers: [] }] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, signatureRequests: [{ ...done, documentId: 'missing-doc' }] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({
      ...fx,
      signatureRequests: [{ ...done, signers: [{ ...done.signers[0], id: '' }] }],
    }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({
      ...fx,
      signatureRequests: [{ ...done, signers: [{ ...done.signers[0], status: 'unknown' }] }],
    }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({
      ...fx,
      signatureRequests: [{ ...done, signers: [{ ...done.signers[0], email: 'real@example.org' }] }],
    }),
    hasCode('BAD_INPUT'),
  );
  const parsedDeclined = validateEsignTwinFixture({
    ...fx,
    signatureRequests: [{
      ...fx.signatureRequests[1],
      status: 'declined',
      declineReason: 'needs edit',
      voidReason: 'superseded',
    }],
  });
  assert.equal(parsedDeclined.signatureRequests[0]?.declineReason, 'needs edit');
  assert.equal(parsedDeclined.signatureRequests[0]?.voidReason, 'superseded');
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, signatureRequests: [{ ...done, completedAt: null }] }),
    hasCode('BAD_INPUT'),
  );
  assert.throws(
    () => validateEsignTwinFixture({ ...fx, signatureRequests: [{ ...fx.signatureRequests[1], completedAt: '2026-12-04T09:00:00Z' }] }),
    hasCode('BAD_INPUT'),
  );
});

test('twin mode: RBAC denials, read paths, validation errors, and not-found handling', async () => {
  const twin = createEsignTwin({ now: makeClock() });
  const docs = await twin.listDocuments(READER);
  assert.equal(docs.length, 2);
  assert.equal(docs[0]?.id, 'doc-onboarding-01');
  const detail = await twin.getDocument(READER, 'doc-onboarding-01');
  assert.equal(detail.document.id, 'doc-onboarding-01');
  assert.equal(detail.requests.length, 1);
  assert.equal(detail.requests[0]?.id, 'sigreq-101');

  await assert.rejects(() => twin.listDocuments({ seatId: 'none', capabilities: [] }), hasCode('DENIED'));
  await assert.rejects(() => twin.getDocument({ seatId: 'none', capabilities: [] }, 'doc-onboarding-01'), hasCode('DENIED'));
  await assert.rejects(() => twin.getDocument(READER, 'doc-missing'), hasCode('NOT_FOUND'));

  await assert.rejects(
    () => twin.sendSignatureRequest(READER, {
      documentId: 'doc-onboarding-01',
      signers: [{ role: 'client', email: 'a@example.com', name: 'A' }],
      idempotencyKey: 'send-k1',
    }),
    hasCode('DENIED'),
  );
  await assert.rejects(
    () => twin.recordSignature(SENDER, { requestId: 'sigreq-102', signerEmail: 'staff-demo@example.com', signatureValue: 'S', idempotencyKey: 'sig-k1' }),
    hasCode('DENIED'),
  );
  await assert.rejects(
    () => twin.declineSignatureRequest(SENDER, { requestId: 'sigreq-102', signerEmail: 'staff-demo@example.com', reason: 'no' }),
    hasCode('DENIED'),
  );
  await assert.rejects(() => twin.voidSignatureRequest(SIGNER, { requestId: 'sigreq-102', reason: 'cancel' }), hasCode('DENIED'));
  await assert.rejects(
    () => twin.ingestApprovalApproved(SIGNER, {
      topic: 'approval.request.approved', idempotencyKey: 'apr-k1', approvalId: 'apr-1', payload: { requestId: 'sigreq-102' },
    }),
    hasCode('DENIED'),
  );

  await assert.rejects(
    () => twin.sendSignatureRequest(SENDER, {
      documentId: 'doc-onboarding-01',
      signers: [],
      idempotencyKey: 'send-k2',
    }),
    hasCode('BAD_INPUT'),
  );
  await assert.rejects(
    () => twin.sendSignatureRequest(SENDER, {
      documentId: 'doc-onboarding-01',
      signers: [
        { role: 'client', email: 'dup@example.com', name: 'A' },
        { role: 'director', email: 'DUP@example.com', name: 'B' },
      ],
      idempotencyKey: 'send-k3',
    }),
    hasCode('BAD_INPUT'),
  );
  await assert.rejects(
    () => twin.sendSignatureRequest(SENDER, {
      documentId: 'doc-onboarding-01',
      signers: [{ role: 'client', email: 'bad-email', name: 'A' }],
      idempotencyKey: 'send-k4',
    }),
    hasCode('BAD_INPUT'),
  );
  await assert.rejects(
    () => twin.sendSignatureRequest(SENDER, {
      documentId: 'doc-onboarding-01',
      signers: [{ role: 'client', email: 'ok@example.com', name: 'A' }],
      idempotencyKey: 'x',
    }),
    hasCode('BAD_INPUT'),
  );
  await assert.rejects(
    () => twin.sendSignatureRequest(SENDER, {
      documentId: 'doc-missing',
      signers: [{ role: 'client', email: 'ok@example.com', name: 'A' }],
      idempotencyKey: 'send-k5',
    }),
    hasCode('NOT_FOUND'),
  );
  await assert.rejects(
    () => twin.recordSignature(SIGNER, { requestId: 'missing', signerEmail: 'a@example.com', signatureValue: 'Sig', idempotencyKey: 'sig-k2' }),
    hasCode('NOT_FOUND'),
  );
  await assert.rejects(
    () => twin.recordSignature(SIGNER, { requestId: 'sigreq-102', signerEmail: 'other@example.com', signatureValue: 'Sig', idempotencyKey: 'sig-k3' }),
    hasCode('NOT_FOUND'),
  );
  await assert.rejects(
    () => twin.declineSignatureRequest(SIGNER, { requestId: 'sigreq-102', signerEmail: 'other@example.com', reason: 'nope' }),
    hasCode('NOT_FOUND'),
  );
  await assert.rejects(
    () => twin.declineSignatureRequest(SIGNER, { requestId: 'sigreq-102', signerEmail: 'staff-demo@example.com', reason: '   ' }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('reason'),
  );
  await assert.rejects(
    () => twin.sendSignatureRequest(SENDER, {
      documentId: 'doc-onboarding-01',
      signers: [{ role: '  ', email: 'ok@example.com', name: 'A' }],
      idempotencyKey: 'send-role',
    }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('signer.role'),
  );
  await assert.rejects(
    () => twin.recordSignature(SIGNER, {
      requestId: 'sigreq-102', signerEmail: 'staff-demo@example.com', signatureValue: '  ', idempotencyKey: 'sig-empty',
    }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('signatureValue'),
  );
  await assert.rejects(
    () => twin.voidSignatureRequest(SENDER, { requestId: 'sigreq-102', reason: '  ' }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('reason'),
  );
  await assert.rejects(
    () => twin.ingestApprovalApproved(SENDER, {
      topic: 'approval.request.approved', idempotencyKey: 'apr-empty', approvalId: '  ', payload: { requestId: 'sigreq-102' },
    }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('approvalId'),
  );
  await assert.rejects(
    () => twin.ingestApprovalApproved(SENDER, {
      topic: 'approval.request.approved', idempotencyKey: 'apr-reqe', approvalId: 'apr-1', payload: { requestId: '  ' },
    }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('payload.requestId'),
  );
  await assert.rejects(() => twin.voidSignatureRequest(SENDER, { requestId: 'missing', reason: 'nope' }), hasCode('NOT_FOUND'));
});

test('twin mode: multi-signer pending -> sent -> partially_signed -> completed with idempotency and outbox event', async () => {
  const events: EsignOutboxEvent[] = [];
  const twin = createEsignAdapter({ mode: 'twin', now: makeClock(), onOutboxEvent: (ev) => events.push(ev) });

  const pending = await twin.sendSignatureRequest(FULL, {
    documentId: 'doc-onboarding-01',
    subject: 'Master Agreement',
    signers: [
      { role: 'client', email: 'Client-One@example.com', name: 'Client One' },
      { role: 'director', email: 'director-one@example.com', name: 'Director One' },
    ],
    idempotencyKey: 'send-k1',
    dispatch: false,
  });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.id, 'sigreq-3');
  assert.equal(pending.approvalId, null);
  assert.equal(pending.declineReason, null);
  assert.equal(pending.voidReason, null);
  assert.equal(pending.signers[0]?.email, 'client-one@example.com');

  const directSent = await twin.sendSignatureRequest(FULL, {
    documentId: 'doc-staff-02',
    signers: [{ role: 'staff', email: 'direct@example.com', name: 'Direct Signer' }],
    idempotencyKey: 'send-direct',
  });
  assert.equal(directSent.status, 'sent');
  assert.equal(directSent.id, 'sigreq-4');

  const replayedSend = await twin.sendSignatureRequest(FULL, {
    documentId: 'doc-onboarding-01',
    subject: 'Master Agreement',
    signers: [
      { role: 'client', email: 'client-one@example.com', name: 'Client One' },
      { role: 'director', email: 'director-one@example.com', name: 'Director One' },
    ],
    idempotencyKey: 'send-k1',
    dispatch: false,
  });
  assert.equal(replayedSend.id, pending.id);

  await assert.rejects(
    () => twin.sendSignatureRequest(FULL, {
      documentId: 'doc-onboarding-01',
      subject: 'Tampered Subject',
      signers: [{ role: 'client', email: 'client-one@example.com', name: 'Client One' }],
      idempotencyKey: 'send-k1',
      dispatch: false,
    }),
    hasCode('IDEMPOTENCY_CONFLICT'),
  );

  await assert.rejects(
    () => twin.recordSignature(SIGNER, {
      requestId: pending.id, signerEmail: 'client-one@example.com', signatureValue: 'Alex', idempotencyKey: 'sig-early',
    }),
    hasCode('INVALID_STATE'),
  );
  await assert.rejects(
    () => twin.declineSignatureRequest(SIGNER, { requestId: pending.id, signerEmail: 'client-one@example.com', reason: 'not sent' }),
    hasCode('INVALID_STATE'),
  );

  const dispatched = await twin.ingestApprovalApproved(SENDER, {
    topic: 'approval.request.approved',
    idempotencyKey: 'apr-k1',
    approvalId: 'apr-301',
    payload: { requestId: pending.id },
  });
  assert.equal(dispatched.status, 'sent');
  assert.equal(dispatched.approvalId, 'apr-301');

  const replayedDispatch = await twin.ingestApprovalApproved(SENDER, {
    topic: 'approval.request.approved',
    idempotencyKey: 'apr-k1',
    approvalId: 'apr-301',
    payload: { requestId: pending.id },
  });
  assert.equal(replayedDispatch.id, dispatched.id);

  await assert.rejects(
    () => twin.ingestApprovalApproved(SENDER, {
      topic: 'approval.request.approved',
      idempotencyKey: 'apr-k1',
      approvalId: 'apr-999',
      payload: { requestId: pending.id },
    }),
    hasCode('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    () => twin.ingestApprovalApproved(SENDER, {
      topic: 'approval.request.approved',
      idempotencyKey: 'apr-k2',
      approvalId: 'apr-302',
      payload: { requestId: pending.id },
    }),
    hasCode('INVALID_STATE'),
  );
  await assert.rejects(
    () => twin.ingestApprovalApproved(SENDER, {
      topic: 'approval.request.approved',
      idempotencyKey: 'send-k1',
      approvalId: 'apr-303',
      payload: { requestId: pending.id },
    }),
    hasCode('IDEMPOTENCY_CONFLICT'),
  );

  const partial = await twin.recordSignature(SIGNER, {
    requestId: pending.id, signerEmail: 'client-one@example.com', signatureValue: 'Client One Sig', idempotencyKey: 'sig-k1',
  });
  assert.equal(partial.status, 'partially_signed');
  assert.notEqual(partial.updatedAt, dispatched.updatedAt);
  assert.equal(
    partial.signers[0]?.signatureDigest,
    computeSignatureDigest(pending.id, 'client-one@example.com', 'Client One Sig'),
  );
  assert.equal(partial.completedAt, null);
  assert.equal(partial.completionDigest, null);
  assert.equal(events.length, 0);

  const replayedSig = await twin.recordSignature(SIGNER, {
    requestId: pending.id, signerEmail: 'client-one@example.com', signatureValue: 'Client One Sig', idempotencyKey: 'sig-k1',
  });
  assert.equal(replayedSig.signers[0]?.signatureDigest, partial.signers[0]?.signatureDigest);
  assert.equal(events.length, 0);

  await assert.rejects(
    () => twin.recordSignature(SIGNER, {
      requestId: pending.id, signerEmail: 'client-one@example.com', signatureValue: 'Different Sig', idempotencyKey: 'sig-k1',
    }),
    hasCode('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    () => twin.recordSignature(SIGNER, {
      requestId: pending.id, signerEmail: 'client-one@example.com', signatureValue: 'Repeat Sig', idempotencyKey: 'sig-k2',
    }),
    hasCode('INVALID_STATE'),
  );

  const completed = await twin.recordSignature(SIGNER, {
    requestId: pending.id, signerEmail: 'director-one@example.com', signatureValue: 'Director One Sig', idempotencyKey: 'sig-k3',
  });
  assert.equal(completed.status, 'completed');
  assert.ok(completed.completedAt);
  const doc = (await twin.getDocument(READER, 'doc-onboarding-01')).document;
  assert.equal(completed.completionDigest, computeCompletionDigest(doc.bodyDigest, completed.id, completed.signers));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    topic: 'esign.document.completed',
    idempotencyKey: `esign.document.completed:${completed.id}`,
    payload: {
      requestId: completed.id,
      documentId: 'doc-onboarding-01',
      templateId: 'tpl-onboarding-nda',
      documentDigest: doc.bodyDigest,
      completionDigest: completed.completionDigest,
      signerCount: 2,
      completedAt: completed.completedAt,
    },
  });

  await assert.rejects(
    () => twin.recordSignature(SIGNER, {
      requestId: completed.id, signerEmail: 'director-one@example.com', signatureValue: 'Late', idempotencyKey: 'sig-k4',
    }),
    hasCode('INVALID_STATE'),
  );
  await assert.rejects(
    () => twin.declineSignatureRequest(SIGNER, { requestId: completed.id, signerEmail: 'director-one@example.com', reason: 'too late' }),
    hasCode('INVALID_STATE'),
  );
  await assert.rejects(() => twin.voidSignatureRequest(SENDER, { requestId: completed.id, reason: 'too late' }), hasCode('INVALID_STATE'));
});

test('twin mode: approval event creation path, decline terminal lock, and void terminal lock', async () => {
  const twin = createEsignTwin({ now: makeClock() });

  await assert.rejects(
    () => twin.ingestApprovalApproved(SENDER, {
      topic: 'other.topic' as 'approval.request.approved',
      idempotencyKey: 'apr-bad1',
      approvalId: 'apr-bad',
      payload: { requestId: 'sigreq-102' },
    }),
    hasCode('BAD_INPUT'),
  );
  await assert.rejects(
    () => twin.ingestApprovalApproved(SENDER, {
      topic: 'approval.request.approved',
      idempotencyKey: 'apr-bad2',
      approvalId: 'apr-bad',
      payload: {},
    }),
    hasCode('BAD_INPUT'),
  );

  const createdFromApproval = await twin.ingestApprovalApproved(SENDER, {
    topic: 'approval.request.approved',
    idempotencyKey: 'apr-new1',
    approvalId: 'apr-400',
    payload: {
      documentId: 'doc-staff-02',
      subject: 'Approved Staff Terms',
      signers: [{ role: 'staff', email: 'hire@example.com', name: 'New Hire' }],
    },
  });
  assert.equal(createdFromApproval.status, 'sent');
  assert.equal(createdFromApproval.approvalId, 'apr-400');
  assert.equal(createdFromApproval.subject, 'Approved Staff Terms');

  const declined = await twin.declineSignatureRequest(SIGNER, {
    requestId: createdFromApproval.id,
    signerEmail: 'hire@example.com',
    reason: 'Clause revision requested',
  });
  assert.equal(declined.status, 'declined');
  assert.equal(declined.declineReason, 'Clause revision requested');
  assert.equal(declined.signers[0]?.status, 'declined');
  await assert.rejects(
    () => twin.voidSignatureRequest(SENDER, { requestId: declined.id, reason: 'already declined' }),
    hasCode('INVALID_STATE'),
  );

  const voided = await twin.voidSignatureRequest(SENDER, { requestId: 'sigreq-102', reason: 'Superseded version' });
  assert.equal(voided.status, 'voided');
  assert.equal(voided.voidReason, 'Superseded version');
  await assert.rejects(
    () => twin.recordSignature(SIGNER, {
      requestId: voided.id, signerEmail: 'staff-demo@example.com', signatureValue: 'Sig', idempotencyKey: 'sig-voided',
    }),
    hasCode('INVALID_STATE'),
  );
  await assert.rejects(
    () => twin.declineSignatureRequest(SIGNER, { requestId: voided.id, signerEmail: 'staff-demo@example.com', reason: 'already voided' }),
    hasCode('INVALID_STATE'),
  );
});

test('live mode: URL validation, DocuSeal HTTP wire, body cancel on errors, timeout, and completion event', async (t) => {
  assert.throws(() => createEsignAdapter({ mode: 'live' }), hasCode('MISCONFIGURED'));
  assert.throws(() => createEsignAdapter({ mode: 'live', liveBaseUrl: 'not-a-url' }), hasCode('MISCONFIGURED'));
  assert.throws(() => createEsignAdapter({ mode: 'live', liveBaseUrl: 'http://esign.example.com' }), hasCode('MISCONFIGURED'));
  assert.throws(() => createEsignAdapter({ mode: 'live', liveBaseUrl: 'https://user:pass@esign.example.com' }), hasCode('MISCONFIGURED'));

  const envName = 'SISO_TEST_ESIGN_TOKEN';
  const prior = process.env[envName];
  process.env[envName] = 'test-token-1';
  t.after(() => {
    if (prior === undefined) delete process.env[envName];
    else process.env[envName] = prior;
  });

  const fx = makeFixture();
  const doc = fx.documents[0];
  const baseOpen: SignatureRequest = fx.signatureRequests[1] as SignatureRequest;
  const reqOpen: SignatureRequest = {
    ...baseOpen,
    signers: baseOpen.signers.map((s) => ({ ...s, email: 'staff-live@example.org' })),
  };
  const baseDone: SignatureRequest = fx.signatureRequests[0] as SignatureRequest;
  const reqDone: SignatureRequest = {
    ...baseDone,
    signers: baseDone.signers.map((s) => ({ ...s, email: 'client-live@example.org' })),
  };
  assert.ok(doc);

  const calls: Array<{
    url: string; method: string; contentType: string | null; auth: string | null; idem: string | null; redirect: string | undefined; body: string;
  }> = [];
  let cancelCount = 0;
  let nextErrorStatus: number | null = null;
  let nextArrayShape = false;
  let nextBadShape = false;
  let forceTimeout = false;

  const mockErrorResponse = (status: number): Response => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('upstream error'));
        controller.close();
      },
      cancel() {
        cancelCount += 1;
      },
    });
    return new Response(stream, { status });
  };

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = fetchUrl(input);
    const hdrs = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      contentType: hdrs.get('content-type'),
      auth: hdrs.get('X-Auth-Token'),
      idem: hdrs.get('idempotency-key'),
      redirect: init?.redirect,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    assert.ok(init?.signal instanceof AbortSignal);
    if (forceTimeout) throw new DOMException('timed out', 'TimeoutError');
    if (nextErrorStatus !== null) {
      const s = nextErrorStatus;
      nextErrorStatus = null;
      return mockErrorResponse(s);
    }
    if (url.endsWith('/api/templates')) {
      const body = nextBadShape ? {} : nextArrayShape ? [doc] : { data: [doc] };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (url.includes('/api/templates/')) {
      return new Response(JSON.stringify(doc), { status: 200 });
    }
    if (url.includes('/api/submissions?template_id=')) {
      return new Response(JSON.stringify(nextBadShape ? {} : { data: [reqOpen] }), { status: 200 });
    }
    if (url.endsWith('/api/submissions')) {
      return new Response(JSON.stringify(reqOpen), { status: 201 });
    }
    if (url.endsWith('/sign')) {
      return new Response(JSON.stringify({ ...reqDone, documentDigest: doc.bodyDigest }), { status: 200 });
    }
    if (url.endsWith('/decline')) {
      return new Response(JSON.stringify({ ...reqOpen, status: 'declined', declineReason: 'no' }), { status: 200 });
    }
    if (url.endsWith('/dispatch')) {
      return new Response(JSON.stringify({ ...reqOpen, status: 'sent', approvalId: 'apr-9' }), { status: 200 });
    }
    if (init?.method === 'DELETE') {
      return new Response(JSON.stringify({ ...reqOpen, status: 'voided', voidReason: 'done' }), { status: 200 });
    }
    return mockErrorResponse(404);
  });

  const events: EsignOutboxEvent[] = [];
  const live = createEsignAdapter({
    mode: 'live',
    liveBaseUrl: 'https://esign.example.com/',
    apiTokenEnv: envName,
    timeoutMs: 2_000,
    onOutboxEvent: (ev) => events.push(ev),
  });

  assert.equal((await live.listDocuments(READER)).length, 1);
  nextArrayShape = true;
  assert.equal((await live.listDocuments(READER)).length, 1);
  nextBadShape = true;
  await assert.rejects(() => live.listDocuments(READER), hasCode('UPSTREAM'));
  await assert.rejects(() => live.getDocument(READER, doc.id), hasCode('UPSTREAM'));
  nextBadShape = false;
  const detail = await live.getDocument(READER, doc.id);
  assert.equal(detail.document.id, doc.id);
  assert.equal(detail.requests.length, 1);

  const callsBeforeSend = calls.length;
  const sent = await live.sendSignatureRequest(SENDER, {
    documentId: doc.id,
    subject: 'Wire NDA',
    signers: [{ role: 'client', email: 'wire@example.com', name: 'Wire User' }],
    idempotencyKey: 'live-send-1',
    approvalId: 'apr-1',
  });
  assert.equal(sent.id, reqOpen.id);
  const sentReplay = await live.sendSignatureRequest(SENDER, {
    documentId: doc.id,
    subject: 'Wire NDA',
    signers: [{ role: 'client', email: 'wire@example.com', name: 'Wire User' }],
    idempotencyKey: 'live-send-1',
    approvalId: 'apr-1',
  });
  assert.equal(sentReplay.id, reqOpen.id);
  assert.equal(calls.length, callsBeforeSend + 1);
  const sendCall = calls.find((c) => c.url.endsWith('/api/submissions'));
  assert.ok(sendCall);
  assert.equal(sendCall.method, 'POST');
  assert.equal(sendCall.idem, 'live-send-1');
  const sendBody = JSON.parse(sendCall.body) as {
    send_email: boolean; approval_id: string; submitters: Array<{ email: string }>;
  };
  assert.equal(sendBody.send_email, true);
  assert.equal(sendBody.approval_id, 'apr-1');
  assert.equal(sendBody.submitters[0]?.email, 'wire@example.com');
  await assert.rejects(
    () => live.sendSignatureRequest(SENDER, {
      documentId: doc.id,
      subject: 'Different NDA',
      signers: [{ role: 'client', email: 'wire@example.com', name: 'Wire User' }],
      idempotencyKey: 'live-send-1',
    }),
    hasCode('IDEMPOTENCY_CONFLICT'),
  );

  const callsBeforeSign = calls.length;
  const signed = await live.recordSignature(SIGNER, {
    requestId: reqDone.id, signerEmail: 'client-live@example.org', signatureValue: 'Sig Wire', idempotencyKey: 'live-sig-1',
  });
  assert.equal(signed.status, 'completed');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.payload.documentDigest, doc.bodyDigest);
  const signedReplay = await live.recordSignature(SIGNER, {
    requestId: reqDone.id, signerEmail: 'client-live@example.org', signatureValue: 'Sig Wire', idempotencyKey: 'live-sig-1',
  });
  assert.equal(signedReplay.id, reqDone.id);
  assert.equal(calls.length, callsBeforeSign + 1);
  const signCall = calls.find((c) => c.url.endsWith('/sign'));
  assert.ok(signCall);
  assert.equal(signCall.method, 'POST');
  const signBody = JSON.parse(signCall.body) as { signer_email: string; signature_digest: string };
  assert.equal(signBody.signer_email, 'client-live@example.org');
  assert.equal(signBody.signature_digest, computeSignatureDigest(reqDone.id, 'client-live@example.org', 'Sig Wire'));

  const declined = await live.declineSignatureRequest(SIGNER, {
    requestId: reqOpen.id, signerEmail: 'staff-live@example.org', reason: 'no',
  });
  assert.equal(declined.status, 'declined');
  const declineCall = calls.find((c) => c.url.endsWith('/decline'));
  assert.ok(declineCall);
  assert.equal(declineCall.method, 'POST');
  assert.deepEqual(JSON.parse(declineCall.body), { signer_email: 'staff-live@example.org', reason: 'no' });

  const voided = await live.voidSignatureRequest(SENDER, { requestId: reqOpen.id, reason: 'done' });
  assert.equal(voided.status, 'voided');

  const callsBeforeDispatch = calls.length;
  const dispatched = await live.ingestApprovalApproved(SENDER, {
    topic: 'approval.request.approved', idempotencyKey: 'live-apr-1', approvalId: 'apr-9', payload: { requestId: reqOpen.id },
  });
  assert.equal(dispatched.approvalId, 'apr-9');
  await live.ingestApprovalApproved(SENDER, {
    topic: 'approval.request.approved', idempotencyKey: 'live-apr-1', approvalId: 'apr-9', payload: { requestId: reqOpen.id },
  });
  assert.equal(calls.length, callsBeforeDispatch + 1);
  const dispatchCall = calls.find((c) => c.url.endsWith('/dispatch'));
  assert.ok(dispatchCall);
  assert.equal(dispatchCall.method, 'POST');
  assert.deepEqual(JSON.parse(dispatchCall.body), { approval_id: 'apr-9' });
  await assert.rejects(
    () => live.ingestApprovalApproved(SENDER, {
      topic: 'approval.request.approved', idempotencyKey: 'live-send-1', approvalId: 'apr-9', payload: { requestId: reqOpen.id },
    }),
    hasCode('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    () => live.ingestApprovalApproved(SENDER, {
      topic: 'approval.request.approved', idempotencyKey: 'live-apr-bad', approvalId: 'apr-9', payload: { documentId: doc.id },
    }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('payload.requestId'),
  );

  const callsBeforeApprovedCreate = calls.length;
  const approvedCreate = await live.ingestApprovalApproved(SENDER, {
    topic: 'approval.request.approved',
    idempotencyKey: 'live-apr-2',
    approvalId: 'apr-10',
    payload: { documentId: doc.id, signers: [{ role: 'client', email: 'wire2@example.com', name: 'Wire Two' }] },
  });
  assert.equal(approvedCreate.id, reqOpen.id);
  const approvedBody = JSON.parse(calls[callsBeforeApprovedCreate]?.body ?? '{}') as { send_email: boolean; approval_id: string };
  assert.equal(approvedBody.send_email, true);
  assert.equal(approvedBody.approval_id, 'apr-10');

  assert.ok(calls.every((c) => c.auth === 'test-token-1' && c.redirect === 'manual' && c.contentType === 'application/json'));
  assert.ok(calls.filter((c) => c.url.includes('/api/templates')).every((c) => c.method === 'GET'));
  assert.ok(calls.filter((c) => c.url.includes('/api/submissions?template_id=')).every((c) => c.method === 'GET'));
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.includes('reason=done')));

  await assert.rejects(
    () => live.getDocument(READER, '  '),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('documentId'),
  );
  await assert.rejects(
    () => live.sendSignatureRequest(SENDER, {
      documentId: '  ', signers: [{ role: 'client', email: 'w@example.com', name: 'W' }], idempotencyKey: 'live-bad-doc',
    }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('documentId'),
  );
  await assert.rejects(
    () => live.recordSignature(SIGNER, {
      requestId: '  ', signerEmail: 'w@example.com', signatureValue: 'Sig', idempotencyKey: 'live-bad-req',
    }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('requestId'),
  );
  await assert.rejects(
    () => live.recordSignature(SIGNER, {
      requestId: reqOpen.id, signerEmail: 'w@example.com', signatureValue: '  ', idempotencyKey: 'live-bad-sig',
    }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('signatureValue'),
  );
  await assert.rejects(
    () => live.declineSignatureRequest(SIGNER, { requestId: '  ', signerEmail: 'w@example.com', reason: 'no' }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('requestId'),
  );
  await assert.rejects(
    () => live.declineSignatureRequest(SIGNER, { requestId: reqOpen.id, signerEmail: 'w@example.com', reason: '  ' }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('reason'),
  );
  await assert.rejects(
    () => live.voidSignatureRequest(SENDER, { requestId: '  ', reason: 'done' }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('requestId'),
  );
  await assert.rejects(
    () => live.voidSignatureRequest(SENDER, { requestId: reqOpen.id, reason: '  ' }),
    (err: unknown) => hasCode('BAD_INPUT')(err) && err instanceof Error && err.message.includes('reason'),
  );

  const matrix: ReadonlyArray<readonly [number, string]> = [
    [401, 'DENIED'],
    [403, 'DENIED'],
    [404, 'NOT_FOUND'],
    [409, 'INVALID_STATE'],
    [400, 'BAD_INPUT'],
    [422, 'BAD_INPUT'],
    [302, 'UPSTREAM'],
    [500, 'UPSTREAM'],
  ];
  for (const [status, expectedCode] of matrix) {
    nextErrorStatus = status;
    await assert.rejects(
      () => live.listDocuments(READER),
      (err: unknown) => hasCode(expectedCode)(err) && err instanceof Error && err.message.includes('failed listing templates'),
    );
  }
  assert.equal(cancelCount, matrix.length);

  forceTimeout = true;
  await assert.rejects(() => live.listDocuments(READER), { name: 'TimeoutError' });
  forceTimeout = false;

  const loopback = createEsignAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:4321' });
  const local = createEsignAdapter({ mode: 'live', liveBaseUrl: 'http://localhost:4321' });
  assert.equal((await loopback.listDocuments(READER)).length, 1);
  assert.equal((await local.listDocuments(READER)).length, 1);
  assert.equal(calls.at(-1)?.auth, null);
});
