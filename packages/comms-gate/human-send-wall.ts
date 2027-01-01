// Fail-closed outbound message wall enforcing:
// (a) explicit human approval for client-facing comms (blocks autonomous first-contact spam),
// (b) quiet-hours & timezone checks (canonical UTC vs client local window),
// (c) zero brand, secret, or PII leakage across tenant boundaries.
import { findSecrets } from '../contract/contract.api.ts';
import { finding } from './finding.ts';
import type { Finding } from './finding.ts';
import { checkOutboundLinkSafety } from './link-safety.ts';
import type { LinkSafetyPolicy } from './link-safety.ts';
import type { CommsChannel } from './receipt-reconciler.ts';

export type MessageAudience = 'internal' | 'client' | 'prospect' | 'external';
export type MessageUrgency = 'normal' | 'high' | 'emergency';

export interface QuietHoursWindow {
  /** Inclusive local start hour in 0..23 (e.g. 21 for 21:00). */
  readonly startHour: number;
  /** Exclusive local end hour in 0..23 (e.g. 8 for 08:00). */
  readonly endHour: number;
}

export interface TenantBoundary {
  readonly tenantId: string;
  readonly brandName: string;
  /** Foreign brand names that must never appear in outbound messages for this tenant. */
  readonly forbiddenBrands: readonly string[];
  /** Foreign tenant IDs that must never appear in outbound messages for this tenant. */
  readonly forbiddenTenantIds?: readonly string[];
  /** Foreign PII strings (emails, phone numbers, IDs from other tenants) that must never leak. */
  readonly foreignPiiValues?: readonly string[];
  /** Optional allowlist of recipient email domains when restricted. */
  readonly allowedRecipientDomains?: readonly string[];
}

export interface OutboundMessage {
  readonly id: string;
  readonly channel: CommsChannel;
  readonly audience: MessageAudience;
  readonly firstContact?: boolean;
  readonly urgency?: MessageUrgency;
  readonly senderAgent?: string;
  readonly approvedBy?: string;
  readonly approvalToken?: string;
  readonly sentAtUtc: string;
  readonly clientTimeZone: string;
  readonly recipient?: string;
  readonly subject?: string;
  readonly body: string;
  readonly tenant: TenantBoundary;
}

export interface SendWallPolicy {
  readonly quietHours: QuietHoursWindow;
  readonly allowEmergencyQuietOverride: boolean;
  readonly minApprovalTokenLength: number;
  readonly linkSafety?: LinkSafetyPolicy;
}

export const DEFAULT_SEND_WALL_POLICY: SendWallPolicy = {
  quietHours: { startHour: 21, endHour: 8 },
  allowEmergencyQuietOverride: true,
  minApprovalTokenLength: 8,
};

const CANONICAL_UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const NON_HUMAN_APPROVER = /^(?:bot|agent|auto|system|cron|llm|ai|worker|daemon|scheduler)(?:[-_.\s].*)?$/i;
const SSN_PATTERN = /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/;
const CARD_CANDIDATE = /\b(?:\d[ -]*?){13,19}\b/g;
const PRIVATE_KEY_MARKER = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const EXTERNAL_AUDIENCES: ReadonlySet<MessageAudience> = new Set(['client', 'prospect', 'external']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let doubleIt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    const code = digits.charCodeAt(i) - 48;
    if (code < 0 || code > 9) return false;
    let n = doubleIt ? code * 2 : code;
    if (n > 9) n -= 9;
    sum += n;
    doubleIt = !doubleIt;
  }
  return sum % 10 === 0;
}

function containsPaymentCard(text: string): boolean {
  CARD_CANDIDATE.lastIndex = 0;
  for (const match of text.matchAll(CARD_CANDIDATE)) {
    const digits = match[0].replace(/[ -]/g, '');
    if (passesLuhn(digits)) return true;
  }
  return false;
}

function isValidCanonicalUtc(iso: string): number | null {
  if (!CANONICAL_UTC_ISO.test(iso)) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const roundTrip = new Date(ms).toISOString();
  // Reject overflowed calendar dates like 2026-02-30T00:00:00Z that JS Date silently rolls over.
  if (roundTrip.slice(0, 10) !== iso.slice(0, 10)) return null;
  return ms;
}

