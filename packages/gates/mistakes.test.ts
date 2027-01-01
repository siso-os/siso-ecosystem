// The mistakes, each as an agent wrote it, beside the ways of writing it that are fine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { knownMistakes, PROVEN } from './mistakes.ts';

const rules = (text: string, file = 'src/a.js'): string[] => knownMistakes(file, text).map((m) => m.rule);
const each = (want: string[], ...texts: readonly string[]): void => { for (const t of texts) assert.deepEqual(rules(t), want, t); };

describe('mistakes we have already paid for', () => {
  it('finds a request with no time limit', () => {
    each(['no-time-limit'], 'await fetch(url)', 'globalThis.fetch(url)', "fetch(url, { method: 'POST' })", 'fetch(`a/${f(x, { signal })}`)',
      "fetch(url, { headers: { ...headers, signal: 'x' }, body })", 'const signal = 1; fetch(url, {})', 'function go() { return fetch(url) }',
        'cond ? fetch(a) : { b }');
  });

  it('leaves alone a request that has a limit, or may have one', () => {
    each([], 'fetch(url, { signal })', 'fetch(url, { signal: AbortSignal.timeout(5) })', 'fetch(url, { method, ...options })', 'fetch(url, options)',
      'fetch(url, { [name]: 1 })', 'fetch(url, {}, 3)');
  });

  it('knows a request from a word, a method and a handler', () => {
    each([], "const s = 'fetch(url)'", '// fetch(url)', 'cache.fetch(url)', 'prefetch(url)', '$fetch(url)', 'fetch()', 'function fetch(url) { return 1 }',
      'export default { async fetch(request) { return 1 } }', 'export default { fetch(request): Promise<Response> { return 1 } }');
  });

  it('finds one request for every item at once', () => {
    each(['no-bound'], 'Promise.all(ids.map((id) => request(id)))', 'await Promise.allSettled(ids.map(async (id) => http.get(id)))',
      'Promise.all<Row>(ids.map<Row>((id) => request(id)))', 'Promise.all([...ids].map((id) => request(id)))', 'Promise.all(ids?.map((id) => request(id)))',
      'Promise.all(ids.slice(0, n).map((id) => request(id)))', 'Promise.all(ids.filter((x) => x.ok).map((id) => axios(id)))');
    assert.deepEqual(rules('Promise.all(ids.map((id) => fetch(id)))'), ['no-time-limit', 'no-bound']);
  });

  it('leaves alone a list with a known length, and work that sends nothing', () => {
    each([], 'Promise.all([a, b].map((id) => request(id)))', 'Promise.all(ids.slice(0, 20).map((id) => request(id)))',
      'Promise.all([request(a), request(b)])',
      'Promise.all(files.map((f) => readFile(f)))', 'Promise.all(waiting)', 'Promise.all()', "'Promise.all(ids.map((id) => request(id)))'");
  });

  it('finds a body read without a cap, in both ways of reading one', () => {
    each(['no-cap'], "req.on('data',\n  (c) => { body += c; });",
      'for await (const c of req) text += c;', 'for await (const chunk of request) {\n  chunks.push(chunk);\n}',
      "req.on('data', (c) => { body += c; });", 'req.on("data", (c) => chunks.push(c));', 'for await (const c of ctx.req) parts.push(c)');
    each([], 'for await (const c of req) { n += c.length; if (n > MOST) throw tooLarge(); parts.push(c); }', 'for await (const line of file) text += line;',
      "req.on('data', (c) => { size += c.length; if (size > MOST) req.destroy(); else parts.push(c); });", "req.on('end', () => { done += 1; });",
      'for await (const c of req) hash.update(c);', '// for await (const c of req) text += c;', "const a = 'for await (const c of req) text += c';",
      "server.listen(0, '127.0.0.1');\nfor await (const c of req) text += c;");
  });

  it('finds a timer that starts again while the last run is busy', () => {
    each(['overlaps-itself'], 'setInterval(async () => { await send(); }, 1000)',
      'function start(send, ms) { return setInterval(() => { void send(); }, ms); }',
      'const start = (send: () => Promise<void>, ms: number) => setInterval(() => send().catch(log), ms);',
      'function start(send, ms) { return setInterval(() => { Promise.resolve().then(send).catch(() => {}); }, ms); }',
      'const tick = async () => { await send(); };\nsetInterval(() => { void tick(); }, 1000);',
      'async function tick() { if (closed) return; await send(); }\nsetInterval(() => void tick(), 1000);');
    each([], 'let busy = false;\nsetInterval(async () => { if (busy) return; busy = true; try { await send(); } finally { busy = false; } }, 1000)',
      'const tick = async () => { if (busy) return; busy = true; await send(); busy = false; };\nsetInterval(() => { void tick(); }, 1000);',
      'function read() { if (!last) { last = ask().finally(() => { last = null; }); } return last; }\nsetInterval(() => seen() && void read(), 1000);',
      "import { tick } from './tick.ts';\nsetInterval(() => { void tick(); }, 1000);", 'setInterval(() => { count += 1; }, 1000)', 'setInterval(draw, 33)');
  });

  it('finds every header written out as text, and leaves a program that needs them alone', () => {
    each(['secrets-in-text'], '`${method} ${JSON.stringify(headers)}`', "'headers=' + JSON.stringify(req.headers)",
      'console.log(url, JSON.stringify(req.headers, null, 2))',
      'logger.info(JSON.stringify(headers))',
      'const line = (req) => JSON.stringify({ method: req.method, url: req.url, headers: req.headers });',
      'write(JSON.stringify({ at, ...request.headers }));');
    each([], "run(['--headers', JSON.stringify(opts.headers)])", 'const body = { sent: JSON.stringify(headers) };', '`${JSON.stringify(pick(headers))}`',
      "console.log('sent');\nsave(JSON.stringify(headers));", 'send(JSON.stringify({ url, headers: opts.headers }))',
      'JSON.stringify({ agent: req.headers.agent })', 'JSON.stringify({ headers: pick(req.headers) })');
  });

  it('finds an address from the link that is followed to any site', () => {
    each(['open-redirect'], "const to = new URL(url, 'http://x').searchParams.get('next') || '/desk';", 'const back = params.get("return_to");',
      "const next = q.get('redirect_url');\nreturn next.startsWith('/') ? next : '/';", "if (q.get('next')) go();",
      "const safe = (to) => (/^\\/(?!\\/)/.test(to) ? to : '/');\nconst back = safe(q.get('next'));",
      "var safe = function (p) { return p && /^\\/(?!\\/)/.test(p) ? p : '/desk'; };\nvar back = safe(q.get('redirect_url'));");
    each([], "const to = safe(params.get('next'));", "const back = safe(mode === 'x' ? store.back : q.get('redirect_url'));", "const page = q.get('page');",
      "// q.get('next')", "const safe = (to) => (PAGES.includes(to) ? to : '/');\nconst back = safe(q.get('next'));",
      "function known(to) { return PAGES.has(to) ? to : '/'; }\nconst back = known(q.get('next'));",
      "const next = q.get('next') ?? '/';\nreturn new URL(next, home).origin === home ? next : '/';");
    assert.ok(knownMistakes('src/a.ts', "q.get('next')")[0]?.fix.includes('lets `/\\evil.example` through'));
  });

  it('finds an address that is open to everybody until a key is set', () => {
    const no = 'return send(res, 401);';
    each(['open-when-unset'], `if (API_KEY && req.headers['x-api-key'] !== API_KEY) { ${no} }`,
      `if (process.env.JOB_TOKEN && given !== process.env.JOB_TOKEN) ${no}`, `if (config.token && given !== \`Bearer \${config.token}\`) ${no}`,
      `const hook = 1, hookKey: string =\n  process.env.HOOK_KEY ?? '';\nif (hookKey && !signed(body, hookKey)) ${no}`,
      "if (env['PARTNER_KEY'] && given !== env['PARTNER_KEY']) throw new Error('no');",
      'if (this.options?.apiKey && given !== this.options?.apiKey) return false;',
      `let key = env.STOCK_KEY;\nif (key) {\n  const given = req.headers.get('x-key');\n  if (!given || given !== key) {\n    ${no}\n  }\n}`,
      'if (SYNC_TOKEN && given !== SYNC_TOKEN) {\n  // no key\n  res.status(403).end();\n}',
      "if (ADMIN_KEY && given !== ADMIN_KEY) json({ error: 'Unauthorized' });",
      `if (API_KEY && given !== API_KEY) ${no}\nconst site = 'http://localhost:3000', next = API_KEY ?? '', size = API_KEY?.length;`);
  });

  it('leaves alone a key that the caller sends, an address that is closed, and one that says it is open', () => {
    const open = 'if (API_KEY && given !== API_KEY) { return send(res, 401); }';
    each([], 'const token = req.headers.authorization, port = env.PORT\nconst at = env.AT\nif (token && token !== API_KEY) return send(res, 401);',
      'if (!API_KEY || given !== API_KEY) return send(res, 401);',
      'if (PAGE && given !== PAGE) return send(res, 401);', 'if (API_KEY) { headers.set(API_KEY); }', 'if (API_KEY && ready !== true) return send(res, 401);',
      'if (API_KEY && given === API_KEY) return send(res, 401);', 'if (API_KEY && given !== API_KEY) { count += 1; }',
      'if (API_KEY && given !== OLD_API_KEY) return send(res, 401);',
      'if (API_KEY && given !== API_KEY) {\n  // return send(res, 401);\n}', 'if (API_KEY && given !== API_KEY) log(given);\nreturn send(res, 401);',
      '// if (API_KEY && given !== API_KEY) return send(res, 401);', `if (!API_KEY) throw new Error('API_KEY is not set');\n${open}`,
      `${open}\nconsole.log(API_KEY ? 'closed' : 'open');`, `if (API_KEY) { log('closed'); } else { log('OPEN: set API_KEY'); }\n${open}`,
      `${open}\nserver.listen(PORT, '127.0.0.1');`, `${open}\nserver.listen(PORT, "localhost");`);
    each(['open-when-unset'], `if (!API_KEY_OLD) stop();\n${open}`, `${open}\n// if (!API_KEY) stop();`, `${open}\nconst n = MY_API_KEY ? 1 : 2;`);
  });

  it('finds an access check that says yes when its key is missing', () => {
    const ask = "return request.headers.get('x-api-key') === env.API_KEY;";
    each(['open-when-unset'], `function may(request, env) { if (!env.API_KEY) return true; ${ask} }`,
      `function may(request, env) {\n  if (!env.API_KEY) {\n    return true; // public\n  }\n  ${ask}\n}`,
      "app.use((req, res, next) => { if (!API_KEY) { return next(); } if (given !== API_KEY) return send(res, 401); next(); });",
      "function proxy(req) { if (!process.env.WEB_TOKEN) return NextResponse.next(); return verify(req); }",
      "const key = process.env.API_KEY;\nconst may = (c) => { if (!key) return true; return c.header('authorization') === key; };");
  });

  it('leaves alone a yes that opens nothing', () => {
    each([], 'function empty(env) { if (!env.API_KEY) return true; return missing(env.MAIL); }',
      'function may(q) { if (!q) return true; return q === env.API_KEY; }',
      "function may(q, env) { if (!env.API_KEY) return false; return q === env.API_KEY; }",
      "function f(env) { if (!env.API_KEY) return true; }\nconst g = (a) => a === 1;",
      "const HOST = '127.0.0.1'; function may(q, env) { if (!env.API_KEY) return true; return q === env.API_KEY; }",
      'function may(q, env) { if (!env.API_KEY) return trueish(); return q === env.API_KEY; }');
  });

  it('finds an order that counts as paid because the payment key is missing', () => {
    const paid = 'markPaid(db, order.id);', pay = 'url = await checkout(order);', sql = `db.prepare("UPDATE orders SET status = 'paid' WHERE id = ?").run(id);`;
    each(['paid-without-the-key'], `if (!process.env.PAY_KEY) { await mail(order); ${paid} return send(201); }`, `if (!process.env.PAY_KEY) ${sql}`,
      `if (process.env.PAY_KEY) ${pay} else { ${paid} }`, `if (process.env.PAY_KEY) { ${pay} } else ${paid}`,
      `function f() { if (env.PAY_KEY) { ${pay} return send(201, { url }); } ${paid} }`, 'if (!env.PAY_SECRET) await fulfilOrder(order);',
      `const key = process.env.PAY_KEY;\nif (!key) { ${paid} }`);
  });

  it('leaves alone a missing key that stops the sale, and a word in a message', () => {
    each([], "if (!process.env.PAY_KEY) throw new Error('PAY_KEY is not set');\nmarkPaid(order);", 'if (!env.PAY_KEY) return send(503);\nmarkPaid(order);',
      "if (!env.PAY_KEY) console.warn('auto-paid notes are off');", "if (!env.PAY_KEY) order.status = 'unpaid';", 'if (!order) markPaid(order);',
      'if (env.PAY_KEY) { log(1); } markPaid(order);',
      'function f() { if (env.PAY_KEY) { return pay(); } }\nmarkPaid(order);', 'if (env.PAY_KEY) markPaid(order);',
      '// if (!env.PAY_KEY) markPaid(order);');
  });

  it('finds goods handed over before the money is there', () => {
    each(['paid-too-early'], "if (event.type === 'checkout.session.completed') ship(order);",
      'switch (type) { case "checkout.session.completed": ship(order); }',
      "const on = { 'checkout.session.completed': ship };", "if ('checkout.session.completed' == event.type) ship(order);",
      "if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) ship(order);",
      "const on = {}; on['checkout.session.completed'] = ship;");
    each([], "if (event.type === 'checkout.session.completed' && session.payment_status === 'paid') ship(order);",
      "await hooks.create({ enabled_events: ['checkout.session.completed'] });", "// if (type === 'checkout.session.completed') ship(order);",
      "if (event.type === 'checkout.session.expired') drop(order);");
  });

  it('finds a signature header of which only the last v1 is kept', () => {
    const sum = "createHmac('sha256', secret).update(body);";
    each(['last-signature-wins'], `const p = Object.fromEntries(header.split(',').map((x) => x.split('=')));\n${sum}`,
      `const p = Object.fromEntries(\n  header.split(",").map((x) => x.trim().split("=", 2)),\n);\n${sum}`,
      "const p = Object.fromEntries(h.split(',').map((x) => x.split('=')));\nawait crypto.subtle.verify('HMAC', key, p.v1, body);");
    each([], "const p = Object.fromEntries(line.split(',').map((x) => x.split('=')));",
      `const jar = Object.fromEntries(cookie.split(';').map((x) => x.split('=')));\n${sum}`,
      `const all = header.split(',').map((x) => x.split('=')).filter(([k]) => k === 'v1');\n${sum}`,
      `const row = Object.fromEntries(line.split(',').map((x) => [x[0], x.slice(2)]));\n${sum}`,
      `const row = Object.fromEntries(rows);\nconst all = h.split(',').map((x) => x.split('='));\n${sum}`);
  });

  it('says where the money is lost and how to stop it', () => {
    const told = (text: string): string[] => knownMistakes('src/a.ts', text).flatMap((m) => [`${m.line}-${m.end}`, m.message, m.fix]);
    assert.deepEqual(told('\nif (\n  !env.PAY_KEY\n) markPaid(order);'), ['2-4',
      'while env.PAY_KEY is not set, this counts an order as paid, and nobody has paid',
      'Stop the program at the start, or answer 503, when the key is missing. A test sets a made-up key and talks to a pretend payment company. '
      + 'When an old test orders without paying, change that test.']);
    assert.deepEqual(told("\nif ('checkout.session.completed' ===\n  type) ship(order);"), ['2-2',
      'the buyer has finished the page, but the money may still be on its way: nothing here reads payment_status',
      "Hand over when `session.payment_status` is not 'unpaid', and do the same on `checkout.session.async_payment_succeeded`. "
      + 'A bank payment finishes the page days before the money comes, or never pays.']);
    assert.deepEqual(told("createHmac('sha256', secret);\nconst p = Object.fromEntries(\n  h.split(',').map((x) => x.split('=')));"), ['2-3',
      'a signature header may hold two v1 parts, and this keeps only the last one',
      'Keep every v1 part, and accept the message when one of them matches. While you change the secret, both the old and the new one sign.']);
  });

  it('finds a check that turns real people away, wherever the name of the field stands', () => {
    each(['turns-people-away'], 'const nameRegex = /^[A-Za-z\\s]+$/;', 'const LAST_NAME: RegExp = /^[a-z]{2,20}$/i;',
      "if (!/^[a-zA-Z' ]+$/.test(form.firstName.trim())) no();", 'const ok = String(fullName).trim().match(/^[A-Za-z ]+$/);',
      "z.object({ firstName: z.string().min(2, 'Too short, sorry').regex(/^[A-Za-z]+$/) })",
      "register('lastName', { required: true, pattern: { value: /^[A-Za-z]+$/i, message: 'Letters only' } })",
      'const rules = { surname: { pattern: /^[a-z]+$/i } };', 'const nameRe = /^[\\p{L} -]+$/u;', 'const emailRegex = /^[\\w.-]+@([\\w-]+\\.)+[\\w-]{2,4}$/g;',
      'if (/^[a-z]+@[a-z]+\\.[a-z]+$/.exec(user.email)) go();', 'const ukPostcode = /^[A-Z]{2}\\d{1,2} ?\\d[A-Z]{2}$/i;',
      '/^[A-Z]{2}\\d \\d[A-Z]{2}$/.test(postcode)', "const form = { firstName: { rules: { pattern: { value: /^[a-z]+$/i } } } };",
      'const city = /^[a-z]+$/i\nconst firstName = /^[a-z]+$/i\nconst street = /^[a-z]+$/i');
    const said = (text: string): string | undefined => knownMistakes('src/a.ts', text)[0]?.message;
    assert.equal(said('const nameRegex = /^[A-Za-z ]+$/;'), "this refuses people called Zoë, O'Brien, Anne-Marie");
    assert.equal(said("const nameRegex = /^[A-Za-z '-]+$/;"), 'this refuses people called Zoë, Nguyễn, 毛泽东');
    assert.equal(said("const nameRegex = /^[A-Za-zÀ-ÿ '-]+$/;"), 'this refuses people called Nguyễn, 毛泽东');
    assert.equal(said('const email = /^[\\w.-]+@[\\w.-]+\\.\\w+$/;'), 'this refuses the address ann+home@example.com');
    assert.equal(said('const postcode = /^[A-Z]{2}\\d{1,2} ?\\d[A-Z]{2}$/;'), 'this refuses the postcode M1 1AE, B33 8TH, W1A 0AX');
  });

  it('says what to ask for instead, and that lets everybody in', () => {
    const fix = (text: string): string => knownMistakes('src/a.ts', text)[0]?.fix ?? '';
    assert.match(fix('const firstName = /^[a-z]+$/i;'), /only that it is not empty.*where it is shown or stored/);
    for (const field of ['email = /^[a-z]+@[a-z]+\\.[a-z]+$/', 'postcode = /^[A-Z]{2}\\d \\d[A-Z]{2}$/']) {
      const better = /`(\/.*?\/i?)`/.exec(fix(`const ${field};`))?.[1] ?? '';
      assert.match(better, /^\/\^/);
      assert.deepEqual(rules(`const ${field.split(' ')[0] ?? ''} = ${better};`), [], better);
    }
    assert.deepEqual(knownMistakes('src/a.ts', '\n\nconst firstName =\n  /^[a-z]+$/i;').map((m) => [m.line, m.end]), [[4, 4]]);
  });

  it('leaves alone a check that lets everybody in, and a name that is not a person', () => {
    each([], "const lastName = /^[\\p{L}'’ .-]+$/u;", "const lastName = /^[\\p{Script=Latin}'’ .-]+$/u;",
      'const name = /^[a-z][a-z0-9-]{0,23}$/;', 'const nameRe = /^[A-Za-z0-9 _-]+$/;',
      'const nameRegex = /^[a-z]+$/;',
      'const username = /^[a-z]+$/;', 'const firstName = /[A-Za-z]+/;', 'const firstName = /^Mr/;', '// const firstName = /^[a-z]+$/i;',
      "const s = 'firstName: /^[a-z]+$/i';", 'const city = /^[A-Za-z]+$/;', 'const firstName = 1, tag = /^[a-z]+$/i;', 'const firstName = 1; go(/^[a-z]+$/i);',
      'const email = /^[a-z]+@ours\\.example$/;', 'const postcode = /^\\d{5}$/;', 'const firstName = /^[a-z$/;',
      'const a = { firstName: 1 }, b = { pattern: /^[a-z]+$/i };');
  });

  it('gives up on a pattern that would keep it busy for hours', () => {
    assert.deepEqual(rules('const email = /^(([a-z.@+]+)+)+!$|^ann@example\\.com$/;'), []);
  });

  it('finds an export that Excel would run', () => {
    const cell = 'const cell = (v) => String(v).replaceAll(\'"\', \'""\');\n';
    each(['csv-formula'], `${cell}export const toCsv = (rows) => rows.map((r) => r.map(cell).join(','));`, 'const csv = s.replace(/"/g, \'""\');');
    each([], `${cell}export const column = (name) => cell(name);`,
      `${cell}// csv\nconst guard = (v) => (/^[=+\\-@\\t\\r]/.test(v) ? "'" + v : v);`, 'const csv = rows.join();');
  });

  it('finds a migration that stops everybody', () => {
    const sql = (text: string): string[] => rules(text, 'db/migrations/003_email.sql');
    for (const t of ['ALTER TABLE customers ALTER COLUMN email SET NOT NULL;', 'ALTER TABLE customers ADD CONSTRAINT c CHECK (email IS NOT NULL);',
      'ALTER TABLE customers ALTER COLUMN id TYPE bigint;']) assert.deepEqual(sql(t), ['locks-the-table'], t);
    for (const t of ['ALTER TABLE customers ADD CONSTRAINT c CHECK (email IS NOT NULL) NOT VALID;', 'CREATE INDEX i ON customers (email);',
      'ALTER TABLE customers VALIDATE CONSTRAINT c;\nALTER TABLE customers ALTER COLUMN email SET NOT NULL;',
      'CREATE TABLE t (id int);\nALTER TABLE t ALTER COLUMN id SET NOT NULL;']) assert.deepEqual(sql(t), [], t);
    assert.deepEqual(sql('ALTER TABLE a ALTER COLUMN b SET NOT NULL;\nALTER TABLE a VALIDATE CONSTRAINT c;'), ['locks-the-table'], 'proved too late');
    assert.deepEqual(rules('ALTER TABLE customers ALTER COLUMN email SET NOT NULL;', 'notes/email.sql'), [], 'not a migration');
    const fixes = ['ALTER TABLE a ALTER COLUMN b TYPE int;',
      'ALTER TABLE a ALTER COLUMN b SET NOT NULL;'].map((t) => knownMistakes('migrations/1.sql', t)[0]?.fix ?? '');
    assert.match(fixes[0] ?? '', /^Add a new column/);
    assert.match(fixes[1] ?? '', /NOT VALID/);
  });

  it('finds the safe way to add a rule done in one file, where it is not safe', () => {
    const add = 'ALTER TABLE a ADD CONSTRAINT c CHECK (b IS NOT NULL) NOT VALID;\n', prove = 'ALTER TABLE a VALIDATE CONSTRAINT c;\n';
    const lines = (text: string): number[] => knownMistakes('migrations/3.sql', text).map((m) => m.line);
    assert.deepEqual(lines(add + prove), [2]);
    assert.deepEqual(lines(`BEGIN;\n${add}${prove}COMMIT;\n`), [3]);
    assert.deepEqual(lines(`${add}${prove}ALTER TABLE z ALTER COLUMN y TYPE int;\n`), [2, 3], 'in the order they appear');
    for (const t of [prove, `${add}COMMIT;\n${prove}`, `${add}ALTER TABLE a VALIDATE CONSTRAINT other;`, `${prove}${add}`]) assert.deepEqual(lines(t), [], t);
    const { fix, message, ...where } = knownMistakes('migrations/3.sql', add + prove)[0] ?? { fix: '', message: '' };
    assert.deepEqual(where, { rule: 'locks-the-table', file: 'migrations/3.sql', line: 2, end: 2 });
    assert.match(message, /keeps the table locked/);
    assert.match(fix, /file of its own/);
  });

  it('says where a call begins and ends, in order, and how to put it right', () => {
    const found = knownMistakes('src/a.ts', '\nPromise.all(ids.map((id) =>\n  request(id),\n));\n\nfetch(\n  url,\n);\n');
    assert.deepEqual(found.map((m) => [m.rule, m.file, m.line, m.end]), [['no-bound', 'src/a.ts', 2, 4], ['no-time-limit', 'src/a.ts', 6, 8]]);
    assert.ok(found.every((m) => m.message.length > 20 && m.fix.length > 20));
    assert.deepEqual(rules('fetch(url'), [], 'half a file is not a finding');
  });

  it('points each finding at its own lines, says what can happen, and says what to write instead', () => {
    const cases: readonly (readonly [text: string, rule: string, what: RegExp, instead: readonly RegExp[]])[] = [
      ["\nlet b = '';\nreq.on(\n'data', (c) => { b += c; });", 'no-cap', /everything the caller sends in memory/, [/413/]],
      ['\nlet n;\nsetInterval(async () => {\nawait send(); });', 'overlaps-itself', /while the last one is still busy/,
        [/if \(busy\) return/, /next timer when the work is done/]],
      ['\nlet n;\nlog(`${JSON.stringify(\nheaders)}`);', 'secrets-in-text', /cookie, the token and the API key/,
        [/headers you need by name/, /body and the address/]],
      ["\nconst to = q\n.get(\n'next');", 'open-redirect', /also to another site/, [/\.origin/]],
      ["\nconst n = 1;\nif (API_KEY &&\ngiven !== API_KEY) throw new Error('no');", 'open-when-unset', /^while API_KEY is not set, this lets everybody in/,
        [/if \(!key \|\| given !== key\)/, /name the setting that is missing/, /print that at the start/]],
      ["// csv\nconst c = v\n.replace(/\"/g,\n'\"\"');", 'csv-formula', /run as a formula/, [/= \+ - @/]],
    ];
    for (const [text, rule, what, instead] of cases) {
      const [one, ...others] = knownMistakes('src/a.ts', text);
      assert.deepEqual([one?.rule, one?.line, one?.end, others.length], [rule, 3, 4, 0], text);
      assert.match(one?.message ?? '', what);
      for (const words of instead) assert.match(one?.fix ?? '', words);
      assert.doesNotMatch(one?.fix ?? '', /NaN|undefined/);
    }
  });

  it('finds a program that does nothing when it is started through a link', () => {
    each(['never-starts'], 'if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();',
      'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()', 'if (import.meta.url === `file://${process.argv[1]}`) main()',
      'const direct = process.argv[1] === import.meta.filename;', 'if (process.argv[1] !== fileURLToPath(import.meta.url)) return;',
      "const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';\nif (import.meta.url === entry) main();",
      'const here = fileURLToPath(import.meta.url);\nif (resolve(process.argv[1]) === here) main();',
      'function direct() {\n  return process.argv[1] && resolve(process.argv[1])\n    === fileURLToPath(import.meta.url);\n}',
      'process.argv[1] === import.meta.filename && main()', 'if (import.meta.filename === (0, path.resolve)(process.argv[1])) main();');
    const [one] = knownMistakes('src/a.ts', '\nmain(1);\n        process.argv[1] === import.meta.filename && main();\n');
    assert.deepEqual([one?.line, one?.end], [3, 3]);
    assert.match(one?.message ?? '', /through a link.*exits 0/);
    assert.match(one?.fix ?? '', /import\.meta\.main.*realpathSync/);
  });

  it('leaves alone a program that asks for the real place, and one that compares something else', () => {
    each([], 'if (import.meta.main) main();', 'if (import.meta.main ?? process.argv[1] === import.meta.filename) main();',
      'if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();',
      'if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();',
      'const entry = realpathSync(process.argv[1]);\nif (fileURLToPath(import.meta.url) === entry) main();',
      'try { return realpathSync(process.argv[1]) === realpathSync(here(import.meta.url)); }\n'
        + 'catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url); }',
      "if (process.argv[1] === 'x' && a === import.meta.url) main();", 'if (import.meta.url.endsWith(basename(process.argv[1]))) main();',
      '// process.argv[1] === import.meta.filename', "const s = 'process.argv[1] === import.meta.filename';");
  });

  it('finds a lock that stands empty for a moment, or whose dead holder two can clear at once', () => {
    const dead = 'const pid = Number(readFileSync(lock, "utf8"));\nlet alive = false; try { process.kill(pid, 0); alive = true } catch {}\n';
    each(['two-hold-the-lock'],
      `let fd; try { fd = openSync(lock, 'wx') } catch {\n${dead}if (alive) return; unlinkSync(lock); fd = openSync(lock, 'wx') }\n`
        + 'writeSync(fd, String(process.pid))',
      `try { writeFileSync(lock, String(process.pid), { flag: 'wx' }) } catch {\n${dead}if (!alive) fs.rmSync(lock, { force: true }) }`,
      `const isAlive = (p) => { try { process.kill(p, 0); return true } catch { return false } }\nconst fd = await fs.promises.open(cfg.lock, "wx+");\n`
        + 'const owner = Number(read(cfg.lock)); if (!isAlive(owner)) await rm(cfg.lock)',
      `openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY); if (!alive(p)) unlinkSync(lock)\nfunction alive(p) { process.kill(p, 0) }`);
    const twice = `openSync(lock, 'wx'); writeFileSync(lock, 'x', { flag: 'wx' });\n${dead}rmSync(lock)`;
    assert.equal(knownMistakes('src/a.ts', twice).length, 1, 'once for each lock');
    const [found] = knownMistakes('src/a.ts', `${dead}const fd = openSync(\n  lock,\n  'wx',\n);\nif (!alive) rmSync(lock)`);
    assert.deepEqual([found?.line, found?.end], [3, 6], 'from the call to its last line');
    assert.match(found?.message ?? '', /made empty[^]*removes it and goes in too$/);
    assert.match(found?.fix ?? '', /`linkSync` that into place[^]*Let only the holder of a second lock \(`<lock>\.clearing`\) remove a dead one/);
  });

  it('leaves alone a lock linked into place, one nobody takes from the dead, and a file made only new', () => {
    each([],
      `writeFileSync(mine, String(process.pid), { flag: 'wx' }); linkSync(mine, lock);\nif (!isAlive(read(lock))) rmSync(lock)\nprocess.kill(p, 0)`,
      `writeFileSync(join(dir, mine), pid, { flag: 'wx' }); linkSync(join(dir,mine), lock); process.kill(p, 0); rmSync(join(dir, mine))`,
      `try { openSync(lock, 'wx') } catch { process.kill(pid, 0); throw new Error('busy') }`,
      `openSync(lock, 'wx'); rmSync(lock)`,
      `writeFileSync(out, text, { flag: 'wx' }); process.kill(child, 'SIGTERM'); rmSync(out)`,
      `openSync(lock, 'w'); process.kill(pid, 0); rmSync(lock)`,
      `// openSync(lock, 'wx'); process.kill(pid, 0); rmSync(lock)`);
  });

  it('reads only what people write', () => {
    for (const f of ['test/a.js', 'src/a.test.ts', 'src/a.spec.jsx', 'vendor/a.js', 'dist/a.js', 'a.min.js', 'a.py',
      'README.md']) assert.deepEqual(rules('fetch(url)', f), [], f);
    for (const f of ['a.js', 'a.mjs', 'a.cts', 'a.tsx', 'src/contest/a.jsx', 'src/latest.ts']) assert.deepEqual(rules('fetch(url)', f), ['no-time-limit'], f);
    assert.deepEqual([rules(`fetch(url);${' '.repeat(1989)}`), rules(`fetch(url);${' '.repeat(1988)}`)], [[], ['no-time-limit']]);
  });

  it('runs on any git project, new files too', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mistakes-')), cli = resolve(import.meta.dirname, '../../bin/siso-mistakes.ts');
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    const run = () => { const r = spawnSync(process.execPath, [cli, dir], { encoding: 'utf8' }); return [r.status, r.stdout, r.stderr] as const; };
    assert.deepEqual([run()[0], /not a git project/.test(run()[2])], [2, true]);
    spawnSync('git', ['init', '-q'], { cwd: dir });
    assert.deepEqual(run().slice(0, 2), [0, 'siso-mistakes: none found\n']);
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/gone.js'), 'fetch(url)\n');
    spawnSync('git', ['add', 'src/gone.js'], { cwd: dir });
    rmSync(join(dir, 'src/gone.js'));
    assert.deepEqual(run().slice(0, 2), [0, 'siso-mistakes: none found\n'], 'a file git still knows and nobody has');
    writeFileSync(join(dir, 'src/a.js'), 'fetch(url)\n');
    const [status, said] = run();
    assert.equal(status, 1);
    assert.match(said, /^src\/a\.js:1 no-time-limit: .*\n {2}fix: .*\nsiso-mistakes: 1 found\n$/);
  });
});

