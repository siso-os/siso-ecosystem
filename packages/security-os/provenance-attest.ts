// SPDX-License-Identifier: MIT
// Supply-chain provenance: zero-dep SLSA v1.0 / in-toto v1 attestation generator & fail-closed verifier, plus static tarball/release scanner.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isRecord } from '../contract/contract.api.ts';
import type { Finding, Repo } from './source.ts';
import { isShipped } from './source.ts';

export const IN_TOTO_STATEMENT_V1 = 'https://in-toto.io/Statement/v1';
export const SLSA_PROVENANCE_V1 = 'https://slsa.dev/provenance/v1';

export interface SlsaSubject {
  readonly name: string;
  readonly digest: { readonly sha256: string };
}

export interface SlsaStatement {
  readonly _type: typeof IN_TOTO_STATEMENT_V1;
  readonly subject: readonly SlsaSubject[];
  readonly predicateType: typeof SLSA_PROVENANCE_V1;
  readonly predicate: {
    readonly buildDefinition: {
      readonly buildType: string;
      readonly externalParameters: {
        readonly sourceRepo: string;
        readonly commitSha: string;
        readonly reproducible: true;
        readonly parameters?: Readonly<Record<string, string>>;
      };
      readonly resolvedDependencies: readonly { readonly uri: string; readonly digest: { readonly sha256: string } }[];
    };
    readonly runDetails: {
      readonly builder: { readonly id: string };
      readonly metadata: {
        readonly invocationId: string;
        readonly startedOn: string;
        readonly finishedOn: string;
      };
    };
  };
}

export interface ProvenanceSignature {
  readonly alg: 'hmac-sha256';
  readonly keyId: string;
  readonly value: string;
}

export interface ProvenanceEnvelope {
  readonly statement: SlsaStatement;
  readonly statementSha256: string;
  readonly signature?: ProvenanceSignature;
}

export interface ArtifactInput {
  readonly name: string;
  readonly bytes?: Uint8Array | string;
  readonly sha256?: string;
}

export interface CreateProvenanceInput {
  readonly sourceRepo: string;
  readonly commitSha: string;
  readonly builderId: string;
  readonly buildType?: string;
  readonly invocationId: string;
  readonly startedOn: string;
  readonly finishedOn: string;
  readonly subjects: readonly ArtifactInput[];
  readonly resolvedDependencies?: readonly { readonly uri: string; readonly sha256: string }[];
  readonly parameters?: Readonly<Record<string, string>>;
  readonly hmacSecret?: string;
  readonly keyId?: string;
}

export interface VerifyProvenanceOptions {
  readonly artifacts: readonly ArtifactInput[];
  readonly expectedCommitSha?: string;
  readonly expectedSourceRepo?: string;
  readonly expectedBuilderId?: string;
  readonly hmacSecret?: string;
  readonly requireSignature?: boolean;
}

export interface ProvenanceVerification {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly commitSha?: string;
  readonly verifiedSubjects: number;
}

