// HTTP shell: security headers on every response, Idempotency-Key required on writes, one error envelope.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { sumMinor } from '@acme/core';
import { insertOrder, listOrders } from '../store/orders-repo.ts';
import type { Db } from '../store/orders-repo.ts';
import { parseOrder } from './body.ts';
import { ordersCsv } from './export-csv.ts';
import { emitEvent } from './telemetry.ts';

const BUILD = process.env['GIT_SHA'] ?? 'dev';
const PAGE = 500;
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'",
} satisfies Readonly<Record<string, string>>;

interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly type: string;
}

interface Route {
  readonly method: string;
  readonly path: string;
  readonly handle: (db: Db, text: string) => Promise<Reply>;
}

function json(status: number, body: unknown): Reply {
  return { status, body, type: 'application/json' };
}

const TABLE: readonly Route[] = [
  { method: 'GET', path: '/health', handle: async () => json(200, { ok: true, sha: BUILD }) },
  { method: 'GET', path: '/v1/orders', handle: async (db) => json(200, { totalMinor: String(sumMinor(await listOrders(db, PAGE))) }) },
  { method: 'POST', path: '/v1/orders', handle: async (db, text) => {
    const order = parseOrder(text);
    if (order === null) return json(422, { error: { code: 'invalid_order' } });
    await insertOrder(db, order);
    return json(201, { ok: true });
  } },
  { method: 'GET', path: '/v1/orders.csv', handle: async (db) => ({ status: 200, body: ordersCsv(await listOrders(db, PAGE)), type: 'text/csv' }) },
];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { chunks.push(c); });
    req.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

async function dispatch(db: Db, req: IncomingMessage): Promise<Reply> {
  const route = TABLE.find((r) => r.method === req.method && r.path === (req.url ?? ''));
  if (route === undefined) return json(404, { error: { code: 'not_found' } });
  if (req.method === 'POST' && req.headers['idempotency-key'] === undefined) return json(400, { error: { code: 'idempotency_key_required' } });
  try {
    return await route.handle(db, await readBody(req));
  } catch (e: unknown) {
    emitEvent('request_failed', { reason: e instanceof Error ? e.message : 'unknown' });
    return json(500, { error: { code: 'internal' } });
  }
}

function send(res: ServerResponse, reply: Reply): void {
  res.writeHead(reply.status, { ...HEADERS, 'Content-Type': reply.type });
  res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
}

export function startServer(port: number, db: Db): Server {
  const server = createServer((req, res) => {
    dispatch(db, req).then((r) => { send(res, r); }, (e: unknown) => { send(res, json(500, { error: { code: String(e) } })); });
  });
  server.listen(port, '127.0.0.1');
  return server;
}