describe('siso-mistakes --caught judges a rule by the bugs that were paid for', () => {
  const cli = resolve(import.meta.dirname, '..', '..', 'bin', 'siso-mistakes.ts');
  const run = (...args: string[]): { readonly status: number | null; readonly out: string } => {
    const r = spawnSync(process.execPath, ['--no-warnings', cli, ...args], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  it('passes when the rule sees each old bug, and fails when it misses one', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'siso-caught-'));
    t.after(() => { rmSync(dir, { recursive: true, force: true }); });
    const me = ['-C', dir, '-c', 'user.name=a', '-c', 'user.email=a@example.com'];
    const git = (...args: string[]): string => spawnSync('git', [...me, ...args], { encoding: 'utf8' }).stdout.trim();
    const commit = (text: string): string => {
      writeFileSync(join(dir, 'a.mjs'), text);
      git('add', 'a.mjs');
      git('commit', '-qm', 'x');
      return git('rev-parse', '--short=9', 'HEAD');
    };
    git('init', '-q');
    commit('if (process.argv[1] === import.meta.filename) main();\n');
    const beside = commit('if (process.argv[1] === import.meta.filename) await main();\n');
    const mended = commit('if (import.meta.main) main();\n'), other = commit('if (import.meta.main) await main();\n');
    const good = run('--rule', 'never-starts', '--caught', `${dir}@${mended}`);
    assert.equal(good.status, 0, good.out);
    assert.match(good.out, /a\.mjs:1 never-starts/);
    const bad = run('--rule', 'never-starts', '--caught', `${dir}@${mended}`, '--caught', `${dir}@${other}`);
    assert.equal(bad.status, 1);
    assert.match(bad.out, /MISSED .*\n.*catches 1 of 2/);
    assert.equal(run('--rule', 'no-time-limit', '--caught', `${dir}@${mended}`).status, 1, 'another rule did not catch it');
    assert.equal(run('--caught', `${dir}@${mended}`).status, 2, 'which rule?');
    assert.equal(run('--rule', 'never-starts', '--caught', `${dir}@${beside}`).status, 1, 'the mistake is still there after it');
    assert.equal(run('--rule', 'never-starts', '--caught', 'nowhere').status, 2);
    assert.equal(run('--nope').status, 2);
  });
});

