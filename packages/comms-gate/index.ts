// Front door of comms-gate: email authentication, delivery-receipt reconciliation, and human send-wall checks.
export {
  checkBimi,
  checkDkim,
  checkDmarc,
  checkListUnsubscribe,
  checkMailAuth,
  checkMtaSts,
  checkSpf,
  countSpfLookups,
} from './mail-auth-check.ts';
export type {
  BimiConfig,
  DkimRecord,
  DmarcConfig,
  DomainPurpose,
  MailAuthFixture,
  MailHeaders,
  MtaStsConfig,
  SpfConfig,
  SpfLookupAnalysis,
} from './mail-auth-check.ts';
export {
  COMMS_CHANNELS,
  DEFAULT_ACK_SLA_MS,
  createReconcilePolicy,
  reconcileReceipts,
} from './receipt-reconciler.ts';
export type {
  ChannelHealth,
  CommsChannel,
  ReconcilePolicy,
  SendCriticality,
  SendRecord,
  SendStatus,
} from './receipt-reconciler.ts';
export { DEFAULT_SEND_WALL_POLICY, checkHumanSendWall } from './human-send-wall.ts';
export type {
  MessageAudience,
  MessageUrgency,
  OutboundMessage,
  QuietHoursWindow,
  SendWallPolicy,
  TenantBoundary,
} from './human-send-wall.ts';
export {
  DEFAULT_LINK_SAFETY_POLICY,
  checkOutboundLinkSafety,
  classifyInternalHost,
  extractUrls,
  findCredentialQueryParams,
  isSignInUrl,
} from './link-safety.ts';
export type { LinkSafetyPolicy } from './link-safety.ts';
export {
  COMMS_SUPPORT_MEETING_SCHEMA,
  DEFAULT_MEETING_GOVERNANCE_POLICY,
  DEFAULT_SUPPORT_SLA_POLICY,
  evaluateMeetingGovernance,
  evaluateSupportSla,
  parseMeetingGovernanceInput,
  parseSupportSlaInput,
} from './support-meeting-gate.ts';
export type {
  ActionItemStatus,
  ConsentJurisdiction,
  MeetingActionItem,
  MeetingGovernanceInput,
  MeetingGovernanceMetrics,
  MeetingGovernancePolicy,
  MeetingGovernanceReport,
  MeetingParticipantConsent,
  MeetingRecord,
  MeetingRecordingSpec,
  MeetingStatus,
  SupportPriority,
  SupportQueueTier,
  SupportSlaInput,
  SupportSlaMetrics,
  SupportSlaPolicy,
  SupportSlaReport,
  SupportTicket,
  SupportTicketStatus,
} from './support-meeting-gate.ts';
export { finding } from './finding.ts';
export type { Finding, Severity } from './finding.ts';
