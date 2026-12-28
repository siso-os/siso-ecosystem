// Starts somebody's program for a drill the way its owner does, with settings of its own and a folder that goes away afterwards.
// The program gets nothing else from outside: a key or a database that is really in use must never reach a drill.
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Running } from './drill-cli.ts';

/** What a program can be told: a port that is free, the address people type, a mail service that keeps what it gets, an empty folder. */
export interface Here { readonly port: string; readonly home: string; readonly mail: string; readonly folder: string }
export interface Program {
  /** What you type to start it, such as `node src/server.js`. */
  readonly start: string;
  /** The settings it reads, by the names they have there. */
  readonly settings?: (here: Here) => Readonly<Record<string, string>>;
}
export interface Started {
  readonly start: () => Promise<Running>;
  readonly mails: () => readonly string[];
  /** Whether the mail service takes what it gets, or answers 503. */
  readonly service: (up: boolean) => void;
  /** Everything the program has written in its folder. */
  readonly written: () => Uint8Array;
  readonly ahead: (days: number) => void;
  readonly close: () => void;
}
const EVERY = 100, LINES = 12, PORTS = 50, TRIES = 3;
/** How long somebody else's answer on the port must go on, when the program never says it listens (it is not Node): a taken port ends it sooner. */
const UNSAID_MS = 10_000;
/** Loaded before the program (node --import): its clock runs ahead by the number of days in the file CLOCK_FILE, and so does the one it asks SQLite
 * for. SQLite looks at the clock of the computer, and two agents of five let it decide what is too old: the drill called them wrong, and they were right.
 * It is written out as JavaScript, because the program may run on a Node that cannot read TypeScript. */
const CLOCK = String.raw`import { appendFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Server } from 'node:net';
// It says which port it listens on itself: an answer on that port alone may come from another program that took it first.
const open = Server.prototype.listen;
Server.prototype.listen = function (...given) {
  this.once('listening', () => { const at = this.address(); if (at && typeof at === 'object') appendFileSync(process.env.LISTEN_FILE, at.port + '\n'); });
  return open.apply(this, given);
};
const Real = Date;
const days = () => { try { return Number(readFileSync(process.env.CLOCK_FILE, 'utf8')); } catch { return 0; } };
const ahead = () => days() * 86_400_000;
globalThis.Date = class Date extends Real {
  constructor(...given) { if (given.length === 0) super(Real.now() + ahead()); else super(...given); }
  static now() { return Real.now() + ahead(); }
};
const later = (sql) => (/\b(?:create|alter)\b/i.test(sql) ? sql : sql
  .replace(/\b(unixepoch|julianday|datetime|date|time)\(\s*\)/gi, "$1('now')").replace(/\bcurrent_timestamp\b/gi, "datetime('now')")
  .replace(/\b((?:datetime|date|time|unixepoch|julianday|strftime)\([^()]*?'now')/gi, '$1, days_ahead()'));
const load = createRequire(process.cwd() + '/'), warn = process.emitWarning;
process.emitWarning = () => undefined;
for (const name of ['node:sqlite', 'better-sqlite3']) {
  let db;
  try { const found = load(name); db = (found.DatabaseSync ?? found).prototype; } catch { continue; }
  const told = new WeakSet();
  for (const how of ['prepare', 'exec']) {
    const real = db[how];
    db[how] = function (sql, ...more) {
      const asked = typeof sql === 'string' ? later(sql) : sql;
      if (asked !== sql && !told.has(this)) { told.add(this); this.function('days_ahead', () => '+' + days() + ' days'); }
      return real.call(this, asked, ...more);
    };
  }
}
process.emitWarning = warn;
`;
/** The port it got, or 0 when somebody else has that one. */
const listen = (server: Server, port = 0): Promise<number> => new Promise((ok) => {
  server.once('error', () => { ok(0); });
  server.listen(port, '127.0.0.1', () => { const at = server.address(); ok(at !== null && typeof at === 'object' ? at.port : 0); });
});
/** A free port that no computer hands out by itself. One that it does can go to another program before ours takes it: seen with three drills at once. */
async function freePort(): Promise<number> {
  for (let i = 0; i < PORTS; i++) {
    const probe = createServer(), port = await listen(probe, randomInt(20_000, 32_000));
    await new Promise((ok) => { probe.close(ok); });
    if (port !== 0) return port;
  }
  throw new Error(`none of ${PORTS} ports is free`);
}
/** It has just stopped by itself. A Mac says EPERM for that, and others ESRCH. */
const over = (e: unknown): boolean => e instanceof Error && 'code' in e && (e.code === 'ESRCH' || e.code === 'EPERM');
const answers = (url: string): Promise<boolean> => fetch(url, { signal: AbortSignal.timeout(EVERY * 10) }).then(() => true, () => false);