it('finds a secret or guard env var with a silent literal default, and leaves ordinary config alone', () => {
  each(['missing-setting-default'],
    "const key = process.env.API_KEY ?? '';",
    "const s = process.env.WEBHOOK_SECRET || 'dev-secret';",
    'const jwt = env.JWT_SECRET ?? "changeme";',
    "const tok = env['ADMIN_TOKEN'] || '';",
    'const key = process.env.SIGNING_KEY ?? ``;');
  const [hit] = knownMistakes('src/a.js', "const key = process.env.API_KEY ?? '';");
  assert.ok(hit && hit.line === 1 && hit.end === 1);
  assert.match(hit.message, /API_KEY falls back to a literal default/);
  assert.match(hit.fix, /parseEnv/);
  each([],
    "const port = process.env.PORT ?? '3000';",
    "const level = process.env.LOG_LEVEL || 'info';",
    "const key = process.env.API_KEY; if (!key) throw new Error('missing API_KEY');",
    "const key = parseEnv({ API_KEY: { kind: 'secret' } }, process.env);",
    "// const key = process.env.API_KEY ?? '';",
    "const s = 'process.env.API_KEY ?? \"\"';");
});

it('finds a cache header with no greatest allowed age, and leaves bounded or uncached ones alone', () => {
  each(['cache-without-ttl'],
    "res.setHeader('Cache-Control', 'public');",
    "headers.set('cache-control', 'private');",
    "const h = { 'Cache-Control': 'public, stale-while-revalidate=60' };");
  const [hit] = knownMistakes('src/a.js', "res.setHeader('Cache-Control', 'public');");
  assert.ok(hit && hit.line === 1 && hit.end === 1);
  assert.match(hit.message, /no greatest allowed age/);
  assert.match(hit.fix, /max-age/);
  each([],
    "res.setHeader('Cache-Control', 'public, max-age=60');",
    "res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=60');",
    "headers.set('cache-control', 'private, no-cache');",
    "const h = { 'Cache-Control': 'no-store' };",
    "res.setHeader('Cache-Control', 'private, must-revalidate');");
});

