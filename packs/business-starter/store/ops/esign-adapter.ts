// Reference OSS Adapter: `esign` (DocuSeal AGPL-3.0 unmodified container service) with twin -> live switch.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord, parseJson } from '../../../../packages/contract/contract.api.ts';

export type AdapterMode = 'twin' | 'live';
export type EsignCapability = 'documents.read' | 'documents.send' | 'documents.sign';
export type EsignErrorCode =
  | 'DENIED' | 'NOT_FOUND' | 'BAD_INPUT' | 'INVALID_STATE' | 'IDEMPOTENCY_CONFLICT' | 'UPSTREAM' | 'MISCONFIGURED';
export type EsignDocumentStatus = 'active' | 'archived';
export type SignatureRequestStatus = 'pending' | 'sent' | 'partially_signed' | 'completed' | 'declined' | 'voided';
export type SignerStatus = 'pending' | 'signed' | 'declined';

export interface ActorContext {
  readonly seatId: string;
  readonly capabilities: readonly string[];
}

export interface EsignDocument {
  readonly id: string;
  readonly templateId: string;
  readonly title: string;
  readonly version: number;
  readonly bodyDigest: string;
  readonly status: EsignDocumentStatus;
  readonly requiredRoles: readonly string[];
  readonly createdAt: string;
}

export interface EsignSigner {
  readonly id: string;
  readonly role: string;
  readonly email: string;
  readonly name: string;
  readonly status: SignerStatus;
  readonly signedAt: string | null;
  readonly signatureDigest: string | null;
}

export interface SignatureRequest {
  readonly id: string;
  readonly documentId: string;
  readonly templateId: string;
  readonly subject: string;
  readonly status: SignatureRequestStatus;
  readonly approvalId: string | null;
  readonly signers: readonly EsignSigner[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly completionDigest: string | null;
  readonly declineReason: string | null;
  readonly voidReason: string | null;
}

export interface EsignDocumentDetail {
  readonly document: EsignDocument;
  readonly requests: readonly SignatureRequest[];
}

export interface SignerInput {
  readonly role: string;
  readonly email: string;
  readonly name: string;
}

export interface SendSignatureRequestInput {
  readonly documentId: string;
  readonly subject?: string;
  readonly signers: readonly SignerInput[];
  readonly idempotencyKey: string;
  readonly approvalId?: string;
  readonly dispatch?: boolean;
}

export interface RecordSignatureInput {
  readonly requestId: string;
  readonly signerEmail: string;
  readonly signatureValue: string;
  readonly idempotencyKey: string;
}

export interface DeclineSignatureRequestInput {
  readonly requestId: string;
  readonly signerEmail: string;
  readonly reason: string;
}

export interface VoidSignatureRequestInput {
  readonly requestId: string;
  readonly reason: string;
}

export interface ApprovalApprovedEvent {
  readonly topic: 'approval.request.approved';
  readonly idempotencyKey: string;
  readonly approvalId: string;
  readonly payload: {
    readonly requestId?: string;
    readonly documentId?: string;
    readonly subject?: string;
    readonly signers?: readonly SignerInput[];
  };
}

export interface EsignCompletedPayload {
  readonly requestId: string;
  readonly documentId: string;
  readonly templateId: string;
  readonly documentDigest: string;
  readonly completionDigest: string;
  readonly signerCount: number;
  readonly completedAt: string;
}

export interface EsignOutboxEvent {
  readonly topic: 'esign.document.completed';
  readonly idempotencyKey: string;
  readonly payload: EsignCompletedPayload;
}

export interface EsignTwinFixture {
  readonly schema: 'siso.twin-fixture/1';
  readonly block: 'esign';
  readonly syntheticOnly: true;
  readonly upstream: string;
  readonly documents: readonly EsignDocument[];
  readonly signatureRequests: readonly SignatureRequest[];
}

export interface EsignConfig {
  readonly mode: AdapterMode;
  readonly fixture?: EsignTwinFixture;
  readonly fixturePath?: string;
  readonly liveBaseUrl?: string;
  readonly apiTokenEnv?: string;
  readonly timeoutMs?: number;
  readonly now?: () => string;
  readonly onOutboxEvent?: (ev: EsignOutboxEvent) => void;
}

export interface EsignPort {
  listDocuments(actor: ActorContext): Promise<readonly EsignDocument[]>;
  getDocument(actor: ActorContext, documentId: string): Promise<EsignDocumentDetail>;
  sendSignatureRequest(actor: ActorContext, input: SendSignatureRequestInput): Promise<SignatureRequest>;
  recordSignature(actor: ActorContext, input: RecordSignatureInput): Promise<SignatureRequest>;
  declineSignatureRequest(actor: ActorContext, input: DeclineSignatureRequestInput): Promise<SignatureRequest>;
  voidSignatureRequest(actor: ActorContext, input: VoidSignatureRequestInput): Promise<SignatureRequest>;
  ingestApprovalApproved(actor: ActorContext, event: ApprovalApprovedEvent): Promise<SignatureRequest>;
}

export class EsignAdapterError extends Error {
  readonly code: EsignErrorCode;
  constructor(code: EsignErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'EsignAdapterError';
    this.code = code;
  }
}

export const DEFAULT_ESIGN_FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'twins', 'esign', 'fixture.json',
);

