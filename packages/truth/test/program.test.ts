import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { makeTmp } from '../../../test-support/support.ts';
import { program } from '../lib/program.ts';
import type { Here, Started } from '../lib/program.ts';

const HOME = 'https://site.example';
/** A program with this text, told nothing but its port and what the test gives it. */
type Settings = (here: Here) => Record<string, string>;
const PORT_ONLY: Settings = ({ port }) => ({ PORT: port });
function made(t: TestContext, text: string, start = 'node server.mjs', settings = PORT_ONLY, waitMs = 20_000, unsaidMs?: number): Started {
  const root = makeTmp(t, 'program');
  writeFileSync(join(root, 'server.mjs'), text);
  writeFileSync(join(root, 'package.json'), '{"scripts":{"start":"node server.mjs"}}');
  const p = program({ start, settings }, root, HOME, waitMs, unsaidMs);
  t.after(() => { p.close(); });
  return p;
}
const TELLS = `import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const { PORT, FOLDER, SITE, MAIL, TOLD_OUTSIDE } = process.env;
createServer(async (q, r) => {
  if (q.url === '/mail') await fetch(MAIL, { method: 'POST', body: 'To: ann' });
  if (q.url === '/write') writeFileSync(FOLDER + '/a.txt', 'written down');
  r.end(JSON.stringify({ SITE, TOLD_OUTSIDE, now: Date.now(), made: +new Date(0) }));
}).listen(PORT, '127.0.0.1');`;

describe('a program', { concurrency: true }, () => {
  test('is started the way its owner does, and everything it started is gone afterwards', async (t) => {
    process.env['TOLD_OUTSIDE'] = 'something real';
    const p = made(t, TELLS, 'npm start', ({ port, home, mail, folder }) => ({ PORT: port, SITE: home, MAIL: mail, FOLDER: folder }));
    const running = await p.start(), { url } = running, ask = async (path: string): Promise<unknown> => (await fetch(url + path)).json();
    const before = await ask('/');
    assert.ok(typeof before === 'object' && before !== null && 'now' in before && typeof before.now === 'number');
    assert.deepEqual({ ...before, now: 0 }, { SITE: HOME, now: 0, made: 0 }, 'a setting of ours that nobody gave it does not reach it');
    assert.ok(Number(new URL(url).port) >= 20_000 && Number(new URL(url).port) < 32_000, 'no computer hands that port to another program');
    p.ahead(2);
    const later = await ask('/');
    assert.ok(typeof later === 'object' && later !== null && 'now' in later && typeof later.now === 'number');
    assert.equal(Math.round((later.now - before.now) / 86_400_000), 2, 'its clock runs ahead');
    await ask('/mail');
    await ask('/write');
    assert.deepEqual([p.mails(), Buffer.from(p.written()).toString()], [['To: ann'], 'written down']);
    running.stop();
    await assert.rejects(async () => { for (let i = 0; i < 100; i++) await ask('/'); });
  });
  test('that asks SQLite what time it is gets the same answer, and a word that only looks like it stays as it is', async (t) => {
    const p = made(t, `import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(':memory:');
db.exec("pragma foreign_keys = on; create table seats (ends text, state text, made text default (datetime('now'))); create table last (at text)");
db.prepare("insert into seats (ends, state) values (datetime('now', ?), 'now')").run('+28 days');
const seats = db.prepare("select state from seats where ends > datetime('now') and state = 'now'");
const times = db.prepare("select unixepoch() a, unixepoch(CURRENT_TIMESTAMP) b, cast(strftime('%s', 'now') as integer) c, "
  + "unixepoch('now', '-1 day') d,"
  + "(select unixepoch(at) from last) e");
createServer((q, r) => {
  db.exec("delete from last; insert into last values (datetime('now'))");
  r.end(JSON.stringify([seats.all().map((s) => s.state), Object.values(times.get()).map((s) => s - Date.now() / 1000)]));
}).listen(process.env.PORT, '127.0.0.1');`);
    const { url } = await p.start(), ask = async (): Promise<unknown> => {
      const got: unknown = await (await fetch(url)).json();
      assert.ok(Array.isArray(got) && Array.isArray(got[1]));
      return [got[0], got[1].map((n) => Math.round(Number(n) / 3600) + 0)]; // + 0: Math.round gives -0 too
    };
    assert.deepEqual(await ask(), [['now'], [0, 0, 0, -24, 0]]);
    p.ahead(27);
    assert.deepEqual(await ask(), [['now'], [0, 0, 0, -24, 0]]);
    p.ahead(30.8);
    assert.deepEqual(await ask(), [[], [0, 0, 0, -24, 0]]);
  });
  test('whose port another program took is started again on another, and the other program’s answer is never taken for its own', async (t) => {
    const ports: string[] = [];
    const squat: Settings = ({ port }) => {
      ports.push(port);
      if (ports.length === 1) {
        const other = createServer((_, r) => { r.end('somebody else'); }).listen(Number(port), '127.0.0.1');
        t.after(() => { other.closeAllConnections(); other.close(); });
      }
      return { PORT: port };
    };
    // It is slow to open its port, so the other one answers first.
    const own = "import { createServer } from 'node:http'; setTimeout(() => createServer((q, r) => r.end('mine')).listen(process.env.PORT, '127.0.0.1'), 600);";
    const running = await made(t, own, 'node server.mjs', squat).start();
    assert.equal(ports.length, 2);
    assert.equal(await (await fetch(running.url)).text(), 'mine');
  });
  test('that stops for another reason than a taken port is started once', async (t) => {
    let starts = 0;
    const p = made(t, 'process.exit(3);', 'node server.mjs', ({ port }) => { starts++; return { PORT: port }; });
    await assert.rejects(p.start(), /stopped by itself/);
    assert.equal(starts, 1);
  });
  test('that never says it listens, as one that is not Node, is taken only after its port has answered for a while', async (t) => {
    const own = "import { createServer } from 'node:http'; createServer((q, r) => r.end('mine')).listen(process.env.PORT, '127.0.0.1');";
    const silent: Settings = ({ port }) => ({ PORT: port, NODE_OPTIONS: '' }), from = performance.now();
    await made(t, own, 'node server.mjs', silent, 20_000, 3_000).start();
    assert.ok(performance.now() - from >= 3_000);
  });
  test('that never opens its port is not taken after that while', async (t) => {
    const p = made(t, 'setInterval(() => {}, 1000);', 'node server.mjs', PORT_ONLY, 1_500, 100);
    await assert.rejects(p.start(), /does not answer on port/);
  });
  test('that stops by itself says what it said', async (t) => {
    const p = made(t, "console.error('We need PORT and DB_FILE.'); process.exit(3);");
    await assert.rejects(p.start(), /^Error: `node server\.mjs` stopped by itself\nWe need PORT and DB_FILE\.$/);
  });
  test('that answers somewhere else is waited for only so long', async (t) => {
    const p = made(t, "console.log('listening on 3000'); setInterval(() => {}, 1000);", 'node server.mjs', () => ({}), 1500);
    await assert.rejects(p.start(), /does not answer on port \d+ after 1\.5 s\. Does it get its port from `settings`\?/);
  });
  test('leaves no folder behind', async (t) => {
    let folder = '';
    const p = made(t, TELLS, 'node server.mjs', (here) => { ({ folder } = here); return { PORT: here.port }; });
    (await p.start()).stop();
    assert.ok(existsSync(folder));
    p.close();
    assert.ok(!existsSync(folder));
  });
});