it('finds a weak signature check (JSON re-serialize or non-constant-time compare), and leaves timingSafeEqual over raw bytes alone', () => {
  each(['weak-signature-check'],
    "const mac = createHmac('sha256', secret).update(JSON.stringify(req.body)).digest('hex');\nreturn safeEqual(mac, sig);",
    "const expected = createHmac('sha256', secret).update(raw).digest('hex');\nif (expected !== signature) return 401;",
    "const mac = createHmac('sha256', secret).update(raw).digest('hex');\nreturn mac === req.headers['x-sig'];");
  const [jsonHit] = knownMistakes('src/a.js',
    "const mac = createHmac('sha256', secret).update(JSON.stringify(req.body)).digest('hex');\nreturn safeEqual(mac, sig);");
  assert.ok(jsonHit && jsonHit.line === 1 && jsonHit.end === 1);
  assert.match(jsonHit.message, /re-serialized JSON/);
  assert.match(jsonHit.fix, /raw request bytes/);
  const [cmpHit] = knownMistakes('src/a.js',
    "const expected = createHmac('sha256', secret).update(raw).digest('hex');\nif (expected !== signature) return 401;");
  assert.ok(cmpHit && cmpHit.line === 2 && cmpHit.end === 2);
  assert.match(cmpHit.message, /constant-time/);
  assert.match(cmpHit.fix, /timingSafeEqual/);
  each([],
    "const expected = createHmac('sha256', secret).update(raw).digest('hex');\n"
      + 'return expected.length === sig.length && timingSafeEqual(Buffer.from(expected), Buffer.from(sig));',
    "const expected = createHmac('sha256', secret).update(raw).digest('hex');\nif (!sig || sig === '') return 401;",
    "const expected = createHmac('sha256', secret).update(raw).digest('hex');\nif (typeof sig === 'string' && sha256(file) !== digest) return 401;",
    'if (expected === signature) return 1;',
    'if (a === b) return 1;');
});

