// Whether one message may leave: a standing consent from the owner must cover it, and the comms-gate wall must pass it.
import { DEFAULT_SEND_WALL_POLICY, checkHumanSendWall } from '../comms-gate/comms-gate.api.ts';
import type { SendAsk } from '../app/index.ts';

export interface Consent {
  readonly id: string;
  /** The person who agreed. */
  readonly approver: string;
  /** May write to someone who has never heard from this app. */
  readonly firstContact: boolean;
  /** May ignore quiet hours in an emergency. */
  readonly emergency: boolean;
  /** One address, or `@domain` for everyone there. Null is anyone in the audience. */
  readonly recipient: string | null;
}

const covers = (consent: Consent, ask: SendAsk): boolean => {
  if (ask.firstContact !== false && ask.audience !== 'internal' && !consent.firstContact) return false;
  // "Internal" is the sender's own claim, so it has to match addresses the owner named.
  if (consent.recipient === null) return ask.audience !== 'internal';
  const to = ask.recipient.trim().toLowerCase(), named = consent.recipient.trim().toLowerCase();
  return named.startsWith('@') ? /^[^@\s,;<>]+@[^@\s,;<>]+$/.test(to) && to.endsWith(named) : to === named;
};

/** The reasons this message may not go, as rule names only. None means it may. */
export function judgeSend(ask: SendAsk, consents: readonly Consent[], nowMs: number): { consent?: Consent; reasons: readonly string[] } {
  if (!ask.id.trim() || !ask.recipient.trim() || !ask.tenant.id.trim()) return { reasons: ['send/incomplete'] };
  const fits = consents.filter(one => covers(one, ask));
  const consent = fits.find(one => one.emergency) ?? fits[0];
  if (!consent) return { reasons: [ask.firstContact !== false && ask.audience !== 'internal' ? 'send/no-consent-first-contact' : 'send/no-consent'] };
  const findings = checkHumanSendWall({
    id: ask.id, channel: ask.channel, audience: ask.audience, firstContact: ask.firstContact !== false,
    urgency: ask.emergency ? 'emergency' : 'normal', approvedBy: consent.approver, approvalToken: 'consent:' + consent.id,
    sentAtUtc: new Date(nowMs).toISOString(), clientTimeZone: ask.timeZone, recipient: ask.recipient, body: ask.body,
    ...(ask.sender === undefined ? {} : { senderAgent: ask.sender }),
    ...(ask.subject === undefined ? {} : { subject: ask.subject }),
    tenant: {
      tenantId: ask.tenant.id, brandName: ask.tenant.brand, forbiddenBrands: ask.tenant.otherBrands,
      forbiddenTenantIds: ask.tenant.otherTenantIds ?? [], foreignPiiValues: ask.tenant.otherPeople ?? [],
    },
  }, { ...DEFAULT_SEND_WALL_POLICY, allowEmergencyQuietOverride: consent.emergency });
  return { consent, reasons: [...new Set(findings.map(one => one.rule))] };
}
