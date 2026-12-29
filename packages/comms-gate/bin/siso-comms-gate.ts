#!/usr/bin/env node
// siso-comms-gate: CLI door for packages/comms-gate. Exit 0 clean, 1 findings, 2 bad usage or unreadable input.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { isRecord, parseStrictJson, shape } from '../../contract/contract.api.ts';
import type { Obj, Shape } from '../../contract/contract.api.ts';
import {
  COMMS_CHANNELS,
  COMMS_SUPPORT_MEETING_SCHEMA,
  DEFAULT_SEND_WALL_POLICY,
  checkHumanSendWall,
  checkMailAuth,
  createReconcilePolicy,
  evaluateMeetingGovernance,
  evaluateSupportSla,
  parseMeetingGovernanceInput,
  parseSupportSlaInput,
  reconcileReceipts,
} from '../index.ts';
import type {
  ChannelHealth,
  CommsChannel,
  DkimRecord,
  DomainPurpose,
  Finding,
  MailAuthFixture,
  MessageAudience,
  MessageUrgency,
  OutboundMessage,
  SendCriticality,
  SendRecord,
  SendStatus,
  SendWallPolicy,
} from '../index.ts';

const USAGE = [
  'usage: siso-comms-gate <mail-auth|receipts|send-wall|support|meetings|all> --config FILE [--now ISO-TIME] [--json]',
  '  mail-auth  SPF/DKIM/DMARC/List-Unsubscribe/MTA-STS/BIMI offline deliverability gate',
  '  receipts   multi-channel delivery-receipt, SLA, dead-letter, retry-storm, and SPOF verifier',
  '  send-wall  human approval, quiet-hours/timezone, and cross-tenant leak gate',
  '  support    support queue first-response/resolution SLA, orphan, misroute, and reopen-loop gate',
  '  meetings   call/meeting recording consent proof, raw TTL retention, and action-item gate',
  '  all        runs mailAuth, receipts, sendWall, support, and meetings sections present in config',
].join('\n');

const ANY = /^[^\0]{1,4000}$/;
const TOP = Number.MAX_SAFE_INTEGER;
const PURPOSES: readonly DomainPurpose[] = ['transactional', 'bulk', 'marketing', 'parked'];
const CRITICALITIES: readonly SendCriticality[] = ['critical', 'transactional', 'bulk'];
const STATUSES: readonly SendStatus[] = ['queued', 'sent', 'delivered', 'bounced', 'failed', 'dead_letter'];
const AUDIENCES: readonly MessageAudience[] = ['internal', 'client', 'prospect', 'external'];
const URGENCIES: readonly MessageUrgency[] = ['normal', 'high', 'emergency'];

function pickEnum<T extends string>(s: Shape, raw: unknown, at: string, allowed: readonly T[], fallback: T): T {
  const hit = allowed.find((v) => v === raw);
  if (hit === undefined) {
    s.problems.push(`${at}: must be one of ${allowed.join(', ')}`);
    return fallback;
  }
  return hit;
}

function readRows<T>(s: Shape, o: Obj, key: string, allowed: readonly string[], read: (row: Obj, at: string) => T): T[] {
  const list = o[key];
  if (!Array.isArray(list)) {
    s.problems.push(`${key}: must be a list`);
    return [];
  }
  return list.map((item: unknown, i) => {
    const at = `${key}[${i}].`;
    return read(s.obj(item, at, allowed), at);
  });
}

