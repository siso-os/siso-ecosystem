// P08: the HAR scrubber matches secrets by NAME and by SHAPE, not by a fixed list. Each of the 13 probe cases plants a fresh
// marker; the sanitized entry must not carry it (nor its base64), findHarSecrets must flag the unscrubbed entry, and the
// scrubbed one must come back clean (the writer and the checker share one set of functions). Markers are built at run time
// so the committed source carries no credential-shaped literal.
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { test } from 'node:test';
import { HarRecorder, entryFrom, findHarSecrets, isSecretName, scrubText, scrubUrl, type Exchange, type HarEntry } from './route-har-replay.ts';

const hex = (n = 16): string => randomBytes(n).toString('hex');
const b64 = (s: string): string => Buffer.from(s).toString('base64');
const ORIGIN = 'http://127.0.0.1:4100';
const TEXTUAL = /^(?:text\/|application\/(?:json|x-www-form-urlencoded))/i;

/** What a naive recorder writes: every byte as it came off the wire. */
function naive(x: Exchange): HarEntry {
  const pairs = (h: Iterable<readonly [string, string]>): Array<{ name: string; value: string }> => [...h].map(([name, value]) => ({ name, value }));
  const resp = pairs(x.responseHeaders);
  const mime = resp.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? 'application/octet-stream';
  const body = Buffer.from(x.body);
  return {
    startedDateTime: '2026-01-01T00:00:00.000Z', time: 0,
    request: { method: x.method, url: x.url, httpVersion: 'HTTP/1.1', headers: pairs(x.requestHeaders), queryString: [], cookies: [], headersSize: -1, bodySize: 0,
      ...(x.requestBody === undefined ? {} : { postData: { mimeType: 'text/plain', text: x.requestBody } }) },
    response: { status: x.status, statusText: '', httpVersion: 'HTTP/1.1', headers: resp, cookies: [], headersSize: -1, bodySize: body.length,
      content: TEXTUAL.test(mime) ? { size: body.length, mimeType: mime, text: body.toString('utf8') } : { size: body.length, mimeType: mime, text: body.toString('base64'), encoding: 'base64' },
      redirectURL: resp.find((h) => h.name.toLowerCase() === 'location')?.value ?? '' },
    cache: {}, timings: { send: 0, wait: 0, receive: 0 },
  };
}
/** Everything an attacker could read from an entry: its JSON, and every base64 run in it decoded. */
function readable(e: HarEntry): string {
  const json = JSON.stringify(e);
  const decoded = [...json.matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)].map((m) => Buffer.from(m[0], 'base64').toString('utf8'));
  return [json, ...decoded].join('\n');
}
const ex = (over: Partial<Exchange>): Exchange => ({ method: 'GET', url: `${ORIGIN}/api/x`, requestHeaders: [['accept', 'application/json']], status: 200, statusText: 'OK',
  responseHeaders: [['content-type', 'application/json']], body: Buffer.from('{"ok":true}'), ...over });