function resolveLocalHour(ms: number, timeZone: string): number | null {
  if (timeZone.trim().length === 0) return null;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    });
    const hourPart = fmt.formatToParts(new Date(ms)).find((p) => p.type === 'hour')?.value;
    if (hourPart === undefined) return null;
    const hour = Number(hourPart);
    return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
  } catch {
    return null;
  }
}

function isInQuietHours(hour: number, window: QuietHoursWindow): boolean {
  if (window.startHour === window.endHour) return false;
  if (window.startHour < window.endHour) {
    return hour >= window.startHour && hour < window.endHour;
  }
  return hour >= window.startHour || hour < window.endHour;
}

function checkApproval(msg: OutboundMessage, policy: SendWallPolicy, at: string): Finding[] {
  if (!EXTERNAL_AUDIENCES.has(msg.audience)) return [];
  const out: Finding[] = [];
  const approver = msg.approvedBy?.trim() ?? '';
  const token = msg.approvalToken?.trim() ?? '';

  if (approver.length === 0 || token.length < policy.minApprovalTokenLength) {
    const rule = msg.firstContact === true ? 'comms/wall-first-contact-unapproved' : 'comms/wall-missing-approval';
    out.push(
      finding(
        rule,
        `${at}.approval`,
        `Outbound ${msg.audience} message "${msg.id}" lacks explicit human approval (approvedBy + approvalToken >= ${policy.minApprovalTokenLength} chars).`,
        'Obtain explicit human sign-off and attach approvedBy and approvalToken before sending external comms.',
      ),
    );
    return out;
  }

  if (NON_HUMAN_APPROVER.test(approver)) {
    out.push(
      finding(
        'comms/wall-non-human-approver',
        `${at}.approval`,
        `Outbound ${msg.audience} message "${msg.id}" was approved by non-human identity "${approver}".`,
        'Require a named human approver rather than a bot, agent, or system account.',
      ),
    );
  }

  if (msg.senderAgent !== undefined && msg.senderAgent.trim().toLowerCase() === approver.toLowerCase()) {
    out.push(
      finding(
        'comms/wall-self-approval',
        `${at}.approval`,
        `Outbound ${msg.audience} message "${msg.id}" was self-approved by sender "${approver}".`,
        'Separate message drafting from human send approval.',
      ),
    );
  }
  return out;
}

function checkQuietHours(msg: OutboundMessage, policy: SendWallPolicy, at: string): Finding[] {
  const out: Finding[] = [];
  const ms = isValidCanonicalUtc(msg.sentAtUtc);
  if (ms === null) {
    out.push(
      finding(
        'comms/wall-non-utc-time',
        `${at}.sentAtUtc`,
        `Outbound message "${msg.id}" has non-canonical or non-UTC timestamp "${msg.sentAtUtc}".`,
        'Pass canonical UTC ISO-8601 ending in "Z" (e.g. 2026-12-29T14:00:00Z).',
      ),
    );
    return out;
  }

  const localHour = resolveLocalHour(ms, msg.clientTimeZone);
  if (localHour === null) {
    out.push(
      finding(
        'comms/wall-invalid-timezone',
        `${at}.clientTimeZone`,
        `Outbound message "${msg.id}" specifies invalid IANA timezone "${msg.clientTimeZone}".`,
        'Use a valid IANA timezone identifier (e.g. America/New_York, Asia/Ho_Chi_Minh, Europe/London).',
      ),
    );
    return out;
  }

  if (!EXTERNAL_AUDIENCES.has(msg.audience)) return out;
  const emergencyAllowed = policy.allowEmergencyQuietOverride && msg.urgency === 'emergency';
  if (!emergencyAllowed && isInQuietHours(localHour, policy.quietHours)) {
    out.push(
      finding(
        'comms/wall-quiet-hours',
        `${at}.quietHours`,
        `Outbound ${msg.audience} message "${msg.id}" lands at local hour ${String(localHour).padStart(2, '0')}:xx in ${msg.clientTimeZone} `
          + `(quiet window ${policy.quietHours.startHour}:00-${policy.quietHours.endHour}:00).`,
        'Queue delivery for the next client business window or mark genuine incidents as emergency.',
      ),
    );
  }
  return out;
}

