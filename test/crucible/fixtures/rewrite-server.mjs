// Rewrite ACME cafe API (the declared prod entrypoint). A different binary (node) from the incumbent (python3), reading the
// SAME real Postgres 16 as the restricted app_user through the siso-platform pg-wire client. Zero deps. Prints "LISTENING <port>".
import { createServer } from 'node:http';

const { PgConn } = await import(process.env.CRUCIBLE_PG_WIRE_URL ?? '');
const tenant = process.env.CRUCIBLE_TENANT ?? '';
const db = await PgConn.connect({
  socketDir: process.env.CRUCIBLE_PG_SOCKET ?? '', port: Number(process.env.CRUCIBLE_PG_PORT), user: 'app_user', database: 'postgres',
});
await db.query('SET ROLE edg_cafe_ops_owner');
await db.queryObjects("SELECT set_config('edg.tenant_id', $1, false)", [tenant]);

const ok = (body) => ({ status: 200, body });
const n = (v) => Number(v ?? 0);

async function customers() {
  const rows = await db.queryObjects('SELECT id, display_name, loyalty_minor FROM cafe.customers__owner ORDER BY display_name');
  return ok(rows.map((r) => ({ id: r.id, display_name: r.display_name, loyalty_minor: n(r.loyalty_minor) })));
}
async function orders() {
  const rows = await db.queryObjects('SELECT id, customer_id, status, total_minor, currency FROM cafe.orders__owner ORDER BY items_summary');
  return ok(rows.map((r) => ({ id: r.id, customer_id: r.customer_id, status: r.status, total_minor: n(r.total_minor), currency: r.currency })));
}
async function totals(where) {
  const [row] = await db.queryObjects(`SELECT count(*) AS c, coalesce(sum(total_minor), 0) AS s FROM cafe.orders__owner ${where}`);
  return { count: n(row?.c), sum: n(row?.s) };
}
async function summary() {
  const t = await totals('');
  return ok({ orders: t.count, revenue_minor: t.sum });
}
async function dailyClose() {
  const t = await totals("WHERE status <> 'cancelled'");
  return ok({ job: 'daily-close', closed: t.count, revenue_minor: t.sum });
}
async function ordersBoard() {
  const t = await totals('');
  return ok({ screen: 'orders-board', columns: ['status', 'total_minor', 'currency'], rows: t.count });
}

const routes = {
  'GET /v1/customers': customers,
  'GET /v1/orders': orders,
  'GET /v1/orders/summary': summary,
  'GET /jobs/daily-close': dailyClose,
  'GET /screens/orders-board': ordersBoard,
};

const server = createServer((req, res) => {
  const route = routes[`${req.method} ${new URL(req.url ?? '/', 'http://x').pathname}`];
  const reply = route ? route() : Promise.resolve({ status: 404, body: { error: 'not found' } });
  reply.then(
    (r) => { res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.body)); },
    (e) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e) })); },
  );
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  process.stdout.write(`LISTENING ${typeof addr === 'object' && addr ? addr.port : 0}\n`);
});
