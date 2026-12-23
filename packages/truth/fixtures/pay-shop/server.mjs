// The shop as a program: its settings come from the environment, and it prints the address it listens on.
import { shop } from './shop.ts';

const { STRIPE_API, STRIPE_KEY, STRIPE_WEBHOOK_SECRET, MAIL_URL, FAULT } = process.env;
const mail = async (id) => { const r = await fetch(`${MAIL_URL}/${id}`, { method: 'POST', signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(`mail: ${r.status}`); };
const server = shop({ api: STRIPE_API, key: STRIPE_KEY, secret: STRIPE_WEBHOOK_SECRET }, mail, FAULT);
server.listen(0, '127.0.0.1', () => { console.log(`http://127.0.0.1:${server.address().port}`); });
