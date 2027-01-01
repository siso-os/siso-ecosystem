// Narrow cross-slice API door for packages/comms-gate.
export { checkMailAuth, countSpfLookups } from './mail-auth-check.ts';
export type { MailAuthFixture, SpfLookupAnalysis } from './mail-auth-check.ts';
export { createReconcilePolicy, reconcileReceipts } from './receipt-reconciler.ts';
export type { ChannelHealth, CommsChannel, ReconcilePolicy, SendRecord } from './receipt-reconciler.ts';
export { DEFAULT_SEND_WALL_POLICY, checkHumanSendWall } from './human-send-wall.ts';
export type { OutboundMessage, SendWallPolicy, TenantBoundary } from './human-send-wall.ts';
export { DEFAULT_LINK_SAFETY_POLICY, checkOutboundLinkSafety } from './link-safety.ts';
export type { LinkSafetyPolicy } from './link-safety.ts';
export {
  COMMS_SUPPORT_MEETING_SCHEMA,
  evaluateMeetingGovernance,
  evaluateSupportSla,
} from './support-meeting-gate.ts';
export type {
  MeetingGovernanceInput,
  MeetingGovernancePolicy,
  MeetingGovernanceReport,
  SupportSlaInput,
  SupportSlaPolicy,
  SupportSlaReport,
} from './support-meeting-gate.ts';
export type { Finding, Severity } from './finding.ts';
