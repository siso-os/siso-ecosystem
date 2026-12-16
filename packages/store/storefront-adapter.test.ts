// Real-artifact Tier B tests for Software Storefront HTML generator + Support Inbox OSS Adapter (twin & loopback live).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createSupportInboxAdapter, loadStorefrontDoc, renderStorefrontHtml,
  resolveCatalogPath, type OutboxEvent,
} from './index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('storefront generator renders all 25 blocks + 5 rejected tools with zero external CDNs or fonts', () => {
  const catPath = resolveCatalogPath(REPO_ROOT);
  assert.ok(catPath, 'starter-25-blocks.json must resolve from corpus/');
  const doc = loadStorefrontDoc(catPath);
  const html = renderStorefrontHtml(doc);
  assert.equal(doc.blocks.length, 25);
  assert.ok((doc.rejected?.length ?? 0) >= 5);
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /SISO Software Store/);
  assert.match(html, /support-inbox/);
  assert.match(html, /siso\.modules\/2/);
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|fonts\.googleapis|unpkg|jsdelivr)/i, 'zero external CDNs');
});

test('support-inbox twin mode: enforces capabilities, idempotency, and emits EDG outbox events', async () => {
  const events: OutboxEvent[] = [];
  const twin = createSupportInboxAdapter({ mode: 'twin', onOutboxEvent: (ev) => events.push(ev) });
  const readonlySeat = { seatId: 'seat-r1', capabilities: ['support.read'] };
  const staffSeat = { seatId: 'seat-s1', capabilities: ['support.read', 'support.reply', 'support.assign'] };

  const list = await twin.listConversations(readonlySeat);
  assert.equal(list.length, 1);
  await assert.rejects(() => twin.reply(readonlySeat, 'conv-101', 'hi', 'idem-1'), /DENIED/);

  const m1 = await twin.reply(staffSeat, 'conv-101', 'Moved to 14:00!', 'idem-1');
  const m2 = await twin.reply(staffSeat, 'conv-101', 'Moved to 14:00!', 'idem-1');
  assert.equal(m1.id, m2.id, 'idempotency key prevents duplicate sends');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.topic, 'support.message.received');
});

test('support-inbox live mode: hits real 127.0.0.1 loopback HTTP wire server identically to twin', async (t) => {
  const events: OutboxEvent[] = [];
  const srv = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/api/v1/conversations') {
      const conv = { id: 'conv-live-1', contactRef: 'c-1', channel: 'whatsapp', status: 'open', assigneeSeat: null, messages: [] };
      res.end(JSON.stringify({ conversations: [conv] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/conversations/conv-live-1/messages') {
      const msg = {
        id: 'msg-live-9', conversationId: 'conv-live-1', channel: 'whatsapp',
        sender: 'agent', body: 'ok', createdAt: '2026-12-10T08:30:00Z',
      };
      res.end(JSON.stringify(msg));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => { srv.listen(0, '127.0.0.1', () => { r(); }); });
  t.after(() => srv.close());
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const { port } = addr;

  const live = createSupportInboxAdapter({
    mode: 'live', liveBaseUrl: `http://127.0.0.1:${port}`, onOutboxEvent: (ev) => events.push(ev),
  });
  const staff = { seatId: 'seat-s2', capabilities: ['support.read', 'support.reply'] };
  const list = await live.listConversations(staff);
  assert.equal(list[0]?.id, 'conv-live-1');
  const sent = await live.reply(staff, 'conv-live-1', 'ok', 'idem-live-1');
  assert.equal(sent.id, 'msg-live-9');
  assert.equal(events.length, 1);
});
