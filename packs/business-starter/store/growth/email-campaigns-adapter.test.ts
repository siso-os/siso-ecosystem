// Unit & wire tests for the `email-campaigns` (`knadh/listmonk`) Software Store adapter.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EMAIL_CAMPAIGNS_BLOCK_ID, EMAIL_CAMPAIGNS_CAPABILITIES, EmailCampaignsAdapterError,
  createEmailCampaignsAdapter, createEmailCampaignsTwin, loadEmailCampaignsTwinFixture,
  type EmailCampaignsOutboxEvent, type EmailCampaignsTwinFixture,
} from './email-campaigns-adapter.ts';

const READER = { seatId: 'seat-read', capabilities: ['campaigns.read'] };
const SENDER = { seatId: 'seat-send', capabilities: ['campaigns.read', 'campaigns.send'] };
const SUB_WRITER = { seatId: 'seat-sub', capabilities: ['subscribers.write'] };
const FULL = { seatId: 'seat-full', capabilities: [...EMAIL_CAMPAIGNS_CAPABILITIES] };

const hasErr = (code: string, status?: number, text?: string) => (err: unknown): boolean =>
  err instanceof EmailCampaignsAdapterError
  && err.name === 'EmailCampaignsAdapterError'
  && err.code === code
  && (status === undefined || err.status === status)
  && (text === undefined || err.message.includes(text));

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('fixture loader validates synthetic-only twin fixture and rejects violations', (t) => {
  assert.equal(EMAIL_CAMPAIGNS_BLOCK_ID, 'email-campaigns');
  assert.deepEqual(EMAIL_CAMPAIGNS_CAPABILITIES, ['campaigns.read', 'campaigns.send', 'subscribers.write']);

  const fixture = loadEmailCampaignsTwinFixture();
  assert.equal(fixture.schema, 'siso.twin-fixture/1');
  assert.equal(fixture.block, 'email-campaigns');
  assert.equal(fixture.upstreamOss, 'knadh/listmonk');
  assert.equal(fixture.syntheticOnly, true);
  assert.equal(fixture.defaultListId, 'list-newsletter');
  assert.equal(fixture.lists.length, 2);
  assert.equal(fixture.subscribers.length, 3);
  assert.equal(fixture.subscribers.filter((s) => s.status === 'unsubscribed').length, 1);
  assert.ok(fixture.subscribers.every((s) => s.email.endsWith('@example.com')));
  assert.equal(fixture.campaigns.filter((c) => c.status === 'sent').length, 1);
  assert.equal(fixture.campaigns.filter((c) => c.status === 'draft').length, 1);

  const dir = mkdtempSync(join(tmpdir(), 'siso-email-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writeBad = (name: string, doc: unknown): string => {
    const file = join(dir, `${name}.json`);
    writeFileSync(file, JSON.stringify(doc));
    return file;
  };
  const valid: EmailCampaignsTwinFixture = fixture;
  const cases: readonly [string, unknown, string][] = [
    ['non-obj', [], 'JSON object'],
    ['bad-schema', { ...valid, schema: 'wrong' }, 'schema'],
    ['bad-block', { ...valid, block: 'crm' }, 'block'],
    ['bad-oss', { ...valid, upstreamOss: 'other/repo' }, 'upstreamOss'],
    ['not-synth', { ...valid, syntheticOnly: false }, 'syntheticOnly'],
    ['missing-arrays', { ...valid, lists: 'nope' }, 'arrays'],
    ['non-example', { ...valid, subscribers: [{ ...valid.subscribers[0], email: 'other@example.org' }] }, '@example.com'],
    ['dup-list', { ...valid, lists: [valid.lists[0], valid.lists[0]] }, 'duplicate list id'],
    ['dup-sub-id', { ...valid, subscribers: [valid.subscribers[0], { ...valid.subscribers[1], id: 'sub-1' }] }, 'duplicate subscriber id'],
    ['dup-sub-email', { ...valid, subscribers: [valid.subscribers[0], { ...valid.subscribers[1], email: 'alice@example.com' }] }, 'duplicate subscriber email'],
    ['dup-camp', { ...valid, campaigns: [valid.campaigns[0], valid.campaigns[0]] }, 'duplicate campaign id'],
    ['bad-default', { ...valid, defaultListId: 'list-missing' }, 'defaultListId'],
    ['missing-default', { ...valid, defaultListId: '' }, 'defaultListId'],
    ['bad-list-item', { ...valid, lists: [42] }, 'subscriber list'],
    ['bad-list-id', { ...valid, lists: [{ ...valid.lists[0], id: '' }] }, 'list.id'],
    ['bad-list-name', { ...valid, lists: [{ ...valid.lists[0], name: '' }] }, 'list.name'],
    ['bad-sub-item', { ...valid, subscribers: ['x'] }, 'subscriber'],
    ['bad-sub-id', { ...valid, subscribers: [{ ...valid.subscribers[0], id: '' }] }, 'subscriber.id'],
    ['bad-sub-name', { ...valid, subscribers: [{ ...valid.subscribers[0], name: '' }] }, 'subscriber.name'],
    ['bad-sub-status', { ...valid, subscribers: [{ ...valid.subscribers[0], status: 'paused' }] }, 'subscriber.status'],
    ['bad-camp-item', { ...valid, campaigns: [null] }, 'campaign'],
    ['bad-camp-id', { ...valid, campaigns: [{ ...valid.campaigns[0], id: '' }] }, 'campaign.id'],
    ['bad-camp-name', { ...valid, campaigns: [{ ...valid.campaigns[0], name: '' }] }, 'campaign.name'],
    ['bad-camp-subj', { ...valid, campaigns: [{ ...valid.campaigns[0], subject: '' }] }, 'campaign.subject'],
    ['bad-camp-body', { ...valid, campaigns: [{ ...valid.campaigns[0], body: '' }] }, 'campaign.body'],
    ['bad-camp-ctype', { ...valid, campaigns: [{ ...valid.campaigns[0], contentType: 'pdf' }] }, 'campaign.contentType'],
    ['bad-list-type', { ...valid, lists: [{ ...valid.lists[0], type: 'secret' }] }, 'list.type'],
    ['bad-optin', { ...valid, lists: [{ ...valid.lists[0], optIn: 'triple' }] }, 'list.optIn'],
    ['bad-list-ids', { ...valid, subscribers: [{ ...valid.subscribers[0], listIds: 'bad' }] }, 'listIds'],
    ['empty-list-id', { ...valid, subscribers: [{ ...valid.subscribers[0], listIds: [' '] }] }, 'listId'],
    ['bad-camp-status', { ...valid, campaigns: [{ ...valid.campaigns[0], status: 'paused' }] }, 'campaign.status'],
  ];
  for (const [name, doc, expected] of cases) {
    assert.throws(() => loadEmailCampaignsTwinFixture(writeBad(name, doc)), hasErr('BAD_INPUT', undefined, expected), name);
  }
});

test('twin mode: RBAC, lists, campaigns, terminal sent lock, idempotency, and input guards', async () => {
  const events: EmailCampaignsOutboxEvent[] = [];
  const twin = createEmailCampaignsAdapter({
    mode: 'twin',
    now: () => '2026-12-20T09:00:00Z',
    onOutboxEvent: (ev) => events.push(ev),
  });

  await assert.rejects(() => twin.listLists(SUB_WRITER), hasErr('DENIED'));
  await assert.rejects(() => twin.listCampaigns(SUB_WRITER), hasErr('DENIED'));
  await assert.rejects(() => twin.createCampaign(READER, { name: 'N', subject: 'S', body: 'B', listIds: ['list-vip'] }, 'camp-k1'), hasErr('DENIED'));
  await assert.rejects(() => twin.sendCampaign(READER, 'camp-2', 'send-k1'), hasErr('DENIED'));
  await assert.rejects(() => twin.upsertSubscriber(READER, { email: 'z@example.com', name: 'Z', listIds: ['list-vip'] }, 'sub-k1'), hasErr('DENIED'));
  await assert.rejects(() => twin.unsubscribe(READER, 'alice@example.com'), hasErr('DENIED'));
  await assert.rejects(
    () => twin.ingestCrmContactCreated(READER, { idempotencyKey: 'crm-k1', email: 'n@example.com', name: 'N', optedIn: true }),
    hasErr('DENIED'),
  );

  const lists = await twin.listLists(READER);
  assert.deepEqual(lists.map((l) => l.id), ['list-newsletter', 'list-vip']);
  const campaigns = await twin.listCampaigns(READER);
  assert.deepEqual(campaigns.map((c) => c.id), ['camp-1', 'camp-2']);

  await assert.rejects(
    () => twin.createCampaign(SENDER, { name: ' ', subject: 'S', body: 'B', listIds: ['list-vip'] }, 'bad-k1'),
    hasErr('BAD_INPUT', undefined, 'name'),
  );
  await assert.rejects(
    () => twin.createCampaign(SENDER, { name: 'N', subject: '', body: 'B', listIds: ['list-vip'] }, 'bad-k2'),
    hasErr('BAD_INPUT', undefined, 'subject'),
  );
  await assert.rejects(
    () => twin.createCampaign(SENDER, { name: 'N', subject: 'S', body: '  ', listIds: ['list-vip'] }, 'bad-k3'),
    hasErr('BAD_INPUT', undefined, 'body'),
  );
  await assert.rejects(
    () => twin.createCampaign(SENDER, { name: 'N', subject: 'S', body: 'B', listIds: [] }, 'bad-k4'),
    hasErr('BAD_INPUT', undefined, 'listIds'),
  );
  await assert.rejects(() => twin.createCampaign(SENDER, { name: 'N', subject: 'S', body: 'B', listIds: ['list-vip'] }, 'x'), hasErr('BAD_INPUT'));
  await assert.rejects(() => twin.sendCampaign(SENDER, ' ', 'bad-s1'), hasErr('BAD_INPUT', undefined, 'campaignId'));
  await assert.rejects(
    () => twin.createCampaign(SENDER, { name: 'N', subject: 'S', body: 'B', listIds: ['missing'] }, 'miss-k1'),
    hasErr('NOT_FOUND'),
  );

  const created = await twin.createCampaign(
    SENDER,
    { name: 'Launch', subject: 'We launched', body: '<h1>Hi</h1>', contentType: 'html', listIds: ['list-newsletter', 'list-vip'] },
    'camp-k1',
  );
  const replayed = await twin.createCampaign(
    SENDER,
    { name: 'Launch', subject: 'We launched', body: '<h1>Hi</h1>', contentType: 'html', listIds: ['list-newsletter', 'list-vip'] },
    'camp-k1',
  );
  assert.deepEqual(replayed, created);
  assert.deepEqual(created, {
    id: 'camp-3',
    name: 'Launch',
    subject: 'We launched',
    body: '<h1>Hi</h1>',
    contentType: 'html',
    listIds: ['list-newsletter', 'list-vip'],
    status: 'draft',
    recipientCount: 0,
    sentAt: null,
  });
  await assert.rejects(
    () => twin.createCampaign(SENDER, { name: 'Launch 2', subject: 'Other', body: 'B', listIds: ['list-vip'] }, 'camp-k1'),
    hasErr('IDEMPOTENCY_CONFLICT'),
  );

  // `alice@example.com` is in both lists (counted once), `bob@example.com` is in newsletter, `carol@example.com` is unsubscribed (excluded).
  const sent = await twin.sendCampaign(SENDER, created.id, 'send-k1');
  assert.equal(sent.status, 'sent');
  assert.equal(sent.recipientCount, 2);
  assert.equal(sent.sentAt, '2026-12-20T09:00:00Z');
  assert.deepEqual(await twin.sendCampaign(SENDER, created.id, 'send-k1'), sent);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    topic: 'marketing.campaign.sent',
    idempotencyKey: 'send-k1',
    payload: { campaignId: created.id, subject: 'We launched', listIds: ['list-newsletter', 'list-vip'], recipientCount: 2 },
  });
  await assert.rejects(() => twin.sendCampaign(SENDER, created.id, 'send-k2'), hasErr('CONFLICT'));
  await assert.rejects(() => twin.sendCampaign(SENDER, 'camp-2', 'send-k1'), hasErr('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(() => twin.sendCampaign(SENDER, 'camp-999', 'send-k3'), hasErr('NOT_FOUND'));
  await assert.rejects(() => twin.sendCampaign(SENDER, 'camp-1', 'send-k4'), hasErr('CONFLICT'));
});

test('twin mode: subscriber upsert, unsubscribe, suppression preservation, and zero-recipient block', async () => {
  const twin = createEmailCampaignsTwin({ now: () => '2026-12-21T12:00:00Z' });

  await assert.rejects(
    () => twin.upsertSubscriber(SUB_WRITER, { email: 'not-an-email', name: 'Bad', listIds: ['list-vip'] }, 'sub-bad1'),
    hasErr('BAD_INPUT'),
  );
  await assert.rejects(
    () => twin.upsertSubscriber(SUB_WRITER, { email: 'new@example.com', name: ' ', listIds: ['list-vip'] }, 'sub-bad-n'),
    hasErr('BAD_INPUT', undefined, 'name'),
  );
  await assert.rejects(
    () => twin.upsertSubscriber(SUB_WRITER, { email: 'new@example.com', name: 'New', listIds: ['nope'] }, 'sub-bad2'),
    hasErr('NOT_FOUND'),
  );

  const added = await twin.upsertSubscriber(
    SUB_WRITER,
    { email: '  Dana@Example.com ', name: 'Dana Sample', listIds: ['list-vip'] },
    'sub-k1',
  );
  assert.equal(added.id, 'sub-4');
  assert.equal(added.email, 'dana@example.com');
  assert.equal(added.status, 'enabled');
  assert.deepEqual(await twin.upsertSubscriber(
    SUB_WRITER,
    { email: 'dana@example.com', name: 'Dana Sample', listIds: ['list-vip'] },
    'sub-k1',
  ), added);
  await assert.rejects(
    () => twin.upsertSubscriber(SUB_WRITER, { email: 'dana@example.com', name: 'Other', listIds: ['list-vip'] }, 'sub-k1'),
    hasErr('IDEMPOTENCY_CONFLICT'),
  );

  const merged = await twin.upsertSubscriber(
    SUB_WRITER,
    { email: 'dana@example.com', name: 'Dana Updated', listIds: ['list-newsletter'] },
    'sub-k2',
  );
  assert.equal(merged.id, 'sub-4');
  assert.equal(merged.name, 'Dana Updated');
  assert.deepEqual(merged.listIds, ['list-vip', 'list-newsletter']);
  const blockedDana = await twin.upsertSubscriber(
    SUB_WRITER,
    { email: 'dana@example.com', name: 'Dana Updated', listIds: ['list-vip'], status: 'blocklisted' },
    'sub-k2b',
  );
  assert.equal(blockedDana.status, 'blocklisted');

  // Unsubscribing preserves suppression across future upserts.
  const unsub = await twin.unsubscribe(SUB_WRITER, 'CAROL@example.com');
  assert.equal(unsub.status, 'unsubscribed');
  const stillSuppressed = await twin.upsertSubscriber(
    SUB_WRITER,
    { email: 'carol@example.com', name: 'Carol Renamed', listIds: ['list-vip'], status: 'enabled' },
    'sub-k3',
  );
  assert.equal(stillSuppressed.status, 'unsubscribed');
  await assert.rejects(() => twin.unsubscribe(SUB_WRITER, 'ghost@example.com'), hasErr('NOT_FOUND'));

  // Blocklisted subscriber is also excluded from send count.
  await twin.upsertSubscriber(
    SUB_WRITER,
    { email: 'eve@example.com', name: 'Eve Blocked', listIds: ['list-vip'], status: 'blocklisted' },
    'sub-k4',
  );
  await twin.unsubscribe(SUB_WRITER, 'alice@example.com');
  await twin.unsubscribe(SUB_WRITER, 'dana@example.com');
  await assert.rejects(() => twin.sendCampaign(FULL, 'camp-2', 'send-empty'), hasErr('CONFLICT'));
});

test('twin mode: ingestCrmContactCreated handles opt-in, suppression, duplicate, and idempotency', async () => {
  const twin = createEmailCampaignsTwin();

  await assert.rejects(
    () => twin.ingestCrmContactCreated(SUB_WRITER, {
      idempotencyKey: 'crm-bad-name', email: 'n@example.com', name: ' ', optedIn: true,
    }),
    hasErr('BAD_INPUT', undefined, 'name'),
  );
  await assert.rejects(
    () => twin.ingestCrmContactCreated(SUB_WRITER, {
      idempotencyKey: 'crm-bad-list', email: 'n@example.com', name: 'N', optedIn: true, listId: ' ',
    }),
    hasErr('BAD_INPUT', undefined, 'listId'),
  );
  const declined = await twin.ingestCrmContactCreated(SUB_WRITER, {
    idempotencyKey: 'crm-no-opt',
    email: 'optout@example.com',
    name: 'No Opt',
    optedIn: false,
  });
  assert.deepEqual(declined, { enrolled: false, reason: 'not_opted_in', subscriber: null });

  const enrolled = await twin.ingestCrmContactCreated(SUB_WRITER, {
    idempotencyKey: 'crm-enroll-1',
    email: 'Frank@Example.com',
    name: 'Frank Sample',
    optedIn: true,
  });
  assert.equal(enrolled.enrolled, true);
  assert.equal(enrolled.reason, 'enrolled');
  assert.deepEqual(enrolled.subscriber?.listIds, ['list-newsletter']);

  const replayed = await twin.ingestCrmContactCreated(SUB_WRITER, {
    idempotencyKey: 'crm-enroll-1',
    email: 'frank@example.com',
    name: 'Frank Sample',
    optedIn: true,
  });
  assert.deepEqual(replayed, enrolled);
  await assert.rejects(
    () => twin.ingestCrmContactCreated(SUB_WRITER, {
      idempotencyKey: 'crm-enroll-1',
      email: 'other@example.com',
      name: 'Frank Sample',
      optedIn: true,
    }),
    hasErr('IDEMPOTENCY_CONFLICT'),
  );

  const already = await twin.ingestCrmContactCreated(SUB_WRITER, {
    idempotencyKey: 'crm-enroll-2',
    email: 'frank@example.com',
    name: 'Frank Sample',
    optedIn: true,
  });
  assert.equal(already.enrolled, false);
  assert.equal(already.reason, 'already_enrolled');

  const addedToVip = await twin.ingestCrmContactCreated(SUB_WRITER, {
    idempotencyKey: 'crm-enroll-vip',
    email: 'frank@example.com',
    name: 'Frank Sample',
    optedIn: true,
    listId: 'list-vip',
  });
  assert.equal(addedToVip.enrolled, true);
  assert.deepEqual(addedToVip.subscriber?.listIds, ['list-newsletter', 'list-vip']);

  const suppressed = await twin.ingestCrmContactCreated(SUB_WRITER, {
    idempotencyKey: 'crm-suppressed',
    email: 'carol@example.com',
    name: 'Carol Sample',
    optedIn: true,
  });
  assert.equal(suppressed.enrolled, false);
  assert.equal(suppressed.reason, 'suppressed');
  assert.equal(suppressed.subscriber?.status, 'unsubscribed');
});

test('live mode: URL guard rejects missing, malformed, and non-HTTPS non-loopback endpoints', () => {
  assert.throws(() => createEmailCampaignsAdapter({ mode: 'live' }), hasErr('MISCONFIGURED'));
  assert.throws(() => createEmailCampaignsAdapter({ mode: 'live', liveBaseUrl: '   ' }), hasErr('MISCONFIGURED'));
  assert.throws(() => createEmailCampaignsAdapter({ mode: 'live', liveBaseUrl: 'not a url' }), hasErr('MISCONFIGURED'));
  assert.throws(() => createEmailCampaignsAdapter({ mode: 'live', liveBaseUrl: 'http://lists.example.com' }), hasErr('MISCONFIGURED'));
  assert.throws(() => createEmailCampaignsAdapter({ mode: 'live', liveBaseUrl: 'ftp://127.0.0.1:9000' }), hasErr('MISCONFIGURED'));

  for (const okUrl of ['https://lists.example.com/', 'http://127.0.0.1:9000', 'http://localhost:9000', 'http://[::1]:9000']) {
    const port = createEmailCampaignsAdapter({ mode: 'live', liveBaseUrl: okUrl });
    assert.equal(typeof port.listLists, 'function');
  }
});

test('live mode: listmonk REST wire calls, auth header, manual redirect, outbox event, and crm ingest', async (t) => {
  process.env['EMAIL_CAMP_TEST_TOKEN'] = 'test-token-1';
  t.after(() => { delete process.env['EMAIL_CAMP_TEST_TOKEN']; });

  interface SeenCall {
    readonly url: string;
    readonly method: string;
    readonly auth: string;
    readonly contentType: string;
    readonly redirect: string;
    readonly body: string;
  }
  const calls: SeenCall[] = [];
  const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url;
    const hdrs = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({
      url,
      method: init?.method ?? 'GET',
      auth: hdrs.get('authorization') ?? '',
      contentType: hdrs.get('content-type') ?? '',
      redirect: init?.redirect ?? '',
      body,
    });

    if (url.endsWith('/api/lists')) {
      return jsonRes({ data: { results: [{ id: 1, name: 'News', type: 'public', optin: 'double' }] } });
    }
    if (url.endsWith('/api/campaigns') && init?.method === 'GET') {
      return jsonRes({
        data: {
          results: [{
            id: 10,
            name: 'Digest',
            subject: 'Hi',
            body: 'Hello',
            content_type: 'plain',
            lists: [{ id: 1 }],
            status: 'finished',
            sent: 4,
            send_at: '2026-12-01T00:00:00Z',
          }],
        },
      });
    }
    if (url.endsWith('/api/campaigns') && init?.method === 'POST') {
      return jsonRes({
        data: { id: 11, name: 'Offer', subject: 'Big news', body: 'Body', content_type: 'plain', lists: [1], status: 'draft' },
      });
    }
    if (url.endsWith('/api/campaigns/11') && init?.method === 'GET') {
      return jsonRes({
        data: { id: 11, name: 'Offer', subject: 'Big news', body: 'Body', content_type: 'plain', lists: [{ id: 1 }], status: 'draft' },
      });
    }
    if (url.endsWith('/api/campaigns/12') && init?.method === 'GET') {
      return jsonRes({
        data: { id: 12, name: 'Done', subject: 'Done', body: 'Body', content_type: 'plain', lists: [{ id: 1 }], status: 'sent', sent: 1 },
      });
    }
    if (url.endsWith('/api/campaigns/11/status') && init?.method === 'PUT') {
      return jsonRes({
        data: { id: 11, name: 'Offer', subject: 'Big news', body: 'Body', content_type: 'plain', lists: [1], status: 'running' },
      });
    }
    if (url.includes('/api/subscribers?per_page=all')) {
      return jsonRes({
        data: {
          results: [
            { id: 1, email: 'a@example.net', name: 'A', status: 'enabled', lists: [{ id: 1 }] },
            { id: 2, email: 'b@example.com', name: 'B', status: 'blocklisted', lists: [{ id: 1 }] },
          ],
        },
      });
    }
    if (url.includes('/api/subscribers?query=')) {
      if (url.includes('alice%40example.com')) {
        return jsonRes({ data: { results: [{ id: 5, email: 'alice@example.com', name: 'Alice', status: 'enabled', lists: [{ id: 1 }] }] } });
      }
      if (url.includes('missing%40example.com')) {
        return jsonRes({ data: { results: [] } });
      }
      return jsonRes({ data: { results: [] } });
    }
    if (url.endsWith('/api/subscribers') && init?.method === 'POST') {
      return jsonRes({ data: { id: 9, email: 'new@example.com', name: 'New', status: 'enabled', lists: ['list-newsletter'] } });
    }
    if (url.endsWith('/api/subscribers/5') && init?.method === 'PUT') {
      const parsed = JSON.parse(body) as { name: string; status: string; lists: string[] };
      return jsonRes({ data: { id: 5, email: 'alice@example.com', name: parsed.name, status: parsed.status, lists: parsed.lists } });
    }
    return jsonRes({ error: 'unexpected' }, 404);
  });

  const events: EmailCampaignsOutboxEvent[] = [];
  const live = createEmailCampaignsAdapter({
    mode: 'live',
    liveBaseUrl: 'https://lists.example.com/',
    apiTokenEnv: 'EMAIL_CAMP_TEST_TOKEN',
    now: () => '2026-12-22T08:00:00Z',
    onOutboxEvent: (ev) => events.push(ev),
  });

  const lists = await live.listLists(READER);
  assert.deepEqual(lists, [{ id: '1', name: 'News', type: 'public', optIn: 'double' }]);
  const camps = await live.listCampaigns(READER);
  assert.equal(camps[0]?.status, 'sent');
  assert.equal(camps[0]?.recipientCount, 4);
  assert.equal(camps[0]?.sentAt, '2026-12-01T00:00:00Z');

  const created = await live.createCampaign(SENDER, { name: 'Offer', subject: 'Big news', body: 'Body', listIds: ['1'] }, 'live-c1');
  assert.equal(created.id, '11');
  assert.deepEqual(await live.createCampaign(SENDER, { name: 'Offer', subject: 'Big news', body: 'Body', listIds: ['1'] }, 'live-c1'), created);

  const sent = await live.sendCampaign(SENDER, '11', 'live-s1');
  assert.equal(sent.status, 'sent');
  assert.equal(sent.recipientCount, 1);
  assert.equal(sent.sentAt, '2026-12-22T08:00:00Z');
  assert.deepEqual(events, [{
    topic: 'marketing.campaign.sent',
    idempotencyKey: 'live-s1',
    payload: { campaignId: '11', subject: 'Big news', listIds: ['1'], recipientCount: 1 },
  }]);
  await assert.rejects(() => live.sendCampaign(SENDER, ' ', 'live-s-bad'), hasErr('BAD_INPUT', undefined, 'campaignId'));
  await assert.rejects(() => live.sendCampaign(SENDER, '12', 'live-s2'), hasErr('CONFLICT'));

  const up = await live.upsertSubscriber(SUB_WRITER, { email: 'alice@example.com', name: 'Alice Two', listIds: ['2'] }, 'live-u1');
  assert.equal(up.id, '5');
  assert.equal(up.name, 'Alice Two');
  assert.deepEqual(up.listIds, ['1', '2']);

  const ing = await live.ingestCrmContactCreated(SUB_WRITER, {
    idempotencyKey: 'live-crm1', email: 'new@example.com', name: 'New', optedIn: true,
  });
  assert.equal(ing.enrolled, true);
  assert.equal(ing.subscriber?.id, '9');

  const unsub = await live.unsubscribe(SUB_WRITER, 'alice@example.com');
  assert.equal(unsub.status, 'blocklisted');
  await assert.rejects(() => live.unsubscribe(SUB_WRITER, 'missing@example.com'), hasErr('NOT_FOUND'));

  assert.ok(fetchMock.mock.calls.length > 0);
  assert.ok(calls.every((c) => c.auth === 'token test-token-1'));
  assert.ok(calls.every((c) => c.contentType === 'application/json'));
  assert.ok(calls.every((c) => c.redirect === 'manual'));
  assert.ok(calls.every((c) => c.url.startsWith('https://lists.example.com/api/')));
  const createCall = calls.find((c) => c.url.endsWith('/api/campaigns') && c.method === 'POST');
  assert.deepEqual(JSON.parse(createCall?.body ?? '{}'), {
    name: 'Offer', subject: 'Big news', lists: ['1'], type: 'regular', content_type: 'plain', body: 'Body',
  });
});