export function program({ start, settings }: Program, root: string, home: string, waitMs = 20_000, unsaidMs = UNSAID_MS): Started {
  // `folder` is for the program alone: npm writes logs in the home folder, and nobody's password is in there.
  const all = mkdtempSync(join(tmpdir(), 'drill-')), folder = join(all, 'folder'), own = join(all, 'home');
  const clock = join(all, 'clock'), loader = `${clock}.mjs`, heard = `${clock}.heard`, mails: string[] = [];
  let stop = (): void => undefined, up = true;
  for (const d of [folder, own]) mkdirSync(d);
  writeFileSync(loader, CLOCK);
  const post = createServer((q, r) => {
    let text = '';
    q.setEncoding('utf8').on('data', (d) => { text += String(d); }).on('end', () => { if (up) mails.push(text); r.writeHead(up ? 200 : 503).end('{}'); });
  });
  /** One go on one port. Nothing back when another program had the port. */
  const attempt = async (mail: string, again: boolean): Promise<Running | undefined> => {
    const port = String(await freePort()), url = `http://127.0.0.1:${port}`;
    const ours = { PATH: process.env['PATH'], HOME: own, NODE_OPTIONS: `--import ${pathToFileURL(loader).href}`, CLOCK_FILE: clock, LISTEN_FILE: heard };
    writeFileSync(heard, '');
    const env = { ...ours, ...settings?.({ port, home, mail, folder }) };
    const now = { said: '', gone: false };
    // A group of its own, so that what `npm start` starts goes away with it.
    const child = spawn(start, { cwd: root, env, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const out of [child.stdout, child.stderr]) out.setEncoding('utf8').on('data', (d) => { now.said += String(d); });
    child.on('exit', () => { now.gone = true; });
    stop = () => {
      if (child.pid === undefined || now.gone) return;
      now.gone = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (!over(e)) throw e; }
    };
    let answered = 0;
    for (let i = 0; i < waitMs / EVERY && !now.gone; i++) {
      if (await answers(url)) {
        answered ||= performance.now();
        const said = readFileSync(heard, 'utf8').split('\n').includes(port);
        if (said || performance.now() - answered >= unsaidMs) return { url, stop: () => { stop(); }, log: () => now.said };
      }
      await new Promise((ok) => { setTimeout(ok, EVERY); });
    }
    const why = now.gone ? 'stopped by itself' : `does not answer on port ${port} after ${waitMs / 1000} s. Does it get its port from \`settings\`?`;
    stop();
    if (again && now.said.includes('EADDRINUSE')) return undefined;
    throw new Error(`\`${start}\` ${why}\n${now.said.trim().split('\n').slice(-LINES).join('\n')}`);
  };
  const run = async (): Promise<Running> => {
    const mail = `http://127.0.0.1:${await listen(post)}`;
    let running: Running | undefined;
    for (let go = 1; go <= TRIES && running === undefined; go++) running = await attempt(mail, go < TRIES);
    if (running === undefined) throw new Error(`\`${start}\`: the port was taken ${String(TRIES)} times`);
    return running;
  };
  return {
    start: run, mails: () => mails, service: (is) => { up = is; }, ahead: (days) => { writeFileSync(clock, String(days)); },
    written: () => {
      const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
      return Buffer.concat(files.map((f) => readFileSync(join(f.parentPath, f.name))));
    },
    close: () => { stop(); post.closeAllConnections(); post.close(); rmSync(all, { recursive: true, force: true }); },
  };
}
