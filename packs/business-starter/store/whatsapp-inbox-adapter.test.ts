// Real-artifact Tier B tests for the WhatsApp Inbox OSS Adapter: twin mode, then a real 127.0.0.1 loopback HTTP wire server.
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  checkOutgoingImage, createWhatsAppInboxAdapter, sha256Hex, TWIN_PNG_1X1, WHATSAPP_LIMITS, WhatsAppAdapterError,
  type OutboxEvent,
} from './whatsapp-inbox-adapter.ts';

const READER = { seatId: 'seat-read', capabilities: ['whatsapp.read'] };
const SENDER = { seatId: 'seat-send', capabilities: ['whatsapp.read', 'whatsapp.send'] };
const FULL = { seatId: 'seat-full', capabilities: ['whatsapp.read', 'whatsapp.send', 'whatsapp.media'] };

const code = (c: string) => (e: unknown): boolean => e instanceof WhatsAppAdapterError && e.code === c;

/** A syntactically real PNG header claiming width x height (the guard must refuse on the header, before decoding). */
function pngClaiming(width: number, height: number): Uint8Array {
  const b = new Uint8Array(64);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, width);
  new DataView(b.buffer).setUint32(20, height);
  return b;
}

test('image guard: bytes decide type, byte cap and pixel cap (no names, no headers trusted)', () => {
  const ok = checkOutgoingImage(TWIN_PNG_1X1);
  assert.equal(ok.mime, 'image/png');
  assert.equal(ok.width * ok.height, 1);
  assert.equal(ok.sha256, sha256Hex(TWIN_PNG_1X1));
  assert.throws(() => checkOutgoingImage(new TextEncoder().encode('GIF89a-not-allowed')), code('UNSUPPORTED_MEDIA'));
  assert.throws(() => checkOutgoingImage(pngClaiming(5_000, 5_000)), code('TOO_LARGE'));
  const huge = new Uint8Array(WHATSAPP_LIMITS.imageMaxBytes + 1);
  huge.set(TWIN_PNG_1X1);
  assert.throws(() => checkOutgoingImage(huge), code('TOO_LARGE'));
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x20, 0x00, 0x40, 0x03, 0, 0]);
  assert.deepEqual({ w: checkOutgoingImage(jpeg).width, h: checkOutgoingImage(jpeg).height }, { w: 64, h: 32 });
});