const TERMINAL_STATUSES = new Set<SignatureRequestStatus>(['completed', 'declined', 'voided']);
const DOC_STATUSES = new Set<EsignDocumentStatus>(['active', 'archived']);
const REQ_STATUSES = new Set<SignatureRequestStatus>(['pending', 'sent', 'partially_signed', 'completed', 'declined', 'voided']);
const SIGNER_STATUSES = new Set<SignerStatus>(['pending', 'signed', 'declined']);
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{4,80}$/;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_REASON_LEN = 500;

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');
const normEmail = (email: string): string => email.trim().toLowerCase();
const nonEmptyStr = (v: unknown): string => (typeof v === 'string' && v.trim() !== '' ? v.trim() : '');
const nullableStr = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const cmpEmail = (a: { readonly email: string }, b: { readonly email: string }): number =>
  a.email < b.email ? -1 : a.email > b.email ? 1 : 0;

/** Deterministic SHA-256 digest of a single signer's signature on a request. */
export function computeSignatureDigest(requestId: string, signerEmail: string, signatureValue: string): string {
  return sha256Hex(`${requestId}\u0000${normEmail(signerEmail)}\u0000${signatureValue}`);
}

/** Deterministic SHA-256 digest sealing the document digest and every signer's signature record. */
export function computeCompletionDigest(documentDigest: string, requestId: string, signers: readonly EsignSigner[]): string {
  const canonical = signers
    .map((s) => ({ email: normEmail(s.email), role: s.role, signatureDigest: s.signatureDigest, signedAt: s.signedAt }))
    .toSorted(cmpEmail);
  return sha256Hex(JSON.stringify({ documentDigest, requestId, signers: canonical }));
}

function requireCap(actor: ActorContext, cap: EsignCapability): void {
  if (!actor.capabilities.includes(cap)) {
    throw new EsignAdapterError('DENIED', `seat "${actor.seatId}" lacks required capability "${cap}".`);
  }
}

function requireText(value: string, field: string, maxLen = 200): string {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > maxLen) {
    throw new EsignAdapterError('BAD_INPUT', `${field} must be 1..${maxLen} non-blank chars.`);
  }
  return trimmed;
}

function requireKey(key: string): string {
  if (!IDEM_KEY_RE.test(key)) {
    throw new EsignAdapterError('BAD_INPUT', 'idempotencyKey must be 4..80 of [A-Za-z0-9._:-].');
  }
  return key;
}

function requireEmail(email: string): string {
  const normalized = normEmail(email);
  if (!EMAIL_RE.test(normalized)) {
    throw new EsignAdapterError('BAD_INPUT', `invalid signer email "${email}".`);
  }
  return normalized;
}

function normalizeSigners(inputs: readonly SignerInput[]): readonly SignerInput[] {
  if (inputs.length === 0) throw new EsignAdapterError('BAD_INPUT', 'at least one signer is required.');
  const seen = new Set<string>();
  return inputs.map((s) => {
    const email = requireEmail(s.email);
    if (seen.has(email)) throw new EsignAdapterError('BAD_INPUT', `duplicate signer email "${email}".`);
    seen.add(email);
    return { role: requireText(s.role, 'signer.role'), email, name: requireText(s.name, 'signer.name') };
  });
}