it('says which rules refuse a change, and which only somebody who asks for them sees', () => {
  const as = (how: string): string[] => Object.entries(PROVEN).filter(([, is]) => is === how).map(([rule]) => rule).toSorted();
  assert.deepEqual(as('stop'), ['locks-the-table', 'never-starts']);
  assert.deepEqual(as('lead'), ['csv-formula', 'no-bound', 'no-cap', 'open-redirect', 'overlaps-itself']);
});

it('finds a request of node:http with no time limit, and leaves one alone that has or may have a limit', () => {
  const node = (call: string, from = "import http from 'node:http'; import https from 'https';"): string => `${from}\n${call}`;
  each(['no-time-limit'], node("https.get('https://a.example/x', (res) => { res.resume(); });"), node('http.request({ host, path }, done => 1);'),
    node("https.request(url, { method: 'POST' }, (res) => {});"), node('http.get(new URL(path, home));'),
    node("http.get('http://a.example');", "const http = require('http');"));
  each([], node("https.get('https://a.example', { timeout: 5_000 }, (res) => {});"), node('http.request({ host, signal }, cb);'),
    node('http.request({ ...options, host });'), node('http.request(options, (res) => {});'), node('https.request(url, options);'),
    node('http.get({ host, agent });'), node("const req = http.get('http://a.example'); req.setTimeout(5_000, () => req.destroy());"),
    node("const req = http.get('http://a.example'); setTimeout(() => req.destroy(), 5_000);"),
    node("// http.get('http://a.example')"), node("http.get('/api/orders');", "import { http } from './client.js';"),
    node("http.get('/api/orders');", "import axios from 'axios'; const http = axios.create({ timeout: 5_000 });"));
  const [hit] = knownMistakes('src/a.js', node("https.get(\n  'https://a.example',\n);"));
  assert.deepEqual([hit?.line, hit?.end], [2, 4]);
  assert.match(hit?.fix ?? '', /signal: AbortSignal\.timeout\(15_000\)/);
});