test('twin mode: capability RBAC, idempotent send, key conflict, human pace, media hash + single outbox event', async () => {
  let clock = 1_800_000_000_000;
  const events: OutboxEvent[] = [];
  const twin = createWhatsAppInboxAdapter({ mode: 'twin', now: () => clock, onOutboxEvent: (ev) => events.push(ev) });

  assert.equal((await twin.health(READER)).state, 'connected');
  const chats = await twin.listChats(READER);
  assert.deepEqual(chats.map((c) => c.id), ['chat-demo-01', 'chat-demo-team']);
  await assert.rejects(() => twin.sendText(READER, 'chat-demo-01', 'hi', 'idem-twin-0001'), code('DENIED'));
  await assert.rejects(() => twin.sendImage(SENDER, 'chat-demo-01', TWIN_PNG_1X1, '', 'idem-twin-0002'), code('DENIED'));

  const a = await twin.sendText(SENDER, 'chat-demo-01', 'Ready at 14:00.', 'idem-twin-0001');
  const b = await twin.sendText(SENDER, 'chat-demo-01', 'Ready at 14:00.', 'idem-twin-0001');
  assert.equal(a.messageId, b.messageId, 'same key -> same receipt, one send');
  assert.equal(events.filter((e) => e.topic === 'whatsapp.message.sent').length, 1);
  await assert.rejects(() => twin.sendText(SENDER, 'chat-demo-01', 'Different text', 'idem-twin-0001'), code('IDEMPOTENCY_CONFLICT'));

  await assert.rejects(() => twin.sendText(SENDER, 'chat-demo-01', 'too soon', 'idem-twin-0003'), (e: unknown) => {
    return e instanceof WhatsAppAdapterError && e.code === 'RATE_LIMITED' && (e.retryAfterMs ?? 0) > 0;
  });
  clock += WHATSAPP_LIMITS.sendMinGapMs;
  await twin.sendText(SENDER, 'chat-demo-01', 'too soon', 'idem-twin-0003');
  await assert.rejects(() => twin.sendText(SENDER, 'chat-missing', 'x', 'idem-twin-0004'), code('NOT_FOUND'));

  for (const i of Array.from({ length: WHATSAPP_LIMITS.sendPerHour - 2 }, (_, n) => n)) {
    clock += WHATSAPP_LIMITS.sendMinGapMs;
    await twin.sendText(SENDER, 'chat-demo-team', `burst ${i}`, `idem-burst-${String(i).padStart(4, '0')}`);
  }
  clock += WHATSAPP_LIMITS.sendMinGapMs;
  await assert.rejects(() => twin.sendText(SENDER, 'chat-demo-team', 'over', 'idem-burst-over'), code('RATE_LIMITED'));

  clock += 3_600_000;
  const img = await twin.sendImage(FULL, 'chat-demo-team', TWIN_PNG_1X1, 'Board photo', 'idem-twin-img1');
  assert.equal(img.sha256, sha256Hex(TWIN_PNG_1X1));
  assert.equal(img.status, 'sent');

  clock += WHATSAPP_LIMITS.sendMinGapMs;
  await twin.sendText(SENDER, 'chat-demo-01', 'Same words', 'idem-dup-aaaa');
  clock += WHATSAPP_LIMITS.sendMinGapMs;
  await assert.rejects(() => twin.sendText(SENDER, 'chat-demo-01', 'Same words', 'idem-dup-bbbb'), code('DUPLICATE_CONTENT'));
  clock += WHATSAPP_LIMITS.duplicateWindowMs;
  await twin.sendText(SENDER, 'chat-demo-01', 'Same words', 'idem-dup-bbbb');

  for (const n of Array.from({ length: WHATSAPP_LIMITS.proactivePerChatPerDay }, (_, i) => i)) {
    clock += WHATSAPP_LIMITS.sendMinGapMs;
    await twin.sendText(SENDER, 'chat-demo-01', `Notice ${n}`, `idem-pro-${n}-aaaa`, { kind: 'proactive' });
  }
  clock += WHATSAPP_LIMITS.sendMinGapMs;
  await assert.rejects(() => twin.sendText(SENDER, 'chat-demo-01', 'One more', 'idem-pro-over', { kind: 'proactive' }), code('RATE_LIMITED'));
  await twin.sendText(SENDER, 'chat-demo-01', 'A reply is never counted', 'idem-pro-reply');

  const m1 = await twin.fetchMedia(FULL, 'chat-demo-01', 'wa-2', sha256Hex(TWIN_PNG_1X1));
  await twin.fetchMedia(FULL, 'chat-demo-01', 'wa-2');
  assert.equal(m1.sha256, sha256Hex(m1.bytes));
  await assert.rejects(() => twin.fetchMedia(FULL, 'chat-demo-01', 'wa-2', '0'.repeat(64)), code('INTEGRITY'));
  await assert.rejects(() => twin.fetchMedia(SENDER, 'chat-demo-01', 'wa-2'), code('DENIED'));
  assert.equal(events.filter((e) => e.topic === 'whatsapp.media.received').length, 1, 'media announced once per (chat, message, sha)');
});

interface Wire {
  readonly sends: Record<string, number>;
  readonly landed: Map<string, string>;
  readonly bodies: Record<string, unknown>[];
  readonly lastImageSha: string[];
  readonly auth: string[];
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
  });
}

const field = (v: unknown, k: string): string => {
  if (typeof v !== 'object' || v === null || !(k in v)) return '';
  const x: unknown = Reflect.get(v, k);
  return typeof x === 'string' ? x : '';
};