function parseDocument(raw: unknown): EsignDocument {
  if (!isRecord(raw)) throw new EsignAdapterError('BAD_INPUT', 'document entry must be a JSON object.');
  const id = nonEmptyStr(raw['id']);
  const templateId = nonEmptyStr(raw['templateId']);
  const title = nonEmptyStr(raw['title']);
  const bodyDigest = nonEmptyStr(raw['bodyDigest']);
  const createdAt = nonEmptyStr(raw['createdAt']);
  const status = raw['status'];
  const version = raw['version'];
  const parties = raw['requiredRoles'];
  if (!id || !templateId || !title || !bodyDigest || !createdAt) {
    throw new EsignAdapterError('BAD_INPUT', 'document missing required string field.');
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new EsignAdapterError('BAD_INPUT', `document "${id}" version must be a positive integer.`);
  }
  if (typeof status !== 'string' || !DOC_STATUSES.has(status as EsignDocumentStatus)) {
    throw new EsignAdapterError('BAD_INPUT', `document "${id}" has invalid status.`);
  }
  if (!Array.isArray(parties) || parties.length === 0 || !parties.every((r) => typeof r === 'string' && r.trim() !== '')) {
    throw new EsignAdapterError('BAD_INPUT', `document "${id}" requiredRoles must be a non-empty string array.`);
  }
  return { id, templateId, title, version, bodyDigest, status: status as EsignDocumentStatus, requiredRoles: [...parties], createdAt };
}

function parseSigner(raw: unknown, requireSyntheticEmail: boolean): EsignSigner {
  if (!isRecord(raw)) throw new EsignAdapterError('BAD_INPUT', 'signer entry must be a JSON object.');
  const id = nonEmptyStr(raw['id']);
  const role = nonEmptyStr(raw['role']);
  const name = nonEmptyStr(raw['name']);
  const rawEmail = nonEmptyStr(raw['email']);
  const status = raw['status'];
  if (!id || !role || !name || !rawEmail) throw new EsignAdapterError('BAD_INPUT', 'signer missing required string field.');
  const email = requireEmail(rawEmail);
  if (requireSyntheticEmail && !email.endsWith('@example.com')) {
    throw new EsignAdapterError('BAD_INPUT', `twin fixture signer email "${email}" must use @example.com.`);
  }
  if (typeof status !== 'string' || !SIGNER_STATUSES.has(status as SignerStatus)) {
    throw new EsignAdapterError('BAD_INPUT', `signer "${id}" has invalid status.`);
  }
  return {
    id, role, email, name, status: status as SignerStatus,
    signedAt: nullableStr(raw['signedAt']),
    signatureDigest: nullableStr(raw['signatureDigest']),
  };
}

function parseSignatureRequest(raw: unknown, requireSyntheticEmail: boolean): SignatureRequest {
  if (!isRecord(raw)) throw new EsignAdapterError('BAD_INPUT', 'signatureRequest entry must be a JSON object.');
  const id = nonEmptyStr(raw['id']);
  const documentId = nonEmptyStr(raw['documentId']);
  const templateId = nonEmptyStr(raw['templateId']);
  const subject = nonEmptyStr(raw['subject']);
  const createdAt = nonEmptyStr(raw['createdAt']);
  const updatedAt = nonEmptyStr(raw['updatedAt']);
  const status = raw['status'];
  const rawSigners = raw['signers'];
  if (!id || !documentId || !templateId || !subject || !createdAt || !updatedAt) {
    throw new EsignAdapterError('BAD_INPUT', 'signatureRequest missing required string field.');
  }
  if (typeof status !== 'string' || !REQ_STATUSES.has(status as SignatureRequestStatus)) {
    throw new EsignAdapterError('BAD_INPUT', `signatureRequest "${id}" has invalid status.`);
  }
  if (!Array.isArray(rawSigners) || rawSigners.length === 0) {
    throw new EsignAdapterError('BAD_INPUT', `signatureRequest "${id}" requires at least one signer.`);
  }
  const signers = rawSigners.map((s) => parseSigner(s, requireSyntheticEmail));
  const completedAt = nullableStr(raw['completedAt']);
  const completionDigest = nullableStr(raw['completionDigest']);
  if (status === 'completed' && (!completedAt || !completionDigest)) {
    throw new EsignAdapterError('BAD_INPUT', `completed request "${id}" requires completedAt and completionDigest.`);
  }
  if (status !== 'completed' && (completedAt !== null || completionDigest !== null)) {
    throw new EsignAdapterError('BAD_INPUT', `non-completed request "${id}" must not set completedAt or completionDigest.`);
  }
  return {
    id, documentId, templateId, subject, status: status as SignatureRequestStatus,
    approvalId: nullableStr(raw['approvalId']), signers, createdAt, updatedAt,
    completedAt, completionDigest,
    declineReason: nullableStr(raw['declineReason']),
    voidReason: nullableStr(raw['voidReason']),
  };
}