function checkBoundaryLeaks(msg: OutboundMessage, at: string): Finding[] {
  const out: Finding[] = [];
  const combined = `${msg.subject ?? ''}\n${msg.body}`;

  const secrets = findSecrets(combined);
  if (secrets.length > 0 || PRIVATE_KEY_MARKER.test(combined)) {
    const names = secrets.map((s) => s.id).join(', ') || 'private-key';
    out.push(
      finding(
        'comms/wall-secret-leak',
        `${at}.body`,
        `Outbound message "${msg.id}" contains secret material (${names}).`,
        'Strip credentials, tokens, and private keys before outbound delivery.',
      ),
    );
  }

  for (const brand of msg.tenant.forbiddenBrands) {
    const trimmed = brand.trim();
    if (trimmed.length === 0) continue;
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(trimmed)}(?![a-z0-9])`, 'i');
    if (re.test(combined)) {
      out.push(
        finding(
          'comms/wall-brand-leak',
          `${at}.tenant`,
          `Outbound message "${msg.id}" for tenant "${msg.tenant.tenantId}" mentions forbidden brand "${trimmed}".`,
          'Remove cross-tenant brand references and render strictly from the active tenant template.',
        ),
      );
    }
  }

  for (const foreignId of msg.tenant.forbiddenTenantIds ?? []) {
    const trimmed = foreignId.trim();
    if (trimmed.length === 0) continue;
    if (combined.toLowerCase().includes(trimmed.toLowerCase())) {
      out.push(
        finding(
          'comms/wall-tenant-leak',
          `${at}.tenant`,
          `Outbound message "${msg.id}" for tenant "${msg.tenant.tenantId}" leaks foreign tenant identifier "${trimmed}".`,
          'Isolate query scope and template bindings strictly to the target tenantId.',
        ),
      );
    }
  }

  for (const foreignPii of msg.tenant.foreignPiiValues ?? []) {
    const trimmed = foreignPii.trim();
    if (trimmed.length === 0) continue;
    if (combined.toLowerCase().includes(trimmed.toLowerCase())) {
      out.push(
        finding(
          'comms/wall-pii-leak',
          `${at}.body`,
          `Outbound message "${msg.id}" leaks foreign-tenant PII across tenant boundary "${msg.tenant.tenantId}".`,
          'Remove cross-tenant personal data before dispatching.',
        ),
      );
    }
  }

  if (SSN_PATTERN.test(combined) || containsPaymentCard(combined)) {
    out.push(
      finding(
        'comms/wall-sensitive-pii',
        `${at}.body`,
        `Outbound message "${msg.id}" contains unmasked sensitive PII (SSN or payment card number).`,
        'Redact or tokenize sensitive personal identifiers before outbound delivery.',
      ),
    );
  }

  const allowedDomains = msg.tenant.allowedRecipientDomains;
  if (allowedDomains !== undefined && allowedDomains.length > 0 && msg.recipient !== undefined) {
    const atIdx = msg.recipient.lastIndexOf('@');
    const domain = atIdx >= 0 ? msg.recipient.slice(atIdx + 1).trim().toLowerCase() : '';
    const allowedSet = new Set(allowedDomains.map((d) => d.trim().toLowerCase()));
    if (domain.length === 0 || !allowedSet.has(domain)) {
      out.push(
        finding(
          'comms/wall-recipient-boundary',
          `${at}.recipient`,
          `Recipient "${msg.recipient}" is outside allowed domains for tenant "${msg.tenant.tenantId}".`,
          'Restrict outbound recipients to the tenant allowlist or obtain an approved exception.',
        ),
      );
    }
  }
  return out;
}

export function checkHumanSendWall(msg: OutboundMessage, policy: SendWallPolicy = DEFAULT_SEND_WALL_POLICY): Finding[] {
  const at = `messages.${msg.id}`;
  const combined = `${msg.subject ?? ''}\n${msg.body}`;
  return [
    ...checkApproval(msg, policy, at),
    ...checkQuietHours(msg, policy, at),
    ...checkBoundaryLeaks(msg, at),
    ...(EXTERNAL_AUDIENCES.has(msg.audience) ? checkOutboundLinkSafety(combined, at, policy.linkSafety) : []),
  ];
}
