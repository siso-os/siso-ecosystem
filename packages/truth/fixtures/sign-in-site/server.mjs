// The site as a program: its settings come from the environment.
import { writeFileSync } from 'node:fs';
import { site } from './site.ts';

const { PORT, SITE_URL, MAIL_URL, FILE, FAULT } = process.env;
const mail = (to, text) => { fetch(MAIL_URL, { method: 'POST', body: `To: ${to}\n${text}`, signal: AbortSignal.timeout(5000) }).catch(console.error); };
const { server, written } = site({ home: SITE_URL, now: () => Date.now(), mail }, FAULT);
server.on('request', () => { writeFileSync(FILE, written()); });
server.listen(Number(PORT), '127.0.0.1');