/** Validates a parsed twin fixture, enforcing synthetic-only @example.com emails and referential integrity. */
export function validateEsignTwinFixture(raw: unknown): EsignTwinFixture {
  if (!isRecord(raw)) throw new EsignAdapterError('BAD_INPUT', 'twin fixture must be a JSON object.');
  if (raw['schema'] !== 'siso.twin-fixture/1') throw new EsignAdapterError('BAD_INPUT', 'fixture schema must be "siso.twin-fixture/1".');
  if (raw['block'] !== 'esign') throw new EsignAdapterError('BAD_INPUT', 'fixture block must be "esign".');
  if (raw['syntheticOnly'] !== true) throw new EsignAdapterError('BAD_INPUT', 'fixture syntheticOnly must be true.');
  const upstream = nonEmptyStr(raw['upstream']);
  if (!upstream) throw new EsignAdapterError('BAD_INPUT', 'fixture upstream is required.');
  if (!Array.isArray(raw['documents']) || raw['documents'].length === 0) {
    throw new EsignAdapterError('BAD_INPUT', 'fixture documents must be a non-empty array.');
  }
  if (!Array.isArray(raw['signatureRequests']) || raw['signatureRequests'].length === 0) {
    throw new EsignAdapterError('BAD_INPUT', 'fixture signatureRequests must be a non-empty array.');
  }
  const documents = raw['documents'].map(parseDocument);
  const docIds = new Set<string>();
  for (const doc of documents) {
    if (docIds.has(doc.id)) throw new EsignAdapterError('BAD_INPUT', `duplicate document id "${doc.id}".`);
    docIds.add(doc.id);
  }
  const signatureRequests = raw['signatureRequests'].map((r) => parseSignatureRequest(r, true));
  const reqIds = new Set<string>();
  for (const req of signatureRequests) {
    if (reqIds.has(req.id)) throw new EsignAdapterError('BAD_INPUT', `duplicate signatureRequest id "${req.id}".`);
    if (!docIds.has(req.documentId)) throw new EsignAdapterError('BAD_INPUT', `request "${req.id}" references unknown doc "${req.documentId}".`);
    reqIds.add(req.id);
  }
  return { schema: 'siso.twin-fixture/1', block: 'esign', syntheticOnly: true, upstream, documents, signatureRequests };
}

/** Loads and validates the synthetic esign twin fixture from disk. */
export function loadEsignTwinFixture(fixturePath: string = DEFAULT_ESIGN_FIXTURE_PATH): EsignTwinFixture {
  return validateEsignTwinFixture(parseJson(readFileSync(fixturePath, 'utf8')));
}

interface IdemEntry {
  readonly fingerprint: string;
  readonly value: SignatureRequest;
}

function createIdemStore(): {
  check(key: string, fingerprint: string): SignatureRequest | undefined;
  save(key: string, fingerprint: string, value: SignatureRequest): void;
} {
  const entries = new Map<string, IdemEntry>();
  return {
    check(key, fingerprint) {
      const prior = entries.get(key);
      if (!prior) return undefined;
      if (prior.fingerprint !== fingerprint) {
        throw new EsignAdapterError('IDEMPOTENCY_CONFLICT', `key "${key}" was already used with a different payload.`);
      }
      return prior.value;
    },
    save(key, fingerprint, value) {
      entries.set(key, { fingerprint, value });
    },
  };
}

function emitCompleted(
  onOutboxEvent: ((ev: EsignOutboxEvent) => void) | undefined,
  docDigest: string,
  req: SignatureRequest,
): void {
  if (!onOutboxEvent || req.status !== 'completed' || !req.completionDigest || !req.completedAt) return;
  onOutboxEvent({
    topic: 'esign.document.completed',
    idempotencyKey: `esign.document.completed:${req.id}`,
    payload: {
      requestId: req.id,
      documentId: req.documentId,
      templateId: req.templateId,
      documentDigest: docDigest,
      completionDigest: req.completionDigest,
      signerCount: req.signers.length,
      completedAt: req.completedAt,
    },
  });
}