export interface ProvenanceCheckResult {
  readonly check: 'provenance-attest';
  readonly seen: number;
  readonly findings: readonly Finding[];
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** Deterministic canonical JSON serialization with sorted keys for reproducible SHA-256 digests. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function resolveDigest(item: ArtifactInput): string {
  if (item.bytes !== undefined) {
    const computed = sha256Hex(item.bytes);
    if (item.sha256 !== undefined && item.sha256.toLowerCase() !== computed) {
      throw new Error(`Artifact "${item.name}" digest does not match provided bytes`);
    }
    return computed;
  }
  if (item.sha256 !== undefined && SHA256_RE.test(item.sha256.toLowerCase())) {
    return item.sha256.toLowerCase();
  }
  throw new Error(`Artifact "${item.name}" requires raw bytes or a valid 64-char sha256 hex digest`);
}

function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Generates a reproducible SLSA v1.0 / in-toto v1 provenance envelope bound strictly by SHA-256 digests. */
export function createSlsaProvenance(input: CreateProvenanceInput): ProvenanceEnvelope {
  const commit = input.commitSha.trim().toLowerCase();
  if (!COMMIT_SHA_RE.test(commit)) throw new Error('commitSha must be a full 40-char (or 64-char) hex git SHA');
  if (input.sourceRepo.trim() === '') throw new Error('sourceRepo is required');
  if (input.builderId.trim() === '') throw new Error('builderId is required');
  if (input.invocationId.trim() === '') throw new Error('invocationId is required');
  if (input.subjects.length === 0) throw new Error('at least one subject artifact is required');

  const subjects: SlsaSubject[] = input.subjects
    .map((item): SlsaSubject => {
      if (item.name.trim() === '') throw new Error('subject name must not be empty');
      return { name: item.name, digest: { sha256: resolveDigest(item) } };
    })
    .toSorted((a, b) => a.name.localeCompare(b.name));

  const seenNames = new Set<string>();
  for (const s of subjects) {
    if (seenNames.has(s.name)) throw new Error(`duplicate subject name "${s.name}"`);
    seenNames.add(s.name);
  }

  const resolvedDependencies = (input.resolvedDependencies ?? [])
    .map((dep) => {
      const hex = dep.sha256.toLowerCase();
      if (!SHA256_RE.test(hex)) throw new Error(`dependency "${dep.uri}" has invalid sha256 digest`);
      return { uri: dep.uri, digest: { sha256: hex } };
    })
    .toSorted((a, b) => a.uri.localeCompare(b.uri));

  const statement: SlsaStatement = {
    _type: IN_TOTO_STATEMENT_V1,
    subject: subjects,
    predicateType: SLSA_PROVENANCE_V1,
    predicate: {
      buildDefinition: {
        buildType: input.buildType ?? 'https://sisolabs.space/bedrock/build/v1',
        externalParameters: {
          sourceRepo: input.sourceRepo,
          commitSha: commit,
          reproducible: true,
          ...(input.parameters ? { parameters: input.parameters } : {}),
        },
        resolvedDependencies,
      },
      runDetails: {
        builder: { id: input.builderId },
        metadata: {
          invocationId: input.invocationId,
          startedOn: input.startedOn,
          finishedOn: input.finishedOn,
        },
      },
    },
  };

  const payload = canonicalJson(statement);
  const statementSha256 = sha256Hex(payload);
  if (input.hmacSecret !== undefined && input.hmacSecret !== '') {
    const value = createHmac('sha256', input.hmacSecret).update(payload).digest('hex');
    return { statement, statementSha256, signature: { alg: 'hmac-sha256', keyId: input.keyId ?? 'default', value } };
  }
  return { statement, statementSha256 };
}

/** Fail-closed verifier for SLSA v1.0 / in-toto v1 provenance envelopes and artifact SHA-256 digests. */
export function verifySlsaProvenance(envelope: unknown, opts: VerifyProvenanceOptions): ProvenanceVerification {
  const reasons: string[] = [];
  if (!isRecord(envelope)) return { ok: false, reasons: ['provenance envelope must be an object'], verifiedSubjects: 0 };

  const statement = envelope['statement'];
  const declaredHash = typeof envelope['statementSha256'] === 'string' ? envelope['statementSha256'].toLowerCase() : '';
  if (!isRecord(statement)) return { ok: false, reasons: ['missing statement'], verifiedSubjects: 0 };
  if (statement['_type'] !== IN_TOTO_STATEMENT_V1) reasons.push(`invalid _type: expected ${IN_TOTO_STATEMENT_V1}`);
  if (statement['predicateType'] !== SLSA_PROVENANCE_V1) reasons.push(`invalid predicateType: expected ${SLSA_PROVENANCE_V1}`);

  const payload = canonicalJson(statement);
  const actualHash = sha256Hex(payload);
  if (!SHA256_RE.test(declaredHash) || !safeHexEqual(declaredHash, actualHash)) {
    reasons.push('statementSha256 mismatch (statement was tampered with)');
  }

  const sig = envelope['signature'];
  if (opts.requireSignature === true || opts.hmacSecret !== undefined) {
    if (!opts.hmacSecret) {
      reasons.push('hmacSecret required to verify signature');
    } else if (!isRecord(sig) || sig['alg'] !== 'hmac-sha256' || typeof sig['value'] !== 'string') {
      reasons.push('missing or unsupported provenance signature');
    } else {
      const want = createHmac('sha256', opts.hmacSecret).update(payload).digest('hex');
      if (!safeHexEqual(sig['value'].toLowerCase(), want)) reasons.push('HMAC signature verification failed');
    }
  }

  const predicate = isRecord(statement['predicate']) ? statement['predicate'] : null;
  const buildDef = predicate && isRecord(predicate['buildDefinition']) ? predicate['buildDefinition'] : null;
  const extParams = buildDef && isRecord(buildDef['externalParameters']) ? buildDef['externalParameters'] : null;
  const runDetails = predicate && isRecord(predicate['runDetails']) ? predicate['runDetails'] : null;
  const builder = runDetails && isRecord(runDetails['builder']) ? runDetails['builder'] : null;

  const commitSha = extParams && typeof extParams['commitSha'] === 'string' ? extParams['commitSha'].toLowerCase() : '';
  if (!COMMIT_SHA_RE.test(commitSha)) reasons.push('invalid or unpinned commitSha in buildDefinition');
  if (opts.expectedCommitSha !== undefined && commitSha !== opts.expectedCommitSha.toLowerCase()) {
    reasons.push(`commitSha mismatch: expected ${opts.expectedCommitSha}, got ${commitSha || 'none'}`);
  }
  const sourceRepo = extParams && typeof extParams['sourceRepo'] === 'string' ? extParams['sourceRepo'] : '';
  if (opts.expectedSourceRepo !== undefined && sourceRepo !== opts.expectedSourceRepo) {
    reasons.push(`sourceRepo mismatch: expected ${opts.expectedSourceRepo}, got ${sourceRepo || 'none'}`);
  }
  const builderId = builder && typeof builder['id'] === 'string' ? builder['id'] : '';
  if (opts.expectedBuilderId !== undefined && builderId !== opts.expectedBuilderId) {
    reasons.push(`builderId mismatch: expected ${opts.expectedBuilderId}, got ${builderId || 'none'}`);
  }

  const rawSubjects = Array.isArray(statement['subject']) ? statement['subject'] : [];
  const byName = new Map<string, string>();
  for (const s of rawSubjects) {
    if (!isRecord(s) || typeof s['name'] !== 'string' || !isRecord(s['digest']) || typeof s['digest']['sha256'] !== 'string') {
      reasons.push('malformed subject entry in statement');
      continue;
    }
    const hex = s['digest']['sha256'].toLowerCase();
    if (!SHA256_RE.test(hex)) reasons.push(`subject "${s['name']}" has invalid sha256 digest`);
    else byName.set(s['name'], hex);
  }
  if (opts.artifacts.length === 0) reasons.push('at least one artifact must be supplied for verification');

  let verifiedSubjects = 0;
  for (const artifact of opts.artifacts) {
    const expected = byName.get(artifact.name);
    if (expected === undefined) {
      reasons.push(`artifact "${artifact.name}" is not listed in provenance subjects`);
      continue;
    }
    let actual: string;
    try {
      actual = resolveDigest(artifact);
    } catch (err) {
      reasons.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    if (!safeHexEqual(expected, actual)) {
      reasons.push(`SHA-256 digest mismatch for "${artifact.name}": attested ${expected}, got ${actual}`);
    } else {
      verifiedSubjects++;
    }
  }

  return { ok: reasons.length === 0, reasons, ...(commitSha ? { commitSha } : {}), verifiedSubjects };
}

const RELEASE_ABOUT = /(?:releases\/latest\/download\/|archive\/refs\/heads\/|\.(?:tar\.gz|tgz|tar\.xz|zip)\b|curl\s+[^|\n]*\|\s*(?:ba)?sh)/i;
const UNPINNED_RELEASE_URL = /https?:\/\/[^\s'"`]+(?:\/releases\/latest\/download\/|\/archive\/refs\/heads\/)[^\s'"`]*/gi;
const TARBALL_DOWNLOAD =
  /(?:curl|wget|fetch)\s*\(?[^;\n]*(?:https?:\/\/[^\s'"`]+\.(?:tar\.gz|tgz|tar\.xz|zip))[^\n]*(?:\n[^\n]{0,200}(?:tar\s+-[^\n]*x|unzip\b|\|\s*(?:ba)?sh))?/gi;
const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^|\n]*https?:\/\/[^|\n]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/gi;
const HAS_DIGEST_VERIFY = new RegExp(
  String.raw`\b(?:sha256|sha512|shasum|sha256sum|checksum|verifySlsaProvenance|verify\w*Signature|` +
    String.raw`verifyReleaseArtifact|createVerify|timingSafeEqual|cosign|gpg\s+--verify|integrity)\b|\.sig\b`,
  'i',
);

function scanReleaseText(file: string, text: string, findings: Finding[]): number {
  let seen = 0;

  for (const m of text.matchAll(PIPE_TO_SHELL)) {
    seen++;
    findings.push({
      rule: 'provenance-unverified-tarball',
      file,
      line: text.slice(0, m.index).split('\n').length,
      message: `remote script piped directly to shell without digest or provenance verification (${m[0].slice(0, 80)})`,
      fix: 'Download the pinned artifact, verify its SHA-256 digest or SLSA attestation, then execute.',
    });
  }

  for (const m of text.matchAll(UNPINNED_RELEASE_URL)) {
    seen++;
    const windowText = text.slice(Math.max(0, m.index - 1200), Math.min(text.length, m.index + 1200));
    if (HAS_DIGEST_VERIFY.test(windowText)) continue;
    findings.push({
      rule: 'provenance-unpinned-release-url',
      file,
      line: text.slice(0, m.index).split('\n').length,
      message: `mutable release/branch URL fetched without digest or signature verification (${m[0]})`,
      fix: 'Pin to an immutable release tag/commit SHA and verify the artifact SHA-256 digest or SLSA provenance.',
    });
  }

  for (const m of text.matchAll(TARBALL_DOWNLOAD)) {
    seen++;
    const windowText = text.slice(Math.max(0, m.index - 800), Math.min(text.length, m.index + 800));
    if (HAS_DIGEST_VERIFY.test(windowText)) continue;
    findings.push({
      rule: 'provenance-unverified-tarball',
      file,
      line: text.slice(0, m.index).split('\n').length,
      message: 'release archive downloaded without SHA-256 checksum or SLSA provenance verification',
      fix: 'Verify the archive SHA-256 digest with `verifySlsaProvenance()` or `sha256sum -c` before extracting.',
    });
  }

  return seen;
}

const RELEASE_SCRIPT_FILE = /(?:^\.github\/workflows\/.*\.ya?ml$|\.(?:sh|bash)$)/;

/** Static scanner catching unpinned/digest-less release tarballs and unsigned artifact downloads. */
export function checkSupplyChainProvenance(all: Repo): ProvenanceCheckResult {
  const findings: Finding[] = [];
  let seen = 0;

  for (const src of all.sources(RELEASE_ABOUT)) {
    if (src.path === 'packages/security-os/provenance-attest.ts') continue;
    seen += scanReleaseText(src.path, src.said, findings);
  }
  for (const file of all.files) {
    if (!isShipped(file) || !RELEASE_SCRIPT_FILE.test(file)) continue;
    const text = all.text(file);
    if (!RELEASE_ABOUT.test(text)) continue;
    // Strip shell/yaml line comments so documentation examples are not flagged.
    const clean = text.replace(/^\s*#[^\n]*/gm, '');
    seen += scanReleaseText(file, clean, findings);
  }

  return { check: 'provenance-attest', seen, findings };
}