type Case = readonly [name: string, build: () => { x: Exchange; markers: string[] }];
const CASES: readonly Case[] = [
  ['x-amz-security-token header', () => { const m = hex(); return { x: ex({ requestHeaders: [['X-Amz-Security-Token', m], ['accept', 'application/json']] }), markers: [m] }; }],
  ['x-goog-api-key header', () => { const m = hex(); return { x: ex({ requestHeaders: [['x-goog-api-key', m]] }), markers: [m] }; }],
  ['apikey, x-session-id, x-access-token headers', () => {
    const [a, b, c] = [hex(), hex(), hex()];
    return { x: ex({ requestHeaders: [['apikey', a], ['X-Session-Id', b]], responseHeaders: [['content-type', 'application/json'], ['x-access-token', c]] }), markers: [a, b, c] };
  }],
  ['response Location with a code', () => {
    const m = hex();
    return { x: ex({ status: 302, responseHeaders: [['location', `https://app.example.test/cb?code=${m}&state=ok`]], body: Buffer.alloc(0) }), markers: [m] };
  }],
  ['query accessToken (camelCase)', () => { const m = hex(); return { x: ex({ url: `${ORIGIN}/api/me?accessToken=${m}&page=2` }), markers: [m] }; }],
  ['query key=, jwt=, code=, X-Amz-Signature=', () => {
    const ms = [hex(), hex(), hex(), hex()];
    return { x: ex({ url: `${ORIGIN}/dl?key=${ms[0]}&jwt=${ms[1]}&code=${ms[2]}&X-Amz-Signature=${ms[3]}` }), markers: ms };
  }],
  ['token as a path segment', () => { const m = hex(); return { x: ex({ url: `${ORIGIN}/reset/${m}/confirm?u=1` }), markers: [m] }; }],
  ['response JSON accessToken', () => { const m = hex(); return { x: ex({ body: Buffer.from(JSON.stringify({ data: { user: 'drill', accessToken: m } })) }), markers: [m] }; }],
  ['form body password=', () => {
    const m = hex();
    return { x: ex({ method: 'POST', requestHeaders: [['content-type', 'application/x-www-form-urlencoded']], requestBody: `user=drill&password=${m}&remember=1` }), markers: [m] };
  }],
  ['HTML csrf token', () => {
    const [a, b, c] = [hex(), hex(), hex()];
    const html = `<form><input type="hidden" name="csrf_token" value="${a}"><input value="${c}" type="hidden" name="authenticity_token"></form><meta name="csrf-token" content="${b}">`;
    return { x: ex({ responseHeaders: [['content-type', 'text/html; charset=utf-8']], body: Buffer.from(html) }), markers: [a, b, c] };
  }],
  ['numeric or nested token', () => {
    const n = String(randomInt(1e11, 1e12)), m = hex();
    return { x: ex({ body: Buffer.from(JSON.stringify({ session: { id: Number(n) }, credentials: [{ v: m }], count: 1 })) }), markers: [n, m] };
  }],
  ['base64 body', () => {
    const a = hex(), b = hex();
    return { x: ex({ method: 'POST', requestBody: b64(JSON.stringify({ token: a })), responseHeaders: [['content-type', 'application/octet-stream']], body: Buffer.from(JSON.stringify({ refresh_token: b })) }), markers: [a, b] };
  }],
  ['Basic auth in body text', () => {
    const cred = b64(`drill:${hex()}`);
    return { x: ex({ method: 'POST', requestBody: `debug dump\nAuthorization: Basic ${cred}\nend`, responseHeaders: [['content-type', 'text/plain']], body: Buffer.from(`echo: Basic ${cred}`) }), markers: [cred] };
  }],
];

test('P08: the 13 probe cases each leave no marker in the HAR, and findHarSecrets flags every unscrubbed one', () => {
  assert.equal(CASES.length, 13);
  for (const [name, build] of CASES) {
    const { x, markers } = build();
    const raw = naive(x);
    assert.ok(markers.some((m) => readable(raw).includes(m) || readable(raw).includes(b64(m))), `${name}: the naive entry really carries the marker`);
    assert.notDeepEqual(findHarSecrets({ log: { entries: [raw] } }), [], `${name}: findHarSecrets is blind to the unscrubbed entry`);
    const clean = entryFrom(x);
    const text = readable(clean);
    for (const m of markers) assert.ok(!text.includes(m) && !text.includes(b64(m)), `${name}: marker survived: ${text.slice(0, 400)}`);
    assert.deepEqual(findHarSecrets({ log: { entries: [clean] } }), [], `${name}: the writer's own output is flagged`);
  }
});

test('P08 control: harmless names and values survive, so a recording still replays what the page showed', () => {
  const e = entryFrom(ex({ url: `${ORIGIN}/orders/7?user=drill&page=2`, requestHeaders: [['accept', 'application/json'], ['content-type', 'application/json']],
    responseHeaders: [['content-type', 'application/json'], ['etag', 'W/"v1"'], ['cache-control', 'no-store']], body: Buffer.from('{"orders":[{"id":1,"total":1337}],"count":1}') }));
  assert.equal(e.request.url, `${ORIGIN}/orders/7?page=2&user=drill`);
  assert.equal(e.response.content.text, '{"orders":[{"id":1,"total":1337}],"count":1}');
  assert.deepEqual(e.response.headers.map((h) => h.name), ['cache-control', 'content-type', 'etag']);
  assert.equal(scrubText('Basic information about the order'), 'Basic information about the order');
});

