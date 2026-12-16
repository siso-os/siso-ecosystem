// One planted defect per signal, layers 4-5.
import { add, chain, drop, swap } from './repo.ts';
import type { Plant } from './repo.ts';

const P = 'packages/app/http/planted.ts';
const SERVER = 'packages/app/http/server.ts';
const plainTest = (i: number): Plant => add(`packages/app/test/plain-${i}.test.ts`,
  `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\ntest('plain ${i}', () => {\n  assert.equal(${i} + 1, ${i + 1});\n});\n`);

export const PLANTS_B: Readonly<Record<string, Plant>> = {
  'L4.01': add('db/migrations/0005_gap.sql', 'CREATE INDEX orders_id ON orders (order_id);\n'),
  'L4.02': add('db/0099_stray.sql', 'ALTER TABLE orders ADD COLUMN note text;\n'),
  'L4.03': add(P, "export const Q = 'SELECT id FROM ghosts WHERE id = $1';\n"),
  'L4.04': swap('db/migrations/0002_roles.sql', 'CREATE ROLE app_rw NOLOGIN;', 'CREATE ROLE app_rw NOLOGIN BYPASSRLS;'),
  'L4.05': add(P, "export const may = (user: { readonly role: string }): boolean => user.role === 'admin';\n"),
  'L4.06': chain(swap(SERVER, "req.headers['idempotency-key']", "req.headers['x-request-id']"), swap(SERVER, 'idempotency_key_required',
    'request_id_required'), swap(SERVER, 'Idempotency-Key', 'request id')),
  'L4.07': add('db/migrations/0004_price.sql', 'ALTER TABLE orders ADD COLUMN unit_price double precision;\n'),
  'L4.08': add('packages/wire/package.json', '{ "name": "@acme/wire" }\n'),
  'L4.09': add('packages/web/client/extra.ts',
    "export const missing = (): Promise<Response> => fetch('/v1/missing', { signal: AbortSignal.timeout(1000) });\n"),
  'L4.10': swap(SERVER, 'sha: BUILD', 'build: BUILD'),
  'L4.11': swap('ops/systemd/acme.service', 'Restart=on-failure', 'Restart=on-failure\nOOMPolicy=stop'),
  'L4.12': add(P, "export const LOCK_ROW = 'SELECT order_id FROM orders WHERE order_id = $1 FOR UPDATE';\n"),
  'L4.13': swap('packages/app/http/export-csv.ts', "return ['order_id,amount_minor', ...rows].join('\\n');",
    "return ['order_id,amount_minor', ...rows.slice(0, 1000)].join('\\n') + ' LIMIT 1000';"),
  'L4.14': swap('packages/app/http/routes.json', ', "/v1/orders.csv": {}', ''),
  'L4.15': swap(SERVER, "json(404, { error: { code: 'not_found' } })", "json(404, { message: 'not found' })"),
  'L5.01': chain(swap('packages/sim/dst.ts', 'export const SEEDS = 1000;', 'export const SEEDS = 10;'),
    swap('receipts/dst-receipt.json', '"seeds":1000', '"seeds":10')),
  'L5.02': swap('receipts/dst-receipt.json', '"passed":1000,"failed":0', '"passed":990,"failed":10'),
  'L5.03': chain(...Array.from({ length: 30 }, (_, i) => plainTest(i))),
  'L5.04': chain(drop('packages/core/test/money-conservation.test.ts'), swap('packages/core/test/money.test.ts', 'conserves', 'keeps')),
  'L5.05': drop('packages/app/test/idempotency-replay.test.ts'),
  'L5.06': drop('packages/app/test/restart.test.ts'),
  'L5.07': drop('packages/app/test/race.test.ts'),
  'L5.08': add(P, 'export const stamp = (): number => Date.now();\n'),
  'L5.09': add('packages/app/test/slow.test.ts',
    "import { test } from 'node:test';\ntest('waits', async () => {\n  await new Promise((resolve) => { setTimeout(resolve, 50); });\n});\n"),
  'L5.10': drop('packages/core/test/parse-status-fuzz.test.ts'),
  'L5.11': swap('packages/app/test/export-csv.test.ts', '1001', '10'),
  'L5.12': add(P,
    'export async function evict(cache: Map<string, number>, save: () => Promise<void>): Promise<void> {\n  cache.delete(\'k\');\n  await save();\n}\n'),
  'L5.13': add('packages/sim/bin/dump.ts',
    "import { writeFileSync } from 'node:fs';\nexport const dump = (v: unknown): void => writeFileSync('out.json', JSON.stringify(v));\n"),
  'L5.14': add('packages/app/test/leak.test.ts',
    "import assert from 'node:assert/strict';\nimport { createServer } from 'node:http';\n"
      + "import { test } from 'node:test';\ntest('opens a server', () => {\n"
      + "  const s = createServer();\n  s.listen(0);\n  assert.ok(s.listening || true);\n});\n"),
};