/** A v0.7-shaped loopback gateway: key dedupe (landed sends only), 202 quiet-hours queue, 409 duplicate, 503 link down. */
function gateway(wire: Wire, media: Uint8Array) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    wire.auth.push(req.headers.authorization ?? '');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (status: number, v: unknown): void => {
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(v));
    };
    if (url.pathname === '/health') return json(200, { link: { state: 'connected', connected: true, reconnects: 0 }, sendEnabled: true });
    if (url.pathname === '/chats') {
      return json(200, { chats: [{ jid: 'chat-live-1', name: 'Live demo', isGroup: false, lastTs: 1, unread: 2 }, { bad: true }] });
    }
    if (url.pathname === '/chats/chat-live-1/messages') {
      return json(200, { messages: [{ chat: 'chat-live-1', id: 'm-1', fromMe: false, ts: 10, kind: 'text', text: 'hello' }, { id: '' }] });
    }
    const send = /^\/chats\/([^/]+)\/send$/.exec(url.pathname);
    if (req.method === 'POST' && send !== null) {
      const chat = decodeURIComponent(send[1] ?? '');
      wire.sends[chat] = (wire.sends[chat] ?? 0) + 1;
      const raw: unknown = JSON.parse(await readBody(req));
      if (typeof raw === 'object' && raw !== null) wire.bodies.push({ ...raw });
      const key = field(raw, 'key');
      const prior = wire.landed.get(`${chat}/${key}`);
      if (prior !== undefined) return json(200, { id: prior, deduped: true });
      if (chat === 'chat-unknown') return json(404, { error: 'unknown chat' });
      if (chat === 'chat-busy') return json(429, { error: 'too fast', retryAfterMs: 2500 });
      if (chat === 'chat-down') return json(503, { error: 'link down', retryAfterMs: 15000 });
      if (chat === 'chat-dup') return json(409, { error: 'duplicate', duplicateOf: 'wire-first' });
      if (chat === 'chat-quiet') return json(202, { qid: 'q-1', notBefore: 1_800_000_000_000, code: 'quiet_hours' });
      const id = `wire-${chat}-${wire.sends[chat] ?? 0}`;
      const image = field(raw, 'image');
      if (image !== '') wire.lastImageSha.push(sha256Hex(Buffer.from(image, 'base64')));
      if (chat.startsWith('chat-flaky')) {
        wire.landed.set(`${chat}/${key}`, id);
        return json(502, { error: 'link send failed after upload' });
      }
      wire.landed.set(`${chat}/${key}`, id);
      return json(200, { id });
    }
    if (url.pathname === '/media/chat-live-1/m-media') {
      res.setHeader('content-type', 'image/png');
      res.setHeader('content-length', String(media.byteLength));
      res.end(Buffer.from(media));
      return undefined;
    }
    if (url.pathname === '/media/chat-live-1/m-declared-huge') {
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', String(64 * 1024));
      res.write(Buffer.alloc(1024));
      return undefined;
    }
    if (url.pathname === '/media/chat-live-1/m-streamed-huge') {
      res.setHeader('content-type', 'application/octet-stream');
      for (const chunk of Array.from({ length: 8 }, () => Buffer.alloc(8 * 1024))) res.write(chunk);
      res.end();
      return undefined;
    }
    if (url.pathname === '/hang/health') return undefined;
    return json(404, { error: 'no route' });
  };
}

