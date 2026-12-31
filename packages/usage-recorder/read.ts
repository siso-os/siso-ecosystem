#!/usr/bin/env node
// Reads a product's usage: node packages/usage-recorder/read.ts --url https://app.example.com/api/usage --days 30
//   --who <name or id>  --role <role>  --app <app>  --json
// Signs in as you do: USAGE_TOKEN (sent as a Bearer token) or USAGE_COOKIE, from the environment and never as an argument.
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  url: { type: 'string' }, days: { type: 'string' }, who: { type: 'string' }, role: { type: 'string' }, app: { type: 'string' }, json: { type: 'boolean' },
} });
const stop = (why: string, code: number): never => { process.stderr.write(`usage: ${why}\n`); process.exit(code); };
const url = values.url !== undefined && URL.canParse(values.url) ? new URL(values.url) : stop('give --url https://<product>/api/usage', 2);
const here = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
if (url.protocol !== 'https:' && !(here && url.protocol === 'http:')) stop('a sign-in is only sent over https, or to this machine', 2);
for (const name of ['days', 'who', 'role', 'app'] as const) if (values[name] !== undefined) url.searchParams.set(name, values[name]);
const { USAGE_TOKEN: token, USAGE_COOKIE: cookie } = process.env;
if (!token && !cookie) stop('set USAGE_TOKEN or USAGE_COOKIE', 2);
const headers: Record<string, string> = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookie ? { cookie } : {}) };
const answer = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) }).catch((e: unknown) => stop(`no answer: ${String(e)}`, 1));
const text = await answer.text();
if (answer.status !== 200) stop(`${answer.status} ${text.slice(0, 200)}`, 1);
type Row = Readonly<Record<string, unknown>>;
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
if (values.json === true) process.stdout.write(`${text}\n`);
else {
  const said: unknown = JSON.parse(text), s: Row = isRow(said) ? said : stop('the answer is not a usage summary', 1);
  const list = (title: string, name: string, line: (row: Row) => string): string => {
    const all: unknown = s[name], rows = Array.isArray(all) ? all.filter(isRow) : [];
    return rows.length === 0 ? '' : `\n${title}\n${rows.slice(0, 20).map((r) => `  ${line(r)}\n`).join('')}`;
  };
  process.stdout.write(`${String(s['days'])} days: ${String(s['views'])} pages opened, ${String(s['presses'])} presses, ${String(s['people'])} people\n`
    + list('Pages', 'pages', (p) => `${String(p['views'])}  ${String(p['app'])} ${String(p['page'])} (${String(p['people'])} people)`)
    + list('Presses', 'controls', (c) => `${String(c['presses'])}  ${String(c['app'])} ${String(c['page'])}  ${String(c['control'])}`)
    + list('From page to page', 'steps', (t) => `${String(t['times'])}  ${String(t['app'])} ${String(t['from'])} -> ${String(t['to'])}`)
    + list('People', 'byPerson', (p) => `${[p['name'], p['id'], 'signed out'].find((v) => typeof v === 'string') ?? ''} (${String(p['role'])}): ${
      String(p['views'])} pages, ${String(p['presses'])} presses`)
    + list('Opened by nobody', 'unused', (u) => `${String(u['app'])} ${String(u['page'])}`));
}