function ensureMutable(req: SignatureRequest): void {
  if (TERMINAL_STATUSES.has(req.status)) {
    throw new EsignAdapterError('INVALID_STATE', `request "${req.id}" is terminal (${req.status}).`);
  }
}

function validateLiveBaseUrl(rawUrl: string | undefined): string {
  const trimmed = rawUrl?.trim() ?? '';
  if (trimmed === '') throw new EsignAdapterError('MISCONFIGURED', 'live mode requires liveBaseUrl.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new EsignAdapterError('MISCONFIGURED', `invalid liveBaseUrl "${trimmed}".`);
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new EsignAdapterError('MISCONFIGURED', 'liveBaseUrl must use https (http allowed only for localhost/127.0.0.1).');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new EsignAdapterError('MISCONFIGURED', 'liveBaseUrl must not embed credentials.');
  }
  return trimmed.replace(/\/+$/, '');
}

function mapHttpError(status: number, what: string): EsignAdapterError {
  if (status === 401 || status === 403) return new EsignAdapterError('DENIED', `${what} (HTTP ${status})`);
  if (status === 404) return new EsignAdapterError('NOT_FOUND', `${what} (HTTP ${status})`);
  if (status === 409) return new EsignAdapterError('INVALID_STATE', `${what} (HTTP ${status})`);
  if (status === 400 || status === 422) return new EsignAdapterError('BAD_INPUT', `${what} (HTTP ${status})`);
  return new EsignAdapterError('UPSTREAM', `${what} (HTTP ${status})`);
}

function validateApprovalEvent(event: ApprovalApprovedEvent): { readonly key: string; readonly approvalId: string } {
  const topic: string = event.topic;
  if (topic !== 'approval.request.approved') {
    throw new EsignAdapterError('BAD_INPUT', `expected topic "approval.request.approved", got "${topic}".`);
  }
  return { key: requireKey(event.idempotencyKey), approvalId: requireText(event.approvalId, 'approvalId') };
}