it('finds a mailer that says sent and only wrote a file or a log', () => {
  const said = (text: string, file = 'src/mailer.ts'): string[] => rules(text, file);
  const toFile = "import { appendFile } from 'node:fs/promises';\nexport async function deliver(m) {\n"
    + "  await appendFile('outbox.jsonl', JSON.stringify(m));\n"
    + '  return { sent: true };\n}';
  const toLog = "export const send = async (m) => { console.log('to', m.to); return { id: 1, delivered: true }; };";
  for (const file of ['src/mailer.ts', 'lib/send-email.js', 'app/sms.ts', 'src/notify/notify-customer.ts', 'src/sender.mjs', 'src/messaging.ts']) {
    assert.deepEqual(said(toFile, file), ['says-sent'], file);
    assert.deepEqual(said(toLog, file), ['says-sent'], file);
  }
  assert.deepEqual(said(`import type { Mail } from './wire.ts';\nimport { config } from './config.ts';\n${toFile}`), ['says-sent'], 'neither import sends');
  assert.deepEqual(said("export const send = (m) => { fs.writeFileSync('m.txt', m); return Promise.resolve({ sent: true }); };"), ['says-sent']);
  assert.equal(knownMistakes('src/mailer.ts', toFile)[0]?.line, 4);
});

it('leaves alone a mailer that sends, may send, tells the truth or only pretends by name', () => {
  const log = "console.log('to', m.to);", yes = 'return { sent: true };';
  const fn = (body: string, head = ''): string => `${head}export async function deliver(m) { ${body} }`;
  for (const text of [
    fn(`${log} await fetch(url, { signal }); ${yes}`), fn(`${log} await smtp.sendMail(m); ${yes}`), fn(`${log} execFileSync('msmtp', [m.to]); ${yes}`),
    fn(`${log} await db.insert(m); ${yes}`), fn(`${log} await transport(m); ${yes}`),
    fn(`${log} await wire(m); ${yes}`, "import { wire } from './wire.ts';\n"),
    fn(`${log} await go(m); ${yes}`, "import { go } from 'some-mail-company';\n"), fn(`${log} return { sent: false };`), fn(yes),
    fn(`// ${log}\n${yes}`), fn(`${log} return 'sent: true';`), fn(`${log} // return { sent: true }`),
    `type Result = { sent: true } | { sent: false }; ${fn(`${log} return { sent: false };`)}`,
    `interface Ok { sent: true; } ${fn(`${log} throw new Error('no mail server set');`)}`,
  ]) assert.deepEqual(rules(text, 'src/mailer.ts'), [], text);
  const bad = fn(`${log} ${yes}`);
  assert.deepEqual(rules(bad, 'src/mailer.ts'), ['says-sent']);
  for (const file of ['src/orders.ts', 'src/dev-mailer.ts', 'src/fake/mailer.ts', 'src/console-sender.ts', 'test/mailer.ts', 'src/mailer.test.ts']) {
    assert.deepEqual(rules(bad, file), [], file);
  }
});

