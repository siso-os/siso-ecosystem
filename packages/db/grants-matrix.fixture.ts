// A Acme-shaped matrix: 14 roles x 106 capabilities. Synthetic names; the real rows live in app.role_capabilities.
import type { Matrix, RoleDef } from './grants-matrix-check.ts'

const D = (domain: string, verbs: string[]): string[] => verbs.map((v) => `${domain}.${v}`)
const CAPABILITIES: string[] = [
  ...D('creators', ['list', 'read', 'create', 'update', 'archive', 'pii.masked', 'pii.full', 'notes.read', 'notes.write']), // 9
  ...D('shows', ['list', 'read', 'schedule', 'cancel', 'earnings.read', 'private.start', 'private.end', 'transcript.read']), // 8
  ...D('streaming', ['status.read', 'start', 'stop', 'keys.read', 'keys.rotate', 'sites.read', 'sites.connect', 'sites.disconnect', 'heal']), // 9
  ...D('oracle', ['read', 'operate', 'configure', 'override', 'audit.read']), // 5
  ...D('chat', ['read', 'send', 'moderate', 'assign', 'templates.read', 'templates.write', 'export']), // 7
  ...D('payouts', ['list', 'read', 'create', 'approve', 'release', 'export', 'dispute']), // 7
  ...D('billing', ['read', 'invoice.create', 'invoice.void', 'rates.read', 'rates.write']), // 5
  ...D('board', ['read', 'assign', 'reorder', 'notes.write', 'handoff']), // 5
  ...D('onboarding', ['read', 'start', 'step.complete', 'step.reopen', 'approve', 'reject', 'documents.read', 'documents.verify']), // 8
  ...D('reports', ['read', 'export', 'schedule', 'financial.read']), // 4
  ...D('staff', ['roster.read', 'roster.write', 'schedule.read', 'schedule.write', 'payroll.read', 'payroll.write', 'review.read', 'review.write', 'invite', 'deactivate']), // 10
  ...D('admin', ['users.read', 'users.write', 'roles.read', 'roles.write', 'flags.read', 'flags.write', 'audit.read', 'secrets.rotate', 'release.promote', 'release.rollback', 'freeze.lift', 'freeze.set']), // 12
  ...D('infra', ['box.read', 'box.restart', 'deploy.dev', 'deploy.live', 'logs.read', 'metrics.read', 'backup.read', 'backup.restore']), // 8
  ...D('support', ['tickets.read', 'tickets.write', 'tickets.close', 'impersonate']), // 4
  ...D('recruit', ['pipeline.read', 'pipeline.write', 'offer.send']), // 3
  ...D('compliance', ['kyc.read', 'kyc.review', 'dsr.export', 'dsr.erase']), // 4
  ...D('api', ['tokens.read', 'tokens.create', 'tokens.revoke', 'webhooks.read']), // 4
] // 112, trimmed below to exactly 106
const DROP = new Set(['creators.notes.write', 'chat.export', 'billing.invoice.void', 'board.reorder', 'reports.schedule', 'infra.backup.restore'])
export const CATALOG: string[] = CAPABILITIES.filter((c) => !DROP.has(c))

const pick = (...globs: string[]): string[] => CATALOG.filter((c) => globs.some((g) => (g.endsWith('*') ? c.startsWith(g.slice(0, -1)) : c === g)))
const not = (list: string[], ...drop: string[]): string[] => list.filter((c) => !drop.includes(c))

const roles: Record<string, RoleDef> = {
  Viewer: { tier: 'viewer', grants: pick('creators.list', 'creators.read', 'creators.pii.masked', 'shows.list', 'shows.read', 'board.read', 'reports.read') },
  Creator: { tier: 'viewer', grants: pick('shows.list', 'shows.read', 'shows.earnings.read', 'shows.private.start', 'shows.private.end', 'streaming.status.read', 'streaming.start', 'streaming.stop', 'streaming.sites.read', 'streaming.sites.connect', 'streaming.sites.disconnect', 'onboarding.read', 'onboarding.step.complete', 'payouts.list', 'payouts.read', 'payouts.dispute', 'support.tickets.read', 'support.tickets.write') },
  Chatter: { tier: 'operator', inherits: ['Viewer'], grants: pick('chat.read', 'chat.send', 'chat.templates.read', 'creators.notes.read', 'board.notes.write') },
  Moderator: { tier: 'operator', inherits: ['Chatter'], grants: pick('chat.moderate', 'chat.assign', 'chat.templates.write') },
  CSM: { tier: 'operator', inherits: ['Viewer'], grants: pick('creators.update', 'creators.notes.read', 'board.assign', 'board.notes.write', 'board.handoff', 'oracle.read', 'oracle.operate', 'streaming.status.read', 'streaming.sites.read', 'chat.read', 'chat.assign', 'onboarding.*', 'support.tickets.*') },
  Support: { tier: 'operator', inherits: ['Viewer'], grants: pick('support.tickets.*', 'creators.notes.read', 'chat.read', 'streaming.status.read') },
  Recruiter: { tier: 'operator', inherits: ['Viewer'], grants: pick('recruit.*', 'onboarding.read', 'onboarding.start') },
  Accountant: { tier: 'operator', inherits: ['Viewer'], grants: pick('payouts.list', 'payouts.read', 'payouts.create', 'payouts.export', 'billing.*', 'reports.export', 'reports.financial.read', 'staff.payroll.read') },
  Developer: { tier: 'operator', inherits: ['Viewer'], grants: pick('oracle.read', 'oracle.operate', 'oracle.configure', 'oracle.audit.read', 'streaming.*', 'infra.box.read', 'infra.deploy.dev', 'infra.logs.read', 'infra.metrics.read', 'api.*', 'admin.flags.read') },
  Manager: { tier: 'admin', inherits: ['CSM', 'Moderator'], grants: pick('staff.roster.read', 'staff.schedule.*', 'staff.review.*', 'staff.invite', 'shows.schedule', 'shows.cancel', 'shows.earnings.read', 'reports.*', 'payouts.approve', 'onboarding.approve', 'onboarding.reject', 'creators.create', 'creators.archive') },
  Compliance: { tier: 'operator', inherits: ['Viewer'], grants: pick('compliance.*', 'creators.pii.full', 'onboarding.documents.*', 'admin.audit.read', 'oracle.audit.read') },
  Auditor: { tier: 'viewer', inherits: ['Viewer'], grants: pick('admin.audit.read', 'oracle.audit.read', 'payouts.list', 'payouts.read', 'billing.read', 'reports.financial.read', 'staff.payroll.read') },
  Admin: { tier: 'admin', inherits: ['Manager', 'Developer', 'Compliance'], grants: not(pick('billing.*', 'payouts.list', 'payouts.read', 'payouts.export', 'reports.financial.read', 'admin.*', 'staff.*', 'infra.box.restart', 'infra.deploy.live', 'infra.backup.read', 'creators.pii.full'), 'admin.freeze.lift') },
  Owner: { tier: 'admin', inherits: ['Admin'], grants: pick('admin.freeze.lift', 'payouts.release', 'infra.deploy.live', 'infra.box.restart') },
}
// Admin does not inherit Accountant: payouts.create and payouts.approve stay in different roles (separation of duties).
export const EXAMPLE_MATRIX: Matrix = { capabilities: CATALOG, roles }
export const clone = (m: Matrix): Matrix => structuredClone(m)