test('live mode: error status mapping, body cancellation, malformed payload, and timeout', async (t) => {
  const statusCases: readonly [number, string, string][] = [
    [300, 'UPSTREAM', 'redirected'],
    [302, 'UPSTREAM', 'redirected'],
    [401, 'DENIED', 'list subscriber lists failed'],
    [403, 'DENIED', 'list subscriber lists failed'],
    [404, 'NOT_FOUND', 'list subscriber lists failed'],
    [409, 'CONFLICT', 'list subscriber lists failed'],
    [422, 'BAD_INPUT', 'list subscriber lists failed'],
    [500, 'UPSTREAM', 'list subscriber lists failed'],
    [503, 'UPSTREAM', 'list subscriber lists failed'],
  ];
  let idx = 0;
  let cancelled = 0;
  const extras = ['not-an-object', { data: { notResults: true } }] as const;
  let extraIdx = 0;
  t.mock.method(globalThis, 'fetch', async (): Promise<Response> => {
    const entry = statusCases[idx++];
    if (entry === undefined) return jsonRes(extras[extraIdx++]);
    const stream = new ReadableStream({
      cancel() { cancelled += 1; },
    });
    return new Response(stream, { status: entry[0] });
  });

  const live = createEmailCampaignsAdapter({ mode: 'live', liveBaseUrl: 'http://127.0.0.1:9000', requestTimeoutMs: 500 });
  for (const [status, code, msg] of statusCases) {
    await assert.rejects(() => live.listLists(READER), hasErr(code, status, msg), `HTTP ${status}`);
  }
  assert.equal(cancelled, statusCases.length, 'every error response body is cancelled');
  await assert.rejects(() => live.listLists(READER), hasErr('UPSTREAM'));
  await assert.rejects(() => live.listLists(READER), hasErr('UPSTREAM'));
});