/** Deterministic offline twin backed by `twins/esign/fixture.json` (zero network, zero real PII). */
export function createEsignTwin(cfg: Omit<EsignConfig, 'mode'> = {}): EsignPort {
  const fixture = cfg.fixture ? validateEsignTwinFixture(cfg.fixture) : loadEsignTwinFixture(cfg.fixturePath);
  const now = cfg.now ?? (() => new Date().toISOString());
  const docs = new Map<string, EsignDocument>(fixture.documents.map((d) => [d.id, d]));
  const requests = new Map<string, SignatureRequest>(fixture.signatureRequests.map((r) => [r.id, { ...r, signers: r.signers.map((s) => ({ ...s })) }]));
  const sendIdem = createIdemStore();
  const signIdem = createIdemStore();
  let seq = requests.size + 1;

  const getDocOrThrow = (documentId: string): EsignDocument => {
    const doc = docs.get(documentId);
    if (!doc) throw new EsignAdapterError('NOT_FOUND', `unknown document "${documentId}".`);
    return doc;
  };

  const getReqOrThrow = (requestId: string): SignatureRequest => {
    const req = requests.get(requestId);
    if (!req) throw new EsignAdapterError('NOT_FOUND', `unknown signature request "${requestId}".`);
    return req;
  };

  const sendRequest = async (actor: ActorContext, input: SendSignatureRequestInput): Promise<SignatureRequest> => {
    requireCap(actor, 'documents.send');
    const key = requireKey(input.idempotencyKey);
    const doc = getDocOrThrow(input.documentId);
    const signers = normalizeSigners(input.signers);
    const subject = input.subject !== undefined ? requireText(input.subject, 'subject') : doc.title;
    const approvalId = input.approvalId !== undefined ? requireText(input.approvalId, 'approvalId') : null;
    const dispatch = input.dispatch ?? true;
    const fp = sha256Hex(JSON.stringify({ op: 'send', documentId: doc.id, subject, signers, approvalId, dispatch }));
    const replay = sendIdem.check(key, fp);
    if (replay) return replay;

    const id = `sigreq-${seq}`;
    seq += 1;
    const ts = now();
    const req: SignatureRequest = {
      id, documentId: doc.id, templateId: doc.templateId, subject,
      status: dispatch ? 'sent' : 'pending', approvalId,
      signers: signers.map((s, idx) => ({
        id: `signer-${id}-${idx + 1}`, role: s.role, email: s.email, name: s.name,
        status: 'pending', signedAt: null, signatureDigest: null,
      })),
      createdAt: ts, updatedAt: ts, completedAt: null, completionDigest: null,
      declineReason: null, voidReason: null,
    };
    requests.set(id, req);
    sendIdem.save(key, fp, req);
    return req;
  };

  return {
    async listDocuments(actor) {
      requireCap(actor, 'documents.read');
      return [...docs.values()];
    },
    async getDocument(actor, documentId) {
      requireCap(actor, 'documents.read');
      const document = getDocOrThrow(documentId);
      const list = [...requests.values()].filter((r) => r.documentId === documentId);
      return { document, requests: list };
    },
    sendSignatureRequest: sendRequest,
    async recordSignature(actor, input) {
      requireCap(actor, 'documents.sign');
      const key = requireKey(input.idempotencyKey);
      const email = requireEmail(input.signerEmail);
      const signatureValue = requireText(input.signatureValue, 'signatureValue', 4_000);
      const fp = sha256Hex(JSON.stringify({ op: 'sign', requestId: input.requestId, email, signatureValue }));
      const replay = signIdem.check(key, fp);
      if (replay) return replay;

      const req = getReqOrThrow(input.requestId);
      ensureMutable(req);
      if (req.status === 'pending') {
        throw new EsignAdapterError('INVALID_STATE', `request "${req.id}" must be dispatched before signing.`);
      }
      const signerIdx = req.signers.findIndex((s) => s.email === email);
      if (signerIdx === -1) throw new EsignAdapterError('NOT_FOUND', `signer "${email}" not found on request "${req.id}".`);
      const signer = req.signers[signerIdx];
      if (!signer || signer.status !== 'pending') {
        throw new EsignAdapterError('INVALID_STATE', `signer "${email}" already resolved (${signer?.status ?? 'missing'}).`);
      }

      const ts = now();
      const digest = computeSignatureDigest(req.id, email, signatureValue);
      const nextSigners = req.signers.map((s, idx) =>
        idx === signerIdx ? { ...s, status: 'signed' as const, signedAt: ts, signatureDigest: digest } : s,
      );
      const allSigned = nextSigners.every((s) => s.status === 'signed');
      const doc = getDocOrThrow(req.documentId);
      const next: SignatureRequest = {
        ...req,
        signers: nextSigners,
        status: allSigned ? 'completed' : 'partially_signed',
        updatedAt: ts,
        completedAt: allSigned ? ts : null,
        completionDigest: allSigned ? computeCompletionDigest(doc.bodyDigest, req.id, nextSigners) : null,
      };
      requests.set(req.id, next);
      signIdem.save(key, fp, next);
      emitCompleted(cfg.onOutboxEvent, doc.bodyDigest, next);
      return next;
    },
    async declineSignatureRequest(actor, input) {
      requireCap(actor, 'documents.sign');
      const email = requireEmail(input.signerEmail);
      const reason = requireText(input.reason, 'reason', MAX_REASON_LEN);
      const req = getReqOrThrow(input.requestId);
      ensureMutable(req);
      if (req.status === 'pending') {
        throw new EsignAdapterError('INVALID_STATE', `request "${req.id}" must be dispatched before declining.`);
      }
      const signerIdx = req.signers.findIndex((s) => s.email === email);
      if (signerIdx === -1) throw new EsignAdapterError('NOT_FOUND', `signer "${email}" not found on request "${req.id}".`);
      const ts = now();
      const nextSigners = req.signers.map((s, idx) =>
        idx === signerIdx ? { ...s, status: 'declined' as const } : s,
      );
      const next: SignatureRequest = { ...req, signers: nextSigners, status: 'declined', updatedAt: ts, declineReason: reason };
      requests.set(req.id, next);
      return next;
    },
    async voidSignatureRequest(actor, input) {
      requireCap(actor, 'documents.send');
      const reason = requireText(input.reason, 'reason', MAX_REASON_LEN);
      const req = getReqOrThrow(input.requestId);
      ensureMutable(req);
      const next: SignatureRequest = { ...req, status: 'voided', updatedAt: now(), voidReason: reason };
      requests.set(req.id, next);
      return next;
    },
    async ingestApprovalApproved(actor, event) {
      requireCap(actor, 'documents.send');
      const { key, approvalId } = validateApprovalEvent(event);
      if (event.payload.requestId !== undefined) {
        const requestId = requireText(event.payload.requestId, 'payload.requestId');
        const fp = sha256Hex(JSON.stringify({ op: 'approve-dispatch', requestId, approvalId }));
        const replay = sendIdem.check(key, fp);
        if (replay) return replay;
        const req = getReqOrThrow(requestId);
        if (req.status !== 'pending') {
          throw new EsignAdapterError('INVALID_STATE', `request "${requestId}" is "${req.status}", expected "pending".`);
        }
        const next: SignatureRequest = { ...req, status: 'sent', approvalId, updatedAt: now() };
        requests.set(requestId, next);
        sendIdem.save(key, fp, next);
        return next;
      }
      if (!event.payload.documentId || !event.payload.signers) {
        throw new EsignAdapterError('BAD_INPUT', 'approval event requires payload.requestId or payload.documentId + payload.signers.');
      }
      return sendRequest(actor, {
        documentId: event.payload.documentId,
        ...(event.payload.subject !== undefined ? { subject: event.payload.subject } : {}),
        signers: event.payload.signers,
        idempotencyKey: key,
        approvalId,
        dispatch: true,
      });
    },
  };
}