test('live mode: real 127.0.0.1 loopback wire server, same physics as twin', async (t) => {
  process.env['WA_LANE2_TEST_TOKEN'] = 'synthetic-test-token';
  const wire: Wire = { sends: {}, landed: new Map(), bodies: [], lastImageSha: [], auth: [] };
  const handler = gateway(wire, TWIN_PNG_1X1);
  const srv = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((r) => { srv.listen(0, '127.0.0.1', () => { r(); }); });
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const addr = srv.address();
  assert.ok(addr !== null && typeof addr === 'object');
  const base = `http://127.0.0.1:${(addr satisfies AddressInfo).port}`;
  const events: OutboxEvent[] = [];
  const live = createWhatsAppInboxAdapter({
    mode: 'live', liveBaseUrl: base, apiTokenEnv: 'WA_LANE2_TEST_TOKEN', mediaMaxBytes: 16 * 1024, onOutboxEvent: (ev) => events.push(ev),
  });
  const sentEvents = (): number => events.filter((e) => e.topic === 'whatsapp.message.sent').length;

  assert.deepEqual(await live.health(READER), { state: 'connected', connected: true });
  assert.deepEqual((await live.listChats(READER)).map((c) => c.id), ['chat-live-1'], 'malformed rows dropped by decoder');
  assert.deepEqual((await live.listMessages(READER, 'chat-live-1', 5)).map((m) => m.text), ['hello']);
  assert.ok(wire.auth.every((h) => h === 'Bearer synthetic-test-token'), 'token read from env var name, sent as bearer');

  const [s1, s2] = await Promise.all([
    live.sendText(SENDER, 'chat-live-1', 'On our way', 'idem-live-0001'),
    live.sendText(SENDER, 'chat-live-1', 'On our way', 'idem-live-0001'),
  ]);
  const s3 = await live.sendText(SENDER, 'chat-live-1', 'On our way', 'idem-live-0001');
  assert.equal(s1.messageId, s2.messageId);
  assert.equal(s1.messageId, s3.messageId);
  assert.equal(wire.sends['chat-live-1'], 1, 'concurrent + sequential retries hit the wire once');
  assert.deepEqual(wire.bodies[0], { text: 'On our way', kind: 'reply', key: 'idem-live-0001' }, 'v0.7 body carries key + kind');
  assert.equal(sentEvents(), 1);

  await assert.rejects(() => live.sendText(SENDER, 'chat-unknown', 'x', 'idem-live-0404'), code('NOT_FOUND'));
  await assert.rejects(() => live.sendText(SENDER, 'chat-unknown', 'x', 'idem-live-0404'), code('NOT_FOUND'));
  assert.equal(wire.sends['chat-unknown'], 2, 'a definite 4xx refusal releases the key');
  await assert.rejects(() => live.sendText(SENDER, 'chat-busy', 'x', 'idem-live-0429'), (e: unknown) => {
    return e instanceof WhatsAppAdapterError && e.code === 'RATE_LIMITED' && e.retryAfterMs === 2500;
  });
  await assert.rejects(() => live.sendText(SENDER, 'chat-down', 'x', 'idem-live-0503'), (e: unknown) => {
    return e instanceof WhatsAppAdapterError && e.code === 'LINK_DOWN' && e.retryAfterMs === 15000;
  });
  await assert.rejects(() => live.sendText(SENDER, 'chat-dup', 'x', 'idem-live-0409'), (e: unknown) => {
    return e instanceof WhatsAppAdapterError && e.code === 'DUPLICATE_CONTENT' && e.message.includes('wire-first');
  });
  const queued = await live.sendText(SENDER, 'chat-quiet', 'Morning update', 'idem-live-0202', { kind: 'proactive' });
  assert.deepEqual([queued.status, queued.queueId, queued.messageId], ['queued', 'q-1', null]);
  assert.equal(sentEvents(), 1, 'a queued send is not announced as sent');

  await assert.rejects(() => live.sendText(SENDER, 'chat-flaky', 'x', 'idem-live-0502'), code('OUTCOME_UNKNOWN'));
  const healed = await live.sendText(SENDER, 'chat-flaky', 'x', 'idem-live-0502');
  assert.equal(healed.messageId, 'wire-chat-flaky-1', 'same-key retry after an ambiguous 502 returns the landed id (v0.7 dedupe)');
  assert.equal(wire.sends['chat-flaky'], 2);
  assert.equal(sentEvents(), 2);

  const legacy = createWhatsAppInboxAdapter({ mode: 'live', liveBaseUrl: base, apiTokenEnv: 'WA_LANE2_TEST_TOKEN', upstreamKeyDedupe: false });
  await assert.rejects(() => legacy.sendText(SENDER, 'chat-flaky-legacy', 'x', 'idem-legacy-01'), code('OUTCOME_UNKNOWN'));
  await assert.rejects(() => legacy.sendText(SENDER, 'chat-flaky-legacy', 'x', 'idem-legacy-01'), code('OUTCOME_UNKNOWN'));
  assert.equal(wire.sends['chat-flaky-legacy'], 1, 'pre-0.7 gateway (no key dedupe): ambiguous outcome poisons the key, no blind resend');

  const img = await live.sendImage(FULL, 'chat-live-1', TWIN_PNG_1X1, 'Proof photo', 'idem-live-img1');
  assert.deepEqual(wire.lastImageSha, [sha256Hex(TWIN_PNG_1X1)], 'wire received exactly the checked bytes');
  assert.equal(img.sha256, sha256Hex(TWIN_PNG_1X1));

  const media = await live.fetchMedia(FULL, 'chat-live-1', 'm-media', sha256Hex(TWIN_PNG_1X1));
  assert.equal(media.mime, 'image/png');
  assert.equal(media.byteLength, TWIN_PNG_1X1.byteLength);
  await live.fetchMedia(FULL, 'chat-live-1', 'm-media');
  assert.equal(events.filter((e) => e.topic === 'whatsapp.media.received').length, 1);
  await assert.rejects(() => live.fetchMedia(FULL, 'chat-live-1', 'm-declared-huge'), code('TOO_LARGE'));
  await assert.rejects(() => live.fetchMedia(FULL, 'chat-live-1', 'm-streamed-huge'), code('TOO_LARGE'));
  await assert.rejects(() => live.fetchMedia(FULL, 'chat-live-1', 'm-missing'), code('NOT_FOUND'));
  await assert.rejects(() => live.fetchMedia(READER, 'chat-live-1', 'm-media'), code('DENIED'));

  const hung = createWhatsAppInboxAdapter({ mode: 'live', liveBaseUrl: `${base}/hang` });
  const t0 = Date.now();
  await assert.rejects(() => hung.health(READER), (e: unknown) => e instanceof Error && e.name === 'TimeoutError');
  const waited = Date.now() - t0;
  assert.ok(waited >= 4_900 && waited < 8_000, `bounded by AbortSignal.timeout(5_000), waited ${waited}ms`);
});
