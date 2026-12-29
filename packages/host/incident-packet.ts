// The one shape an incident leaves the machine in. Only the fields named here are copied, and every free-text field is scrubbed of
// credentials, links, addresses and phone numbers first. Names of people cannot be recognised: do not put them in a summary.
import { findSecrets } from '../contract/contract.api.ts';

export const INCIDENT_PACKET_SCHEMA = 'siso.incident-packet/1';
export type IncidentSeverity = 'critical' | 'warning' | 'info';
export interface IncidentInput {
  readonly id: string;
  readonly service: string;
  readonly severity: IncidentSeverity;
  readonly startedAtMs: number;
  readonly summary: string;
  /** A version or a commit id. */
  readonly release?: string;
  /** Log lines and readings, the most useful first: only the first 20 are kept. */
  readonly evidence?: readonly string[];
}
export interface IncidentPacket {
  readonly schema: typeof INCIDENT_PACKET_SCHEMA;
  readonly id: string;
  readonly service: string;
  readonly severity: IncidentSeverity;
  readonly startedAt: string;
  readonly summary: string;
  readonly release: string | null;
  readonly evidence: readonly string[];
  readonly omitted: { readonly evidence: number; readonly fields: number };
}

const KNOWN = new Set(['id', 'service', 'severity', 'startedAtMs', 'summary', 'release', 'evidence']);
const MAX_EVIDENCE = 20;
const MAX_TEXT = 500;
/** Longer than this is cut before the patterns run, so a huge log line cannot stall the pager. */
const MAX_SCAN = 8000;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const SECRET_NAME = 'api[_-]?key|secret|token|passw(?:or)?d|cookie|session|authorization|private[_-]?key';
const ASSIGNED = new RegExp(String.raw`\b[\w-]*(?:${SECRET_NAME})["']?\s*[:=]\s*(?:"[^"]*"?|'[^']*'?|[^\s,;&]+)`, 'gi');

// In order: a link goes whole, before its parts can look like something else.
const SCRUB: readonly (readonly [pattern: RegExp, shown: string])[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY[\s\S]*?(?:-----END [A-Z ]*-----|$)/g, '[secret]'],
  [/\b[a-z][a-z0-9+.-]{1,20}:\/\/\S+/gi, '[link]'],
  [/\b(?:bearer|basic)\s+[\w.~+/=-]{8,}/gi, '[secret]'],
  [ASSIGNED, '[secret]'],
  [/[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[ip]'],
  [/(?<![\w:])(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}(?![\w:])|(?<![\w:])(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?(?![\w:])/gi, '[ip]'],
  [/\+\d[\d ().-]{7,18}\d|\b\d{10,15}\b|\(?\b\d{3,5}\)?[ .-]\d{3,4}[ .-]\d{3,4}\b/g, '[phone]'],
  [/[\w+/=-]{32,}/g, '[secret]'],
];

/** `text` on one line, with credentials, links, email and IP addresses and phone numbers replaced, cut to 500 characters. */
export function redactIncidentText(text: string): string {
  // The cut may land inside a secret, and half of one matches nothing: the broken word goes too.
  let out = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN).replace(/\S+$/, '') : text;
  for (const hit of findSecrets(out)) out = out.replaceAll(hit.match, '[secret]');
  for (const [pattern, shown] of SCRUB) out = out.replace(pattern, shown);
  out = out.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT - 1)}…` : out;
}

/** An id is shown only when it is plainly an id: one odd character or one secret inside, and none of it is. */
const label = (value: string): string => (LABEL.test(value) && redactIncidentText(value) === value ? value : '[redacted]');

export function buildIncidentPacket(input: IncidentInput): IncidentPacket {
  const evidence = input.evidence ?? [];
  const release = input.release;
  return {
    schema: INCIDENT_PACKET_SCHEMA,
    id: label(input.id),
    service: label(input.service),
    severity: input.severity,
    startedAt: new Date(input.startedAtMs).toISOString(),
    summary: redactIncidentText(input.summary),
    release: release === undefined ? null : COMMIT.test(release) ? release : label(release),
    evidence: evidence.slice(0, MAX_EVIDENCE).map(redactIncidentText),
    // Counted, never named: a field nobody expected may carry the secret in its name.
    omitted: { evidence: Math.max(0, evidence.length - MAX_EVIDENCE), fields: Object.keys(input).filter((k) => !KNOWN.has(k)).length },
  };
}