/** Unified adapter factory: flips seamlessly from offline twin -> DocuSeal REST-shaped HTTP client. */
export function createEsignAdapter(cfg: EsignConfig): EsignPort {
  if (cfg.mode === 'twin') return createEsignTwin(cfg);
  const base = validateLiveBaseUrl(cfg.liveBaseUrl);
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = cfg.apiTokenEnv ? (process.env[cfg.apiTokenEnv] ?? '') : '';
  const sendIdem = createIdemStore();
  const signIdem = createIdemStore();

  const headers = (extra?: Record<string, string>): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token !== '' ? { 'X-Auth-Token': token } : {}),
    ...extra,
  });

  const readJsonOrThrow = async (res: Response, what: string): Promise<unknown> => {
    if (!res.ok) {
      await res.body?.cancel();
      throw mapHttpError(res.status, what);
    }
    return parseJson(await res.text());
  };

  const sendRequest = async (actor: ActorContext, input: SendSignatureRequestInput): Promise<SignatureRequest> => {
    requireCap(actor, 'documents.send');
    const key = requireKey(input.idempotencyKey);
    const documentId = requireText(input.documentId, 'documentId');
    const signers = normalizeSigners(input.signers);
    const dispatch = input.dispatch ?? true;
    const fp = sha256Hex(JSON.stringify({
      op: 'send', documentId, subject: input.subject ?? null, signers, approvalId: input.approvalId ?? null, dispatch,
    }));
    const replay = sendIdem.check(key, fp);
    if (replay) return replay;
    const res = await fetch(`${base}/api/submissions`, {
      method: 'POST',
      headers: headers({ 'idempotency-key': key }),
      body: JSON.stringify({
        template_id: documentId,
        send_email: dispatch,
        ...(input.subject !== undefined ? { subject: requireText(input.subject, 'subject') } : {}),
        ...(input.approvalId !== undefined ? { approval_id: requireText(input.approvalId, 'approvalId') } : {}),
        submitters: signers,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const req = parseSignatureRequest(await readJsonOrThrow(res, 'failed creating submission'), false);
    sendIdem.save(key, fp, req);
    return req;
  };

  return {
    async listDocuments(actor) {
      requireCap(actor, 'documents.read');
      const res = await fetch(`${base}/api/templates`, {
        method: 'GET',
        headers: headers(),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await readJsonOrThrow(res, 'failed listing templates');
      const list = isRecord(data) && Array.isArray(data['data']) ? data['data'] : data;
      if (!Array.isArray(list)) throw new EsignAdapterError('UPSTREAM', 'expected template list array.');
      return list.map(parseDocument);
    },
    async getDocument(actor, documentId) {
      requireCap(actor, 'documents.read');
      const id = requireText(documentId, 'documentId');
      const docRes = await fetch(`${base}/api/templates/${encodeURIComponent(id)}`, {
        method: 'GET',
        headers: headers(),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const document = parseDocument(await readJsonOrThrow(docRes, 'failed fetching template'));
      const reqRes = await fetch(`${base}/api/submissions?template_id=${encodeURIComponent(id)}`, {
        method: 'GET',
        headers: headers(),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const reqData = await readJsonOrThrow(reqRes, 'failed listing submissions');
      const list = isRecord(reqData) && Array.isArray(reqData['data']) ? reqData['data'] : reqData;
      if (!Array.isArray(list)) throw new EsignAdapterError('UPSTREAM', 'expected submissions array.');
      return { document, requests: list.map((r) => parseSignatureRequest(r, false)) };
    },
    sendSignatureRequest: sendRequest,
    async recordSignature(actor, input) {
      requireCap(actor, 'documents.sign');
      const key = requireKey(input.idempotencyKey);
      const requestId = requireText(input.requestId, 'requestId');
      const email = requireEmail(input.signerEmail);
      const signatureValue = requireText(input.signatureValue, 'signatureValue', 4_000);
      const fp = sha256Hex(JSON.stringify({ op: 'sign', requestId, email, signatureValue }));
      const replay = signIdem.check(key, fp);
      if (replay) return replay;
      const digest = computeSignatureDigest(requestId, email, signatureValue);
      const res = await fetch(`${base}/api/submissions/${encodeURIComponent(requestId)}/sign`, {
        method: 'POST',
        headers: headers({ 'idempotency-key': key }),
        body: JSON.stringify({ signer_email: email, signature_digest: digest }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await readJsonOrThrow(res, 'failed recording signature');
      const req = parseSignatureRequest(data, false);
      signIdem.save(key, fp, req);
      if (req.status === 'completed') {
        const docDigest = isRecord(data) ? nonEmptyStr(data['documentDigest']) : '';
        emitCompleted(cfg.onOutboxEvent, docDigest || req.completionDigest || '', req);
      }
      return req;
    },
    async declineSignatureRequest(actor, input) {
      requireCap(actor, 'documents.sign');
      const requestId = requireText(input.requestId, 'requestId');
      const email = requireEmail(input.signerEmail);
      const reason = requireText(input.reason, 'reason', MAX_REASON_LEN);
      const res = await fetch(`${base}/api/submissions/${encodeURIComponent(requestId)}/decline`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ signer_email: email, reason }),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      return parseSignatureRequest(await readJsonOrThrow(res, 'failed declining submission'), false);
    },
    async voidSignatureRequest(actor, input) {
      requireCap(actor, 'documents.send');
      const requestId = requireText(input.requestId, 'requestId');
      const reason = requireText(input.reason, 'reason', MAX_REASON_LEN);
      const res = await fetch(`${base}/api/submissions/${encodeURIComponent(requestId)}?reason=${encodeURIComponent(reason)}`, {
        method: 'DELETE',
        headers: headers(),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      return parseSignatureRequest(await readJsonOrThrow(res, 'failed voiding submission'), false);
    },
    async ingestApprovalApproved(actor, event) {
      requireCap(actor, 'documents.send');
      const { key, approvalId } = validateApprovalEvent(event);
      if (event.payload.requestId !== undefined) {
        const requestId = requireText(event.payload.requestId, 'payload.requestId');
        const fp = sha256Hex(JSON.stringify({ op: 'approve-dispatch', requestId, approvalId }));
        const replay = sendIdem.check(key, fp);
        if (replay) return replay;
        const res = await fetch(`${base}/api/submissions/${encodeURIComponent(requestId)}/dispatch`, {
          method: 'POST',
          headers: headers({ 'idempotency-key': key }),
          body: JSON.stringify({ approval_id: approvalId }),
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
        const req = parseSignatureRequest(await readJsonOrThrow(res, 'failed dispatching approved submission'), false);
        sendIdem.save(key, fp, req);
        return req;
      }
      if (!event.payload.documentId || !event.payload.signers) {
        throw new EsignAdapterError('BAD_INPUT', 'approval event requires payload.requestId or payload.documentId + payload.signers.');
      }
      return sendRequest(actor, {
        documentId: event.payload.documentId,
        ...(event.payload.subject !== undefined ? { subject: event.payload.subject } : {}),
        signers: event.payload.signers,
        idempotencyKey: key,
        approvalId,
        dispatch: true,
      });
    },
  };
}
