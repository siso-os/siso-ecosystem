// What the drill needs to know about one shop. Copy this into your own repo, then in Bedrock: node bin/siso.ts pay-drill <that file>
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';

// The shop mails its kitchen, so this file stands in for the mail service and counts what it gets.
const mails = [];
let failNext = false;
const post = createServer((q, r) => {
  if (failNext) { failNext = false; r.writeHead(503); r.end(); return; }
  mails.push(q.url); setTimeout(() => { r.end(); }, 20); // a real one takes a while, and that is when two messages cross
});
await new Promise((ok) => { post.listen(0, '127.0.0.1', ok); });

export default {
  webhook: '/hooks/stripe',
  states: { waiting: { status: 'waiting', mails: 0 }, paid: { status: 'paid', mails: 1 }, cancelled: { status: 'cancelled', mails: 1 } },

  // The real program, in a process of its own, with the names its settings have there.
  start: (stripe) => new Promise((ok) => {
    const env = { PATH: process.env.PATH, FAULT: process.env.FAULT ?? '', MAIL_URL: `http://127.0.0.1:${post.address().port}` };
    if (stripe) env.STRIPE_API = stripe.api;
    if (stripe?.key) env.STRIPE_KEY = stripe.key;
    if (stripe?.secret) env.STRIPE_WEBHOOK_SECRET = stripe.secret;
    const child = spawn(process.execPath, [join(import.meta.dirname, 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.once('data', (line) => { ok({ url: String(line).trim(), stop: () => { child.kill(); } }); });
    child.once('exit', () => { ok(null); });
  }),

  order: async (url) => (await fetch(`${url}/orders`, { method: 'POST', signal: AbortSignal.timeout(8000) })).json(),

  async look(url, id) {
    const { status } = await (await fetch(`${url}/orders/${id}`, { signal: AbortSignal.timeout(8000) })).json();
    return { status, mails: mails.filter((m) => m === `/${id}`).length };
  },

  breaks: { about: 'the mail service answers 503 once, just when the order is paid. The kitchen must still get its mail', once() { failNext = true; } },
  close() { post.closeAllConnections(); post.close(); },
};
