// Somebody who visits a program as people do: with an address of their own, a browser that keeps cookies, and mails they get.
import { randomInt } from 'node:crypto';
import { request } from 'node:http';
import { isRecord, parseJson } from '../../contract/contract.api.ts';

export interface Answer { readonly status: number; readonly ok: boolean; readonly body: unknown }
/** One visitor asks the site something, with headers of their own if they like. The drill keeps their cookies. */
export type Ask = (method: string, path: string, body?: unknown, more?: Readonly<Record<string, string>>) => Promise<Answer>;
export interface Person { readonly email: string; readonly password: string }
const SHOWN = 200, DAY = 86_400_000;

/** What an answer says: its JSON, or the text of a page. */
const read = (text: string): unknown => (/^\s*[[{]/.test(text) ? parseJson(text) : text);

/** The part of a link that nobody can guess: what is called a token, or else its longest part. */
export function tokenIn(link: string): string {
  const url = new URL(link), after = url.hash.slice(1), named = [...url.searchParams, ...new URLSearchParams(after.includes('=') ? after : '')];
  const parts = [...url.pathname.split('/').map((p) => decodeURIComponent(p)), after, ...named.map(([, v]) => v)];
  return named.find(([k]) => /token|code|key/i.test(k))?.[1] ?? parts.reduce((a, b) => (b.length > a.length ? b : a), '');
}

/** For how many days these cookies are good, or null when none says. Where there are several, the ones that scripts cannot read count. */
export function daysOf(cookies: readonly string[], now: number): number | null {
  const own = cookies.filter((c) => /;\s*httponly/i.test(c)), days = (own.length > 0 ? own : cookies).flatMap((c) => {
    const age = /;\s*max-age=(\d+)/i.exec(c)?.[1], until = Date.parse(/;\s*expires=([^;]+)/i.exec(c)?.[1] ?? '');
    return age !== undefined ? [Number(age) * 1000 / DAY] : Number.isNaN(until) ? [] : [(until - now) / DAY];
  });
  return days.length === 0 ? null : Math.max(...days);
}

/** The list in an answer: the answer itself, or the first list in it. */
export function listIn(body: unknown): readonly unknown[] | undefined {
  if (Array.isArray(body)) return body;
  return isRecord(body) ? Object.values(body).map((v) => listIn(v)).find((l) => l !== undefined) : undefined;
}

/** One running site: where it answers, where its visitors think it lives, and how long somebody waits for an answer. */
export interface Place { readonly url: string; readonly home: string; readonly waitMs: number }

/** Somebody with an address of their own and a browser that keeps cookies. */
export class Visitor {
  readonly cookies = new Map<string, string>(); readonly lines: string[] = [];
  /** Writes another address in front of their own every time, as anybody can where the server in front adds to that header. */
  lies = false;
  private readonly at: Place; private readonly address: string; private readonly log: string[]; private readonly host: string | undefined;
  /** `log` gets everything they ask and are answered, for whoever has to find out why it did not work. */
  constructor(at: Place, address: string, log: string[] = [], host?: string) { this.at = at; this.address = address; this.log = log; this.host = host; }

  private keep(line: string): void {
    const [, name = '', value = ''] = /^\s*([^=;]+)=([^;]*)/.exec(line) ?? [];
    const until = Date.parse(/;\s*expires=([^;]+)/i.exec(line)?.[1] ?? '');
    this.lines.push(line);
    if (value === '' || /;\s*max-age=-?0*(?:;|$)/i.test(line) || until < Date.now()) this.cookies.delete(name); else this.cookies.set(name, value);
  }

  readonly ask: Ask = (method, path, body, more) => new Promise((ok, no) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const { address } = this, claimed = this.lies ? `10.9.${randomInt(256)}.${randomInt(256)}, ` : '';
    const headers: Record<string, string | number> = {
      'x-forwarded-for': claimed + address, 'x-real-ip': address, 'cf-connecting-ip': address, 'x-forwarded-proto': 'https', ...more,
    };
    if (method !== 'GET') headers['origin'] = this.at.home; // as every browser does; a careful site refuses whoever comes from elsewhere
    if (this.host !== undefined) { headers['host'] = this.host; headers['x-forwarded-host'] = this.host; }
    if (bytes) { headers['content-type'] = 'application/json'; headers['content-length'] = bytes.length; }
    if (this.cookies.size > 0) headers['cookie'] = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const q = request(this.at.url + path, { method, headers, timeout: this.at.waitMs }, (r) => {
      let text = '';
      r.setEncoding('utf8').on('data', (d) => { text += String(d); }).on('end', () => {
        for (const line of r.headers['set-cookie'] ?? []) this.keep(line);
        const status = r.statusCode ?? 0;
        this.log.push(`${method} ${path} ${bytes === undefined ? '' : `${String(bytes).slice(0, SHOWN)} `}answers ${status} ${text.slice(0, SHOWN)}`.trim());
        ok({ status, ok: status >= 200 && status < 300, body: read(text) });
      });
    });
    q.on('timeout', () => { q.destroy(new Error(`${method} ${path}: no answer in ${this.at.waitMs / 1000} s`)); });
    q.on('error', no);
    q.end(bytes);
  });
}

/** The link in the mails that came to this address: the one with the token, where a mail also has a link to the home page. */
export function linkFor(mails: readonly string[], email: string): string | undefined {
  const theirs = mails.filter((m) => m.toLowerCase().includes(email.toLowerCase()));
  const found = theirs.flatMap((m) => m.match(/https?:\/\/[^\s"'<>\\]*[^\s"'<>\\.,;:!?)]/g) ?? []).map((l) => l.replaceAll('&amp;', '&'));
  return found.length === 0 ? undefined : found.reduce((a, b) => (tokenIn(b).length >= tokenIn(a).length ? b : a));
}