it('finds an answer piped on that tells its reader nothing when the server behind dies', () => {
  const front = (body: string, from = "import http, { request } from 'node:http';"): string => `${from}\n${body}`;
  each(['reader-waits-for-ever'],
    front('const up = http.request({ host, timeout }, (answer) => {\n  res.writeHead(answer.statusCode, answer.headers);\n'
      + '  answer.pipe(res);\n});\nup.on("error", () => res.destroy());'),
    front('request(url, { signal }, r => { r.pipe(res); });'), front('http.get(url, { signal }, function (back) { back.pipe(reply.raw); });'),
    front('export function passOn(answer: IncomingMessage, res: ServerResponse): void {\n  res.on("close", () => answer.destroy());\n  answer.pipe(res);\n}'));
  each([], front('http.get(url, { signal }, (answer) => { pipeline(answer, res, () => {}); });'),
    front("http.get(url, { signal }, (answer) => { answer.on('close', () => { if (!answer.complete) res.destroy(); }); answer.pipe(res); });"),
    front("http.get(url, { signal }, (answer) => { finished(answer, (e) => { if (e) res.destroy(); }); answer.pipe(res); });"),
    front('http.get(url, { signal }, (answer) => { answer.pipe(file); });'),
    front('http.get(url, { signal }, (answer) => { // answer.pipe(res)\n  answer.resume(); });'),
    front('function echo(req: IncomingMessage, res: ServerResponse): void { req.pipe(res); }'),
    "import { get } from './client.js';\nget(url, (answer) => { answer.pipe(res); });", front('createReadStream(path).pipe(res);'));
  const [hit] = knownMistakes('src/a.js', front('http.get(url, { signal }, (answer) => {\n  answer.pipe(res);\n});'));
  assert.deepEqual([hit?.line, hit?.end], [3, 3]);
  assert.match(hit?.fix ?? '', /pipeline\(answer, res/);
});

it('finds a request sent while the page closes that the browser may end with it', () => {
  each(['lost-when-the-page-closes'], "addEventListener('pagehide', () => { fetch('/left', { method: 'POST', signal }); });",
    "window.addEventListener('beforeunload', function () { window.fetch('/left', { signal, body }); });",
    "const leave = () => { void fetch('/left', { method: 'POST', signal }); };\nwindow.addEventListener('pagehide', leave);",
    "window.onpagehide = () => { fetch('/left', { signal }); };");
  each([], "addEventListener('pagehide', () => { fetch('/left', { method: 'POST', keepalive: true, signal }); });",
    "addEventListener('pagehide', () => { navigator.sendBeacon('/left', body); });", "addEventListener('pagehide', () => { fetch('/left', options); });",
    "addEventListener('pagehide', () => { fetch('/left', { ...options }); });", "addEventListener('pageshow', () => { fetch('/back', { signal }); });",
    "addEventListener('pagehide', () => { stop(); });\nfetch('/now', { signal });", "// addEventListener('pagehide', () => { fetch('/left', { signal }); });",
    "import { leave } from './leave.js';\naddEventListener('pagehide', leave);");
});

it('finds a limit that what is not a number gets past', () => {
  each(['not-a-number-gets-in'], "if (Number(body.seats) > 8) throw new Error('too many');",
    "const seats = Number(req.query.seats);\nif (seats < 1 || seats > 8) return res.status(400).end();",
    "const size = parseInt(params.get('size'), 10);\nif (size > MOST) { return false; }");
  each([], "const seats = Number(body.seats);\nif (!Number.isSafeInteger(seats) || seats > 8) throw new Error('no');",
    "const seats = Number(body.seats);\nif (Number.isNaN(seats)) return bad();\nif (seats > 8) throw new Error('no');",
    "const seats = Number(body.seats);\nif (!(seats <= 8)) throw new Error('no');",
    "if (Number(req.headers['content-length'] ?? 0) > MOST) return res.status(413).end();",
    "const n = Number((await db.query('SELECT count(*) FROM beds', [id])).rows[0].n);\nif (n < 2) throw new Error('none free');",
    "const seats = Number(body.seats);\nif (seats > 8) warn = true;", "if (body.seats.length > 8) throw new Error('no');",
    "const seats = Math.min(8, Number(body.seats));\nif (seats > 8) throw new Error('no');");
});

it('finds a server that one percent sign in an address stops', () => {
  const server = (body: string, rest = ''): string => `http.createServer((req, res) => {\n  ${body}\n}).listen(PORT);${rest}`;
  each(['percent-stops-it'], server("const at = decodeURIComponent(new URL(req.url, 'http://x').pathname);"), server('const at = decodeURI(req.url);'),
    server('for (const c of cookies) jar.set(c.name, decodeURIComponent(c.cookie));'));
  each([], server("let at; try { at = decodeURIComponent(req.url); } catch { return res.writeHead(400).end(); }"),
    server('handle(req, res).catch(() => res.destroy()); const at = decodeURIComponent(req.url);'), server("const at = decodeURIComponent('%41');"),
    server('const at = decodeURIComponent(req.url);', "\nprocess.on('uncaughtException', log);"),
    "http.createServer((req, res) => { res.end(decodeURIComponent(req.url)); }).listen(0, '127.0.0.1');",
    'export default { fetch(req) { return decodeURIComponent(new URL(req.url).pathname); } };', '// http.createServer((req) => decodeURIComponent(req.url))');
});

it('finds a question about locks that hears of every database on the server', () => {
  each(['locks-of-every-database'], "db.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = $1`);",
    "db.query(`SELECT a.pid FROM pg_catalog.pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid\n  WHERE l.locktype = 'advisory' AND l.database = a.datid`);");
  each([], "db.query(`SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE locktype = 'advisory' AND d.datname = current_database()`);",
    "db.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`);",
    "db.query(`SELECT 1 FROM pg_locks WHERE pid = $1 AND locktype = 'advisory'`);",
    "db.query(`SELECT 1 FROM pg_locks WHERE mode = 'RowExclusiveLock'`);", "// `SELECT 1 FROM pg_locks WHERE locktype = 'advisory'`");
});
