// A program that keeps orders and takes each request once. FAULT puts one mistake into it, for the test of the drill.
import { createServer } from 'node:http';

const { PORT, FAULT } = process.env;
const orders = [], answers = new Map(), shut = new Set();
// Long enough for ten requests to arrive, also on a busy computer.
const pause = () => new Promise((ok) => { setTimeout(ok, 200); });

createServer(async (q, r) => {
  let text = '';
  for await (const part of q) text += part;
  const who = /who=(\d)/.exec(q.headers.cookie ?? '')?.[1], sent = q.headers['idempotency-key'];
  const say = (status, body, more = {}) => { r.writeHead(status, { 'content-type': 'application/json', ...more }).end(JSON.stringify(body)); };
  if (q.url === '/enter') { say(200, {}, { 'set-cookie': `who=${JSON.parse(text).who}; HttpOnly; Path=/` }); return; }
  if (q.method === 'GET') { say(200, { orders: orders.filter((o) => o.who === who) }); return; }
  if (shut.has(who)) { say(429, { error: 'Not now.' }); return; }
  const key = FAULT === 'one-for-all' ? sent : `${who} ${sent}`, old = FAULT === 'no-number' ? undefined : answers.get(key);
  if (old !== undefined) {
    if (old.text !== text && FAULT !== 'old-answer' && FAULT !== 'one-for-all') {
      if (FAULT === 'shuts') shut.add(who);
      say(409, { error: 'This number was used for another request.' });
    } else if (FAULT === 'other-answer') say(200, { done: 'already' });
    // In another order, as a database gives it back.
    else say(201, Object.fromEntries(Object.entries(old.body).reverse()));
    return;
  }
  if (FAULT === 'races') await pause();
  const body = { id: orders.length + 1, who, name: JSON.parse(text).name };
  orders.push(body);
  answers.set(key, { text, body });
  say(FAULT === 'full' ? 507 : 201, body);
}).listen(Number(PORT), '127.0.0.1');
