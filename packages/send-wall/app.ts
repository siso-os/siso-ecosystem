import { Refused, count, counted, type Evidence, type Plug, type Ports, type SendAsk, type SendResult, type StoreRow } from '../app/index.ts';
import { createReconcilePolicy, reconcileReceipts } from '../comms-gate/comms-gate.api.ts';
import { judgeSend, type Consent } from './wall.core.ts';

type Ask = (statement: string, ...args: (string | number | null)[]) => readonly StoreRow[];
function store(ports: Ports): Ask {
  // With nowhere to look up consent or write a receipt, nothing may leave.
  if (!ports.sql) throw new Refused('Message', ['send/no-store']);
  return ports.sql;
}

const tables = `CREATE TABLE IF NOT EXISTS foundation_send_consent (id text primary key, approver text not null, tenant text not null, channel text not null,
  audience text not null, recipient text,
  first_contact integer not null, emergency integer not null, given_at bigint not null, until_at bigint, revoked_at bigint);
CREATE TABLE IF NOT EXISTS foundation_send (id text primary key, consent text not null, channel text not null, criticality text not null,
  sent_at bigint not null, status text not null, provider_id text, acked_at bigint, attempts integer not null);`;

export interface SendConsent {
  /** The signed-in owner who agrees. The app checks that it is the owner before it calls. */
  approver: string;
  tenant: string;
  channel: SendAsk['channel'];
  audience: SendAsk['audience'];
  /** One address, or `@domain`. Needed for an internal consent. */
  recipient?: string;
  firstContact?: boolean;
  emergency?: boolean;
  /** When it runs out. Left out, it stands until it is taken back. */
  until?: number;
}
/** The owner agrees once, and messages like this may go until the day it ends or is taken back. */
export function grantSendConsent(ports: Ports, consent: SendConsent): string {
  const sql = store(ports), id = ports.random(), now = ports.now(), to = consent.recipient?.trim();
  const reasons = [
    ...(consent.approver.trim() && consent.tenant.trim() ? [] : ['consent/incomplete']),
    ...(to === '' || to === '@' || consent.audience === 'internal' && !to ? ['consent/needs-recipient'] : []),
    ...(consent.until !== undefined && !(Number.isSafeInteger(consent.until) && consent.until > now) ? ['consent/already-over'] : []),
  ];
  if (reasons.length) throw new Refused('Consent', reasons);
  sql(
    `INSERT INTO foundation_send_consent (id,approver,tenant,channel,audience,recipient,first_contact,emergency,given_at,until_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, consent.approver.trim(), consent.tenant, consent.channel, consent.audience, to ?? null,
    consent.firstContact ? 1 : 0, consent.emergency ? 1 : 0, now, consent.until ?? null,
  );
  return id;
}
export function revokeSendConsent(ports: Ports, id: string): void {
  store(ports)('UPDATE foundation_send_consent SET revoked_at=? WHERE id=? AND revoked_at IS NULL', ports.now(), id);
}

const consentOf = (row: StoreRow): Consent => ({
  id: String(row['id']), approver: String(row['approver']), recipient: typeof row['recipient'] === 'string' ? row['recipient'] : null,
  firstContact: Number(row['first_contact']) === 1, emergency: Number(row['emergency']) === 1,
});
function before(ask: SendAsk, ports: Ports): void {
  const sql = store(ports), now = ports.now();
  const old = sql('SELECT status FROM foundation_send WHERE id=?', ask.id)[0]?.['status'];
  // Only a send known to have failed may go again. One with no answer yet may well have arrived.
  if (old !== undefined && old !== 'failed') throw new Refused('Message', ['send/already-sent']);
  const standing = sql(
    `SELECT id,approver,recipient,first_contact,emergency FROM foundation_send_consent
      WHERE tenant=? AND channel=? AND audience=? AND revoked_at IS NULL AND (until_at IS NULL OR until_at>?) ORDER BY given_at,id`,
    ask.tenant.id, ask.channel, ask.audience, now,
  ).map(consentOf);
  const { consent, reasons } = judgeSend(ask, standing, now);
  if (!consent || reasons.length) throw new Refused('Message', reasons);
  if (old === undefined) {
    sql(
      'INSERT INTO foundation_send (id,consent,channel,criticality,sent_at,status,attempts) VALUES (?,?,?,?,?,?,1)',
      ask.id, consent.id, ask.channel, ask.criticality, now, 'queued',
    );
  } else {
    sql('UPDATE foundation_send SET consent=?,sent_at=?,status=?,provider_id=NULL,acked_at=NULL,attempts=attempts+1 WHERE id=?',
      consent.id, now, 'queued', ask.id);
  }
  count(ports, 'send-allowed');
}

// Providers repeat themselves and answer out of order. A later answer may only move a message forward.
const rank: Readonly<Record<string, number>> = { queued: 0, sent: 1, delivered: 2, bounced: 3, failed: 3, dead_letter: 4 };
function after(id: string, status: SendResult, providerId: string | undefined, ports: Ports): void {
  const sql = store(ports), row = sql('SELECT status,provider_id FROM foundation_send WHERE id=?', id)[0];
  const to = rank[status], from = rank[String(row?.['status'])];
  if (to === undefined) throw new Refused('Receipt', ['receipt/unknown-status']);
  if (!row || from === undefined) throw new Refused('Receipt', ['receipt/never-allowed']);
  const known = providerId?.trim() || (typeof row['provider_id'] === 'string' ? row['provider_id'] : '');
  if ((status === 'sent' || status === 'delivered') && !known) throw new Refused('Receipt', ['receipt/no-provider-id']);
  if (to <= from) return;
  sql('UPDATE foundation_send SET status=?,provider_id=?,acked_at=? WHERE id=?', status, known || null, status === 'sent' ? null : ports.now(), id);
}

const channel = (value: unknown): SendAsk['channel'] =>
  value === 'email' || value === 'whatsapp' || value === 'zalo' || value === 'sms' ? value : 'webhook';
const criticality = (value: unknown): SendAsk['criticality'] => value === 'bulk' || value === 'transactional' ? value : 'critical';
const state = (value: unknown): SendResult | 'queued' =>
  value === 'sent' || value === 'delivered' || value === 'bounced' || value === 'failed' || value === 'dead_letter' ? value : 'queued';

/** Messages that need a person: no answer in time, or failed and never put aside. */
export function lateReceipts(ports: Ports): readonly string[] {
  const rows = store(ports)(
    "SELECT * FROM foundation_send WHERE status IN ('queued','sent','bounced','failed') ORDER BY sent_at DESC,id LIMIT 500",
  );
  const sends = rows.map(row => ({
    id: String(row['id']), channel: channel(row['channel']), criticality: criticality(row['criticality']), sentAtMs: Number(row['sent_at']),
    status: state(row['status']), attemptCount: Number(row['attempts']),
    ...(typeof row['provider_id'] === 'string' ? { providerMessageId: row['provider_id'] } : {}),
  }));
  const prefix = 'sends.';
  return [...new Set(reconcileReceipts(sends, [], createReconcilePolicy(ports.now()))
    .filter(one => one.at.startsWith(prefix)).map(one => one.at.slice(prefix.length)))];
}

const probe = (body: string): SendAsk => ({
  id: 'probe', channel: 'email', audience: 'client', criticality: 'transactional', recipient: 'reader@example.com', timeZone: 'UTC',
  body, firstContact: false, tenant: { id: 'one', brand: 'One', otherBrands: ['Two'] },
});
const plug: Plug = {
  id: 'send-wall', guard: true, optional: true,
  does: {
    en: 'A message only leaves if the owner agreed to messages like it, and the app records whether it arrived.',
    vi: 'Tin nhắn chỉ được gửi khi chủ đã đồng ý loại tin đó, và ứng dụng ghi lại tin có đến nơi hay không.',
  },
  tables: [{ number: 1, sqlite: tables, postgres: tables }],
  sockets: { send(event, ports) {
    if (event.phase === 'before') before(event, ports);
    else after(event.id, event.status, event.providerId, ports);
  } },
  evidence(ports) {
    const n = lateReceipts(ports).length;
    const late: Evidence[] = n ? [{ en: `Messages with no proof they arrived · ${n}`, vi: `Tin chưa rõ đã đến nơi · ${n}`, alert: true }] : [];
    return [...counted(ports, 'send-allowed', { en: 'Messages allowed out · {n}', vi: 'Tin được phép gửi · {n}' }), ...late];
  },
  check() {
    const noon = Date.UTC(2026, 0, 5, 12), owner: Consent = { id: 'probe', approver: 'Owner', recipient: null, firstContact: false, emergency: false };
    const passes = (body: string, consents: readonly Consent[]) => judgeSend(probe(body), consents, noon).reasons.length === 0;
    return passes('Your order is ready.', [owner]) && !passes('Your order is ready.', []) && !passes('Two says hello.', [owner]) &&
      !passes('Open https://shop.example.com/magic-link?token=abc123', [owner]) && !passes(['-----BEGIN', 'PRIVATE KEY-----'].join(' '), [owner]);
  },
};
export default plug;