test('P08 the name rule lower-cases and drops - and _; scrubbing is idempotent and keeps distinct secret paths distinct', () => {
  for (const n of ['accessToken', 'X-Amz-Security-Token', 'x_goog_api_key', 'CSRF', 'JWT', 'otpCode', 'X-Amz-Signature', 'passwd', 'Set-Cookie', 'sessionId']) assert.ok(isSecretName(n), n);
  for (const n of ['accept', 'content-type', 'etag', 'user', 'page', 'count', 'customer']) assert.ok(!isSecretName(n), n);
  const a = scrubUrl(`${ORIGIN}/files/${hex()}/get`), b = scrubUrl(`${ORIGIN}/files/${hex()}/get`);
  assert.notEqual(a, b, 'two different tokens in a path stay two different replay keys');
  assert.match(a, /\/files\/REDACTED-[0-9a-f]{8}\/get$/);
  assert.equal(scrubUrl(a), a);
  const short = `${randomInt(1e7, 1e8)}`;
  assert.ok(!scrubUrl(`${ORIGIN}/token/${short}`).includes(short), 'an id-like segment right after a secret-named one is redacted');
  const body = `{"a":{"token":"${hex()}"},"note":"Bearer ${hex()}","form":"x=1"}`;
  assert.equal(scrubText(scrubText(body)), scrubText(body));
  const userinfo = ['u', hex()].join(':')
  const scrubbed = new URL(scrubUrl(`https://${userinfo}@app.example.test/x`));
  assert.deepEqual([scrubbed.username, scrubbed.password, scrubbed.host, scrubbed.pathname], ['REDACTED', 'REDACTED', 'app.example.test', '/x']);
});

test('U1: the CSRF header is removed from the HAR, not kept with a redacted value', () => {
  const marker = hex();
  const e = entryFrom({
    method: 'POST', url: `${ORIGIN}/form`, requestHeaders: [['X-CSRF-Token', marker], ['accept', 'text/html']], status: 200, statusText: 'OK',
    responseHeaders: [['content-type', 'text/plain'], ['x-csrf-token', marker]], body: Buffer.from('ok'),
  });
  for (const side of [e.request.headers, e.response.headers]) assert.ok(!side.some((h) => h.name === 'x-csrf-token'), JSON.stringify(side));
  assert.ok(e.request.headers.some((h) => h.name === 'accept'), 'harmless headers stay');
  const kept = { log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [{ ...e, request: { ...e.request, headers: [{ name: 'x-csrf-token', value: '[REDACTED]' }] } }] } };
  assert.match(findHarSecrets(kept).join('\n'), /header "x-csrf-token"/, 'a kept CSRF header is a finding even when redacted');
});