test('live mode: zero enabled recipients refuses send and timeout signal aborts hung call', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url;
    if (url.endsWith('/api/campaigns/20')) {
      return jsonRes({ data: { id: 20, name: 'Empty', subject: 'S', body: 'B', content_type: 'plain', lists: [9], status: 'draft' } });
    }
    if (url.includes('/api/subscribers?per_page=all')) {
      return jsonRes({ data: { results: [{ id: 1, email: 'x@example.com', name: 'X', status: 'unsubscribed', lists: [9] }] } });
    }
    if (url.endsWith('/api/lists')) {
      return new Promise<Response>((_, reject) => {
        const channel = new MessageChannel();
        channel.port1.addEventListener('message', () => {});
        channel.port1.start();
        init?.signal?.addEventListener('abort', () => {
          channel.port1.close();
          channel.port2.close();
          const reason: unknown = init.signal?.reason;
          reject(reason instanceof Error ? reason : new Error('aborted'));
        });
      });
    }
    return jsonRes({ error: 'nope' }, 404);
  });

  const live = createEmailCampaignsAdapter({ mode: 'live', liveBaseUrl: 'https://lists.example.com', requestTimeoutMs: 25 });
  await assert.rejects(() => live.sendCampaign(SENDER, '20', 'empty-s1'), hasErr('CONFLICT'));
  await assert.rejects(() => live.listLists(READER), (err: unknown) => err instanceof Error && err.name === 'TimeoutError');
});