function readStringMap(s: Shape, raw: unknown, at: string): Record<string, string> {
  if (!isRecord(raw)) {
    s.problems.push(`${at}: must be an object of strings`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') s.problems.push(`${at}${k}: must be a string`);
    else out[k] = v;
  }
  return out;
}

function parseMailFixture(s: Shape, raw: unknown, prefix: string): MailAuthFixture {
  const o = s.obj(raw, prefix, ['domain', 'purpose', 'spf', 'dkim', 'dmarc', 'headers', 'mtaSts', 'bimi']);
  const domain = s.str(o, 'domain', prefix, ANY);
  const purpose = pickEnum(s, o['purpose'], `${prefix}purpose`, PURPOSES, 'transactional');
  const spfRaw = o['spf'];
  const spf = spfRaw === undefined ? undefined : (() => {
    const p = `${prefix}spf.`;
    const so = s.obj(spfRaw, p, ['record', 'includeRecords']);
    const inc = so['includeRecords'] === undefined ? undefined : readStringMap(s, so['includeRecords'], `${p}includeRecords.`);
    return { record: s.str(so, 'record', p, ANY), ...(inc !== undefined ? { includeRecords: inc } : {}) };
  })();
  const dkim = o['dkim'] === undefined ? undefined : readRows(
    s,
    o,
    'dkim',
    ['selector', 'keyBits', 'algorithm', 'publicKeyPresent'],
    (r, at): DkimRecord => {
      const alg = r['algorithm'] === undefined ? undefined : s.str(r, 'algorithm', at, ANY);
      return {
        selector: s.str(r, 'selector', at, ANY),
        keyBits: s.int(r, 'keyBits', at, 0, 16384),
        publicKeyPresent: s.bool(r, 'publicKeyPresent', at),
        ...(alg !== undefined ? { algorithm: alg } : {}),
      };
    },
  );
  const dmarcRaw = o['dmarc'];
  const dmarc = dmarcRaw === undefined ? undefined : {
    record: s.str(s.obj(dmarcRaw, `${prefix}dmarc.`, ['record']), 'record', `${prefix}dmarc.`, ANY),
  };
  const headersRaw = o['headers'];
  const headers = headersRaw === undefined ? undefined : (() => {
    const ho = s.obj(headersRaw, `${prefix}headers.`, ['listUnsubscribe', 'listUnsubscribePost']);
    const u = ho['listUnsubscribe'] === undefined ? undefined : s.str(ho, 'listUnsubscribe', `${prefix}headers.`, ANY);
    const up = ho['listUnsubscribePost'] === undefined ? undefined : s.str(ho, 'listUnsubscribePost', `${prefix}headers.`, ANY);
    return { ...(u !== undefined ? { listUnsubscribe: u } : {}), ...(up !== undefined ? { listUnsubscribePost: up } : {}) };
  })();
  const mtaRaw = o['mtaSts'];
  const mtaSts = mtaRaw === undefined ? undefined : (() => {
    const p = `${prefix}mtaSts.`;
    const mo = s.obj(mtaRaw, p, ['id', 'mode', 'maxAgeSeconds', 'mx']);
    const mode = pickEnum(s, mo['mode'], `${p}mode`, ['enforce', 'testing', 'none'] as const, 'none');
    return {
      id: s.str(mo, 'id', p, ANY),
      mode,
      maxAgeSeconds: s.int(mo, 'maxAgeSeconds', p, 0, TOP),
      mx: s.strs(mo, 'mx', p, ANY, 100),
    };
  })();
  const bimiRaw = o['bimi'];
  const bimi = bimiRaw === undefined ? undefined : {
    record: s.str(s.obj(bimiRaw, `${prefix}bimi.`, ['record']), 'record', `${prefix}bimi.`, ANY),
  };
  return {
    domain,
    purpose,
    ...(spf !== undefined ? { spf } : {}),
    ...(dkim !== undefined ? { dkim } : {}),
    ...(dmarc !== undefined ? { dmarc } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(mtaSts !== undefined ? { mtaSts } : {}),
    ...(bimi !== undefined ? { bimi } : {}),
  };
}

function runMailAuth(s: Shape, raw: unknown): Finding[] {
  if (isRecord(raw) && Array.isArray(raw['domains'])) {
    const fixtures = raw['domains'].map((item: unknown, i) => parseMailFixture(s, item, `domains[${i}].`));
    return fixtures.flatMap((f) => checkMailAuth(f));
  }
  return checkMailAuth(parseMailFixture(s, raw, ''));
}

function runReceipts(s: Shape, raw: unknown, nowMs: number): Finding[] {
  const o = s.obj(raw, '', ['sends', 'channels', 'policy']);
  const sends = readRows(
    s,
    o,
    'sends',
    ['id', 'channel', 'criticality', 'sentAtMs', 'status', 'providerMessageId', 'ackedAtMs', 'attemptCount', 'deadLettered', 'recipientKey'],
    (r, at): SendRecord => {
      const providerId = r['providerMessageId'] === undefined ? undefined : s.str(r, 'providerMessageId', at, ANY);
      const ackedAtMs = r['ackedAtMs'] === undefined ? undefined : s.int(r, 'ackedAtMs', at, 0, TOP);
      const deadLettered = r['deadLettered'] === undefined ? undefined : s.bool(r, 'deadLettered', at);
      const recipientKey = r['recipientKey'] === undefined ? undefined : s.str(r, 'recipientKey', at, ANY);
      return {
        id: s.str(r, 'id', at, ANY),
        channel: pickEnum<CommsChannel>(s, r['channel'], `${at}channel`, COMMS_CHANNELS, 'email'),
        criticality: pickEnum(s, r['criticality'], `${at}criticality`, CRITICALITIES, 'transactional'),
        sentAtMs: s.int(r, 'sentAtMs', at, 0, TOP),
        status: pickEnum(s, r['status'], `${at}status`, STATUSES, 'queued'),
        attemptCount: s.int(r, 'attemptCount', at, 0, 10_000),
        ...(providerId !== undefined ? { providerMessageId: providerId } : {}),
        ...(ackedAtMs !== undefined ? { ackedAtMs } : {}),
        ...(deadLettered !== undefined ? { deadLettered } : {}),
        ...(recipientKey !== undefined ? { recipientKey } : {}),
      };
    },
  );
  const channels = o['channels'] === undefined ? [] : readRows(
    s,
    o,
    'channels',
    ['channel', 'healthy', 'supportsCritical'],
    (r, at): ChannelHealth => {
      const supportsCritical = r['supportsCritical'] === undefined ? undefined : s.bool(r, 'supportsCritical', at);
      return {
        channel: pickEnum<CommsChannel>(s, r['channel'], `${at}channel`, COMMS_CHANNELS, 'email'),
        healthy: s.bool(r, 'healthy', at),
        ...(supportsCritical !== undefined ? { supportsCritical } : {}),
      };
    },
  );
  const pRaw = o['policy'];
  const policy = pRaw === undefined ? createReconcilePolicy(nowMs) : (() => {
    const po = s.obj(pRaw, 'policy.', ['nowMs', 'maxAttemptsPerMessage', 'retryStormWindowMs', 'retryStormThreshold', 'minHealthyCriticalChannels']);
    const effectiveNow = po['nowMs'] === undefined ? nowMs : s.int(po, 'nowMs', 'policy.', 0, TOP);
    return createReconcilePolicy(effectiveNow, {
      ...(po['maxAttemptsPerMessage'] !== undefined ? { maxAttemptsPerMessage: s.int(po, 'maxAttemptsPerMessage', 'policy.', 1, 1000) } : {}),
      ...(po['retryStormWindowMs'] !== undefined ? { retryStormWindowMs: s.int(po, 'retryStormWindowMs', 'policy.', 1, TOP) } : {}),
      ...(po['retryStormThreshold'] !== undefined ? { retryStormThreshold: s.int(po, 'retryStormThreshold', 'policy.', 1, 100_000) } : {}),
      ...(po['minHealthyCriticalChannels'] !== undefined
        ? { minHealthyCriticalChannels: s.int(po, 'minHealthyCriticalChannels', 'policy.', 1, 10) }
        : {}),
    });
  })();
  return reconcileReceipts(sends, channels, policy);
}

function parseOutboundMessage(s: Shape, raw: unknown, prefix: string): OutboundMessage {
  const o = s.obj(raw, prefix, [
    'id', 'channel', 'audience', 'firstContact', 'urgency', 'senderAgent', 'approvedBy', 'approvalToken',
    'sentAtUtc', 'clientTimeZone', 'recipient', 'subject', 'body', 'tenant',
  ]);
  const tp = `${prefix}tenant.`;
  const to = s.obj(o['tenant'], tp, ['tenantId', 'brandName', 'forbiddenBrands', 'forbiddenTenantIds', 'foreignPiiValues', 'allowedRecipientDomains']);
  const firstContact = o['firstContact'] === undefined ? undefined : s.bool(o, 'firstContact', prefix);
  const urgency = o['urgency'] === undefined ? undefined : pickEnum(s, o['urgency'], `${prefix}urgency`, URGENCIES, 'normal');
  const senderAgent = o['senderAgent'] === undefined ? undefined : s.str(o, 'senderAgent', prefix, ANY);
  const approvedBy = o['approvedBy'] === undefined ? undefined : s.str(o, 'approvedBy', prefix, ANY);
  const approvalToken = o['approvalToken'] === undefined ? undefined : s.str(o, 'approvalToken', prefix, ANY);
  const recipient = o['recipient'] === undefined ? undefined : s.str(o, 'recipient', prefix, ANY);
  const subject = o['subject'] === undefined ? undefined : s.str(o, 'subject', prefix, ANY);
  return {
    id: s.str(o, 'id', prefix, ANY),
    channel: pickEnum<CommsChannel>(s, o['channel'], `${prefix}channel`, COMMS_CHANNELS, 'email'),
    audience: pickEnum(s, o['audience'], `${prefix}audience`, AUDIENCES, 'client'),
    sentAtUtc: s.str(o, 'sentAtUtc', prefix, ANY),
    clientTimeZone: s.str(o, 'clientTimeZone', prefix, ANY),
    body: s.str(o, 'body', prefix, /^[\s\S]{0,65536}$/),
    tenant: {
      tenantId: s.str(to, 'tenantId', tp, ANY),
      brandName: s.str(to, 'brandName', tp, ANY),
      forbiddenBrands: s.strs(to, 'forbiddenBrands', tp, ANY, 500),
      ...(to['forbiddenTenantIds'] !== undefined ? { forbiddenTenantIds: s.strs(to, 'forbiddenTenantIds', tp, ANY, 500) } : {}),
      ...(to['foreignPiiValues'] !== undefined ? { foreignPiiValues: s.strs(to, 'foreignPiiValues', tp, ANY, 500) } : {}),
      ...(to['allowedRecipientDomains'] !== undefined ? { allowedRecipientDomains: s.strs(to, 'allowedRecipientDomains', tp, ANY, 500) } : {}),
    },
    ...(firstContact !== undefined ? { firstContact } : {}),
    ...(urgency !== undefined ? { urgency } : {}),
    ...(senderAgent !== undefined ? { senderAgent } : {}),
    ...(approvedBy !== undefined ? { approvedBy } : {}),
    ...(approvalToken !== undefined ? { approvalToken } : {}),
    ...(recipient !== undefined ? { recipient } : {}),
    ...(subject !== undefined ? { subject } : {}),
  };
}

function runSendWall(s: Shape, raw: unknown): Finding[] {
  const o = s.obj(raw, '', ['messages', 'policy']);
  const pRaw = o['policy'];
  const policy: SendWallPolicy = pRaw === undefined ? DEFAULT_SEND_WALL_POLICY : (() => {
    const po = s.obj(pRaw, 'policy.', ['quietHours', 'allowEmergencyQuietOverride', 'minApprovalTokenLength']);
    const qRaw = po['quietHours'];
    const quietHours = qRaw === undefined ? DEFAULT_SEND_WALL_POLICY.quietHours : (() => {
      const qo = s.obj(qRaw, 'policy.quietHours.', ['startHour', 'endHour']);
      return {
        startHour: s.int(qo, 'startHour', 'policy.quietHours.', 0, 23),
        endHour: s.int(qo, 'endHour', 'policy.quietHours.', 0, 23),
      };
    })();
    return {
      quietHours,
      allowEmergencyQuietOverride: po['allowEmergencyQuietOverride'] === undefined
        ? DEFAULT_SEND_WALL_POLICY.allowEmergencyQuietOverride
        : s.bool(po, 'allowEmergencyQuietOverride', 'policy.'),
      minApprovalTokenLength: po['minApprovalTokenLength'] === undefined
        ? DEFAULT_SEND_WALL_POLICY.minApprovalTokenLength
        : s.int(po, 'minApprovalTokenLength', 'policy.', 1, 256),
    };
  })();
  const list = o['messages'];
  if (!Array.isArray(list)) {
    s.problems.push('messages: must be a list');
    return [];
  }
  return list.flatMap((item: unknown, i) => checkHumanSendWall(parseOutboundMessage(s, item, `messages[${i}].`), policy));
}

function runSupport(s: Shape, raw: unknown, nowIso: string): Finding[] {
  const normalized = isRecord(raw) && raw['evaluatedAt'] === undefined ? { ...raw, evaluatedAt: nowIso } : raw;
  const parsed = parseSupportSlaInput(normalized);
  if (!parsed.ok) {
    s.problems.push(`support: ${parsed.error}`);
    return [];
  }
  return [...evaluateSupportSla(parsed.value).findings];
}

function runMeetings(s: Shape, raw: unknown, nowIso: string): Finding[] {
  const normalized = isRecord(raw) && raw['evaluatedAt'] === undefined ? { ...raw, evaluatedAt: nowIso } : raw;
  const parsed = parseMeetingGovernanceInput(normalized);
  if (!parsed.ok) {
    s.problems.push(`meetings: ${parsed.error}`);
    return [];
  }
  return [...evaluateMeetingGovernance(parsed.value).findings];
}

function runAll(s: Shape, raw: unknown, nowMs: number, nowIso: string): Finding[] {
  const o = s.obj(raw, '', ['mailAuth', 'receipts', 'sendWall', 'support', 'meetings']);
  if (
    o['mailAuth'] === undefined
    && o['receipts'] === undefined
    && o['sendWall'] === undefined
    && o['support'] === undefined
    && o['meetings'] === undefined
  ) {
    s.problems.push('config: name at least one of mailAuth, receipts, sendWall, support, meetings');
    return [];
  }
  const out: Finding[] = [];
  if (o['mailAuth'] !== undefined) out.push(...runMailAuth(s, o['mailAuth']));
  if (o['receipts'] !== undefined) out.push(...runReceipts(s, o['receipts'], nowMs));
  if (o['sendWall'] !== undefined) out.push(...runSendWall(s, o['sendWall']));
  if (o['support'] !== undefined) out.push(...runSupport(s, o['support'], nowIso));
  if (o['meetings'] !== undefined) out.push(...runMeetings(s, o['meetings'], nowIso));
  return out;
}

const VALID_VERBS = new Set(['mail-auth', 'receipts', 'send-wall', 'support', 'meetings', 'all']);

export function main(
  argv: readonly string[],
  write: (text: string) => void = (t) => {
    process.stdout.write(t);
  },
): number {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        now: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    if (values.help === true) {
      write(`${USAGE}\n`);
      return 0;
    }
    const [verb, ...extra] = positionals;
    const nowMs = values.now === undefined ? Date.now() : Date.parse(values.now);
    if (Number.isNaN(nowMs)) throw new Error('--now is not a time');
    const nowIso = values.now ?? new Date(nowMs).toISOString();
    if (extra.length > 0 || values.config === undefined || verb === undefined || !VALID_VERBS.has(verb)) {
      write(`${USAGE}\n`);
      return 2;
    }
    const parsedFile = parseStrictJson(readFileSync(values.config, 'utf8'));
    if (!parsedFile.ok) throw new Error(parsedFile.error);
    const raw = parsedFile.value;
    const read = shape();
    let findings: Finding[];
    switch (verb) {
      case 'mail-auth':
        findings = runMailAuth(read, raw);
        break;
      case 'receipts':
        findings = runReceipts(read, raw, nowMs);
        break;
      case 'send-wall':
        findings = runSendWall(read, raw);
        break;
      case 'support':
        findings = runSupport(read, raw, nowIso);
        break;
      case 'meetings':
        findings = runMeetings(read, raw, nowIso);
        break;
      default:
        findings = runAll(read, raw, nowMs, nowIso);
        break;
    }
    if (read.problems.length > 0) {
      findings = read.problems.map((p) => ({
        rule: 'comms/config',
        at: 'config',
        severity: 'error',
        message: p,
        fix: 'Correct the comms-gate config.',
      }));
    }
    const schema = verb === 'support' || verb === 'meetings' ? COMMS_SUPPORT_MEETING_SCHEMA : 'siso.comms-gate/1';
    if (values.json === true) {
      write(`${JSON.stringify({ schema, check: verb, ok: findings.length === 0, findings }, null, 2)}\n`);
    } else {
      write(
        findings.length === 0
          ? `${verb}: clean\n`
          : findings.map((f) => `${f.at}  ${f.rule}\n  ${f.message}\n  fix: ${f.fix}\n`).join(''),
      );
    }
    return findings.length === 0 ? 0 : 1;
  } catch (e) {
    write(`siso-comms-gate: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