// Re-audit #3 (V10): seven shapes the name-and-shape rules still let through. Each must leave no marker in the HAR,
// be flagged by findHarSecrets when unscrubbed, and come back clean once scrubbed.
const otp = (): string => String(randomInt(100_000, 1_000_000));
const V10: readonly Case[] = [
  ['multipart password part', () => {
    const m = hex();
    const body = `--B1\r\nContent-Disposition: form-data; name="user"\r\n\r\ndrill\r\n--B1\r\nContent-Disposition: form-data; name="password"\r\n\r\n${m}\r\n--B1--\r\n`;
    return { x: ex({ method: 'POST', requestHeaders: [['content-type', 'multipart/form-data; boundary=B1']], requestBody: body }), markers: [m] };
  }],
  ['XML password and token elements', () => {
    const [a, b] = [hex(), hex()];
    const xml = `<?xml version="1.0"?><login><user>drill</user><password>${a}</password><auth:token xmlns:auth="urn:x">${b}</auth:token></login>`;
    return { x: ex({ responseHeaders: [['content-type', 'application/xml']], body: Buffer.from(xml) }), markers: [a, b] };
  }],
  ['JSON inside a query value', () => { const m = hex(); return { x: ex({ url: `${ORIGIN}/api/q?filter=${encodeURIComponent(JSON.stringify({ token: m }))}&page=1` }), markers: [m] }; }],
  ['{name, value} pairs', () => {
    const [a, b] = [hex(), hex()];
    return { x: ex({ body: Buffer.from(JSON.stringify({ fields: [{ name: 'user', value: 'drill' }, { name: 'session', value: a }], cookies: [{ name: 'refresh', value: b }] })) }), markers: [a, b] };
  }],
  ['a nested URL that carries code= or token=', () => {
    const [a, b] = [hex(), hex()];
    return { x: ex({ url: `${ORIGIN}/login?next=${encodeURIComponent(`https://app.example.test/cb?code=${a}&state=s`)}`, body: Buffer.from(JSON.stringify({ redirect: `https://app.example.test/x?token=${b}` })) }), markers: [a, b] };
  }],
  ['short OTP in x-otp, otp and otpCode', () => {
    const [a, b, c] = [otp(), otp(), otp()];
    return { x: ex({ method: 'POST', requestHeaders: [['x-otp', a], ['content-type', 'application/json']], url: `${ORIGIN}/mfa?otp=${b}`, requestBody: JSON.stringify({ otpCode: c }) }), markers: [a, b, c] };
  }],
  ['a 20+ character high-entropy value', () => {
    const m = randomBytes(18).toString('base64url').replace(/[-_]/g, 'x');
    return { x: ex({ body: Buffer.from(JSON.stringify({ kind: 'grant', value: `${m}9z` })), url: `${ORIGIN}/api/v?value=${m}7q` }), markers: [`${m}9z`, `${m}7q`] };
  }],
];

test('V10: seven HAR shapes (multipart, XML, JSON in a query, {name,value}, nested URL, short OTP, high-entropy value) are scrubbed and detected', () => {
  for (const [name, build] of V10) {
    const { x, markers } = build();
    const raw = naive(x);
    assert.notDeepEqual(findHarSecrets({ log: { entries: [raw] } }), [], `${name}: findHarSecrets is blind to the unscrubbed entry`);
    const clean = entryFrom(x);
    const text = readable(clean);
    for (const m of markers) assert.ok(!text.includes(m) && !text.includes(encodeURIComponent(m)), `${name}: marker ${m} survived: ${text.slice(0, 500)}`);
    assert.deepEqual(findHarSecrets({ log: { entries: [clean] } }), [], `${name}: the writer's own output is flagged`);
  }
});

test('V10 control: ids, page text and ordinary carriers survive; OTP is a whole word, not a substring', () => {
  const uuid = '3f2a9c4e-1b7d-4e8a-9c3b-5d6e7f8a9b0c';
  assert.equal(scrubText(JSON.stringify({ value: uuid, data: 'short', footprint: 42 })), JSON.stringify({ value: uuid, data: 'short', footprint: 42 }));
  assert.equal(scrubText('<p>Run <code>npm ci</code> first</p>'), '<p>Run <code>npm ci</code> first</p>');
  assert.equal(scrubUrl(`${ORIGIN}/a?next=%2Fhome&page=2`), `${ORIGIN}/a?next=%2Fhome&page=2`);
  assert.deepEqual(['x-otp', 'otp', 'otpCode', 'mfa_code', 'footprint', 'hotpink'].map(isSecretName), [true, true, true, true, false, false]);
});


test('a caller cancellation signal preserves the HAR recording deadline', async t => {
  const deadline = new AbortController();
  const caller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 15_000);
    return deadline.signal;
  });
  const recorder = new HarRecorder({ fetch: async (_url, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    deadline.abort(new Error('recording deadline'));
    signal.throwIfAborted();
    return new Response('late');
  } });
  await assert.rejects(recorder.fetch(ORIGIN, { signal: caller.signal }), /recording deadline/);
  assert.equal(caller.signal.aborted, false);
});

test('a random token is redacted however it falls: low-entropy and all-digit hex, and base64url with no digit', () => {
  // Draws that got through before: hex at 2.99 bits, hex that is all digits, base64url with no digit (pass^3 caught the first).
  const lowHex = 'aa34d4eac7c5a57ba55b4aaaa3ddac31', digitsHex = '19501807256353492562824673255501', lettersB64 = 'kXqZbWvNtRmLpJhGfDsAzY';
  for (const m of [lowHex, digitsHex, lettersB64]) {
    const url = `${ORIGIN}/reset/${m}/confirm?u=1`;
    assert.ok(!scrubUrl(url).includes(m), `path segment ${m} survived`);
    assert.notDeepEqual(findHarSecrets({ log: { entries: [naive(ex({ url }))] } }), [], `findHarSecrets is blind to ${m} in a path`);
    for (const t of [JSON.stringify({ kind: 'grant', value: m }), `${ORIGIN}/api/v?value=${m}`]) {
      assert.ok(!(t.startsWith('http') ? scrubUrl(t) : scrubText(t)).includes(m), `${m} survived in ${t}`);
    }
  }
  // What it costs nothing: a short route, a named status and a camelCase word outside a carrier field still replay as shown.
  assert.equal(scrubUrl(`${ORIGIN}/api/userProfiles/7`), `${ORIGIN}/api/userProfiles/7`);
  assert.equal(scrubText(JSON.stringify({ status: 'EmailVerificationRequired' })), JSON.stringify({ status: 'EmailVerificationRequired' }));
});