test('live mode: contextual error messages on send, upsert, and unsubscribe failures', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url;
    if (url.endsWith('/api/campaigns/30')) {
      return jsonRes({ data: { id: 30, name: 'C', subject: 'S', body: 'B', content_type: 'plain', lists: [1], status: 'draft' } });
    }
    if (url.includes('/api/subscribers?per_page=all')) {
      return jsonRes({ data: { results: [{ id: 1, email: 'ok@example.com', name: 'Ok', status: 'enabled', lists: [1] }] } });
    }
    if (url.includes('/api/subscribers?query=')) {
      if (url.includes('fail%40example.com')) {
        return jsonRes({ data: { results: [{ id: 7, email: 'fail@example.com', name: 'F', status: 'enabled', lists: [1] }] } });
      }
      return jsonRes({ data: { results: [] } });
    }
    if (url.endsWith('/api/campaigns/30/status') || url.endsWith('/api/subscribers') || (url.endsWith('/api/subscribers/7') && init?.method === 'PUT')) {
      return new Response(new ReadableStream({}), { status: 500 });
    }
    return jsonRes({ error: 'unexpected' }, 404);
  });

  const live = createEmailCampaignsAdapter({ mode: 'live', liveBaseUrl: 'https://lists.example.com' });
  await assert.rejects(() => live.sendCampaign(SENDER, '30', 'ctx-s1'), hasErr('UPSTREAM', 500, 'send campaign failed'));
  await assert.rejects(
    () => live.upsertSubscriber(SUB_WRITER, { email: 'new@example.com', name: 'N', listIds: ['1'] }, 'ctx-u1'),
    hasErr('UPSTREAM', 500, 'upsert subscriber failed'),
  );
  await assert.rejects(() => live.unsubscribe(SUB_WRITER, 'fail@example.com'), hasErr('UPSTREAM', 500, 'unsubscribe subscriber failed'));
});
