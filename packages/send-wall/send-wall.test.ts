import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { connect, counts, Refused, type Ports, type SendAsk } from '../app/index.ts';
import { grantSendConsent, lateReceipts, revokeSendConsent, sendWall, type SendConsent } from './index.ts';

const NOON = Date.UTC(2026, 0, 5, 12), HOUR = 3_600_000;
function shop(): { app: ReturnType<typeof connect>; ports: Ports; go: (ms: number) => void; rows: () => unknown[] } {
  const db = new DatabaseSync(':memory:');
  db.exec(counts);
  for (const step of sendWall.tables ?? []) db.exec(step.sqlite);
  let now = NOON, ids = 0;
  const sql: NonNullable<Ports['sql']> = (text, ...args) => db.prepare(text).all(...args);
  const ports: Ports = { now: () => now, random: () => `id-${++ids}`, report: () => {}, sql };
  return {
    app: connect([sendWall], ports), ports, go: (ms) => { now += ms; },
    rows: () => sql('SELECT id,status,provider_id,attempts FROM foundation_send ORDER BY id').map((row) => ({ ...row })),
  };
}
const ask = (change: Partial<SendAsk> = {}) => ({
  phase: 'before' as const, id: 'm1', channel: 'email' as const, audience: 'client' as const, criticality: 'transactional' as const,
  recipient: 'reader@example.com', timeZone: 'UTC', body: 'Your order is ready.', firstContact: false,
  tenant: { id: 'one', brand: 'One', otherBrands: ['Rival Shop'], otherPeople: ['neighbour@example.net'] }, ...change,
});
const owner: SendConsent = { approver: 'Owner', tenant: 'one', channel: 'email', audience: 'client' };
const refused = (reason: string) => (error: unknown): boolean => error instanceof Refused && error.reasons.includes(reason);

test('a standing consent covers every later message until it is taken back or runs out', () => {
  const at = shop();
  assert.throws(() => at.app.run('send', ask()), refused('send/no-consent'));
  const id = grantSendConsent(at.ports, { ...owner, until: NOON + 2 * HOUR });
  at.app.run('send', ask());
  at.app.run('send', ask({ id: 'm2' }));
  at.go(2 * HOUR);
  assert.throws(() => at.app.run('send', ask({ id: 'm3' })), refused('send/no-consent'));
  const standing = grantSendConsent(at.ports, owner);
  assert.notEqual(standing, id);
  at.app.run('send', ask({ id: 'm3' }));
  revokeSendConsent(at.ports, standing);
  assert.throws(() => at.app.run('send', ask({ id: 'm4' })), refused('send/no-consent'));
  assert.equal(at.rows().length, 3);
});

test('PLANTED: each kind of bad message is stopped, nothing is recorded as allowed, and the reasons name nobody', () => {
  const planted: [string, Partial<SendAsk>][] = [
    ['send/no-consent-first-contact', { firstContact: true }],
    ['send/no-consent', { channel: 'sms' }],
    ['send/no-consent', { tenant: { id: 'two', brand: 'Two', otherBrands: [] } }],
    // Calling a client "internal" is the obvious way round, and no owner named this address.
    ['send/no-consent', { audience: 'internal' }],
    ['send/incomplete', { recipient: ' ' }],
    ['comms/wall-quiet-hours', { timeZone: 'Asia/Ho_Chi_Minh', emergency: true }],
    ['comms/wall-self-approval', { sender: 'owner' }],
    ['comms/wall-secret-leak', { body: ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') }],
  ];
  const at = shop();
  grantSendConsent(at.ports, owner);
  at.go(3 * HOUR);
  for (const [reason, change] of planted) {
    assert.throws(() => at.app.run('send', ask(change)), (error: unknown) => {
      assert.ok(error instanceof Refused, String(error));
      assert.ok(error.reasons.includes(reason), `${reason} expected, got ${error.reasons.join()}`);
      assert.doesNotMatch(error.message, /reader|example|Owner/);
      return true;
    });
  }
  for (const body of ['Rival Shop says hello', 'Ask neighbour@example.net', 'Open https://shop.example.com/magic-link?token=abc123']) {
    assert.throws(() => at.app.run('send', ask({ body })), Refused, body);
  }
  assert.deepEqual(at.rows(), []);
});

test('an internal or first message goes only where the owner said, and an emergency needs its own yes', () => {
  const at = shop();
  assert.throws(() => grantSendConsent(at.ports, { ...owner, audience: 'internal' }), refused('consent/needs-recipient'));
  assert.throws(() => grantSendConsent(at.ports, { ...owner, until: NOON }), refused('consent/already-over'));
  assert.throws(() => grantSendConsent(at.ports, { ...owner, approver: ' ' }), refused('consent/incomplete'));
  grantSendConsent(at.ports, { ...owner, audience: 'internal', recipient: '@team.example' });
  at.app.run('send', ask({ id: 'team', audience: 'internal', recipient: 'Cook@Team.example' }));
  for (const recipient of ['cook@team.example.org', 'reader@example.com, cook@team.example', 'cook@notteam.example']) {
    assert.throws(() => at.app.run('send', ask({ audience: 'internal', recipient })), refused('send/no-consent'), recipient);
  }
  grantSendConsent(at.ports, { ...owner, firstContact: true, emergency: true });
  at.app.run('send', ask({ id: 'new', firstContact: true }));
  at.go(10 * HOUR);
  assert.throws(() => at.app.run('send', ask({ id: 'late' })), refused('comms/wall-quiet-hours'));
  at.app.run('send', ask({ id: 'late', emergency: true }));
  grantSendConsent(at.ports, { ...owner, tenant: 'two', approver: 'bot' });
  assert.throws(() => at.app.run('send', ask({ tenant: { id: 'two', brand: 'Two', otherBrands: [] } })), refused('comms/wall-non-human-approver'));
});

test('a receipt only moves forward, needs the provider\'s own id, and cannot exist for a message that was never allowed', () => {
  const at = shop();
  grantSendConsent(at.ports, owner);
  const answer = (status: 'sent' | 'delivered' | 'bounced' | 'failed', providerId?: string) =>
    at.app.run('send', { phase: 'after', id: 'm1', status, ...(providerId ? { providerId } : {}) });
  assert.throws(() => answer('sent', 'p1'), refused('receipt/never-allowed'));
  at.app.run('send', ask());
  assert.throws(() => at.app.run('send', ask()), refused('send/already-sent'));
  assert.throws(() => answer('delivered'), refused('receipt/no-provider-id'));
  answer('failed');
  at.app.run('send', ask());
  answer('sent', 'p1');
  answer('delivered');
  answer('sent', 'p9');
  assert.deepEqual(at.rows(), [{ id: 'm1', status: 'delivered', provider_id: 'p1', attempts: 2 }]);
  assert.throws(() => at.app.run('send', ask()), refused('send/already-sent'));
});

test('a message nobody confirmed, or that bounced, is shown to the owner until it is dealt with', () => {
  const at = shop();
  grantSendConsent(at.ports, owner);
  for (const id of ['quiet', 'bounced', 'fine']) at.app.run('send', ask({ id }));
  at.app.run('send', { phase: 'after', id: 'bounced', status: 'bounced' });
  at.app.run('send', { phase: 'after', id: 'fine', status: 'delivered', providerId: 'p2' });
  assert.deepEqual(lateReceipts(at.ports), ['bounced']);
  at.go(25 * HOUR);
  assert.deepEqual([...lateReceipts(at.ports)].toSorted(), ['bounced', 'quiet']);
  const shown = at.app.describe()[0];
  assert.deepEqual(shown?.evidence.map((one) => one.en), ['Messages allowed out · 3', 'Messages with no proof they arrived · 2']);
  for (const id of ['quiet', 'bounced']) at.app.run('send', { phase: 'after', id, status: 'dead_letter' });
  assert.deepEqual(lateReceipts(at.ports), []);
});

test('with no store nothing leaves, and only this wall\'s own switch turns it off', () => {
  const { ports } = shop(), bare: Ports = { now: ports.now, random: ports.random, report: ports.report };
  assert.throws(() => connect([sendWall], bare).run('send', ask()), refused('send/no-store'));
  const off = connect([sendWall], bare, { off: ['send-wall'] });
  off.run('send', ask());
  assert.deepEqual(off.describe()[0]?.evidence, [{ en: 'Switched off by this app', vi: 'Ứng dụng này đã tắt', alert: true }]);
  assert.throws(() => connect([sendWall], bare, { off: ['send-wal'] }), /Cannot switch off: send-wal/);
  const { optional: _, ...always } = sendWall;
  assert.throws(() => connect([always], bare, { off: ['send-wall'] }), /Cannot switch off/);
  assert.equal(sendWall.check?.(), true);
});
