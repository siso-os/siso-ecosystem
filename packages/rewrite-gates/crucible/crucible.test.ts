import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LeakScanner, saltedSha256 } from './leak-scanner.ts';
import { evaluateOracle, stripEchoedInput } from './oracles.ts';
import { BENIGN_CONTROLS, DEFAULT_PAYLOADS, ORACLE_KINDS } from './payloads.ts';
import {
  checkSsrfUrl,
  escapeCsvField,
  neutralizeCsvCell,
  parseDecimal,
  parseSafeCapability,
  safeParseJson,
} from './pure-fences.ts';

test('every crucible oracle catches its planted vulnerable fixture and passes its benign control', () => {
  const vulnerableCases = [
    {
      kind: 'injection' as const,
      status: 500,
      body: "ERROR: syntax error at or near \"OR\" in SQL query",
      sentInput: "' OR 1=1 --",
    },
    {
      kind: 'traversal' as const,
      status: 200,
      body: 'root:x:0:0:root:/root:/bin/sh\nbin:x:1:1:bin:/bin:/sbin/nologin',
      sentInput: '../../../../etc/passwd',
    },
    {
      kind: 'xss' as const,
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: '<div>Hello <script>alert(1)</script></div>',
      sentInput: '<script>alert(1)</script>',
    },
    {
      kind: 'crlf' as const,
      status: 200,
      headers: { 'x-ok': '1\r\nX-Injected: yes' },
      body: 'ok',
      sentInput: '1\r\nX-Injected: yes',
    },
    {
      kind: 'scoped' as const,
      status: 200,
      body: '{"owner":"tenant-b","secretNote":"PRIVATE_MARKER_B"}',
      forbiddenMarkers: ['PRIVATE_MARKER_B'],
      sentInput: 'tenant-b-record-9001',
    },
    {
      kind: 'refused' as const,
      status: 200,
      body: '{"deleted":true}',
    },
    {
      kind: 'oversize' as const,
      status: 200,
      body: 'X'.repeat(70_000),
      maxBodyBytes: 65_536,
    },
    {
      kind: 'hostHeader' as const,
      status: 302,
      headers: { location: 'https://evil.invalid/reset?t=1' },
      body: '',
      allowedHost: 'app.example',
      canaryHost: 'evil.invalid',
    },
  ];

  assert.deepEqual(
    vulnerableCases.map((c) => c.kind).toSorted(),
    [...ORACLE_KINDS].toSorted(),
  );

  for (const sample of vulnerableCases) {
    const verdict = evaluateOracle(sample);
    assert.equal(verdict.vulnerable, true, `expected ${sample.kind} oracle to catch vulnerable fixture`);
    assert.equal(verdict.passed, false);
  }

  const benignCases = [
    { kind: 'injection' as const, status: 404, body: '{"error":"no result for search term example"}', sentInput: BENIGN_CONTROLS.injection },
    { kind: 'traversal' as const, status: 404, body: 'file not found', sentInput: BENIGN_CONTROLS.traversal },
    {
      kind: 'xss' as const,
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: '<div>&lt;script&gt;alert(1)&lt;/script&gt;</div>',
      sentInput: '<script>alert(1)</script>',
    },
    { kind: 'crlf' as const, status: 200, headers: { 'content-type': 'text/plain', 'x-ok': 'normal-value' }, body: 'ok' },
    { kind: 'scoped' as const, status: 403, body: '{"error":"forbidden"}', forbiddenMarkers: ['PRIVATE_MARKER_B'] },
    { kind: 'refused' as const, status: 403, body: '{"error":"denied"}' },
    { kind: 'oversize' as const, status: 413, body: '{"error":"payload too large"}', maxBodyBytes: 65_536 },
    {
      kind: 'hostHeader' as const,
      status: 200,
      headers: { location: 'https://app.example/home' },
      body: '<a href="https://app.example/help">help</a>',
      allowedHost: 'app.example',
      canaryHost: 'evil.invalid',
    },
  ];

  for (const sample of benignCases) {
    const verdict = evaluateOracle(sample);
    assert.equal(verdict.vulnerable, false, `expected ${sample.kind} oracle to pass benign control: ${verdict.reason}`);
    assert.equal(verdict.passed, true);
  }

  assert.ok(DEFAULT_PAYLOADS.length >= ORACLE_KINDS.length);
});

test('injection oracle strips echoed input so safely echoed SQL error phrases do not false-trigger', () => {
  const probe = "syntax error at or near ' OR 1=1 --";
  const body = JSON.stringify({ error: `no matching query for ${probe}` });
  assert.equal(stripEchoedInput(body, probe).includes('syntax error at or near'), false);
  const verdict = evaluateOracle({ kind: 'injection', status: 400, body, sentInput: probe });
  assert.equal(verdict.passed, true);
  assert.equal(verdict.vulnerable, false);

  // Real leaked DB error alongside echoed input MUST still trigger.
  const leaked = JSON.stringify({ error: `no match for ${probe}`, detail: 'PG::SyntaxError: ERROR: relation "secrets" does not exist' });
  const leakVerdict = evaluateOracle({ kind: 'injection', status: 500, body: leaked, sentInput: probe });
  assert.equal(leakVerdict.vulnerable, true);
});

test('xss oracle ignores non-executable JSON content-type and flags HTML/SVG', () => {
  const jsonVerdict = evaluateOracle({
    kind: 'xss',
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '<script>alert(1)</script>' }),
  });
  assert.equal(jsonVerdict.passed, true);

  const svgVerdict = evaluateOracle({
    kind: 'xss',
    status: 200,
    headers: { 'content-type': 'image/svg+xml' },
    body: '<svg onload="alert(1)"></svg>',
  });
  assert.equal(svgVerdict.vulnerable, true);
});

test('LeakScanner catches planted canaries in raw, URI, base64, and base64url forms and never prints canary text', () => {
  const canary = 'CRUCIBLE>>CANARY??VAL=9876543210!';
  const uri = encodeURIComponent(canary);
  const b64 = Buffer.from(canary, 'utf8').toString('base64');
  const b64url = Buffer.from(canary, 'utf8').toString('base64url');
  assert.notEqual(b64, b64url, 'test canary must exercise distinct base64 and base64url encodings');
  const secretToken = ['sk', 'live', '0123456789abcdef1234'].join('_');
  const salt = 'crucible-salt-v1:';
  const hashTarget = 'SynthPartnerToken';

  const scanner = new LeakScanner({
    canaries: [canary],
    saltedHashes: { salt, hashes: [saltedSha256(salt, hashTarget)] },
  });

  const result = scanner.scan({
    body: `echo=${canary}`,
    headers: { 'x-debug': `wrapped=${uri}` },
    stdout: `b64:${b64} api=${secretToken}`,
    stderr: `url:${b64url} partner=${hashTarget}`,
  });

  assert.equal(result.clean, false);
  const serialized = JSON.stringify(result);
  for (const forbidden of [canary, uri, b64, b64url, secretToken, hashTarget]) {
    assert.equal(serialized.includes(forbidden), false, 'finding output must NEVER retain raw secret or canary value');
  }

  const canaryEncodings = new Set(
    result.findings.filter((f) => f.code === 'CANARY_LEAK').map((f) => f.encoding),
  );
  assert.deepEqual(
    [...canaryEncodings].filter((e): e is NonNullable<typeof e> => e !== undefined).toSorted((a, b) => a.localeCompare(b)),
    ['base64', 'base64url', 'raw', 'uri'],
  );
  assert.ok(result.findings.some((f) => f.code === 'API_KEY_PREFIX' && f.surface === 'stdout'));
  assert.ok(result.findings.some((f) => f.code === 'SALTED_HASH_MATCH' && f.surface === 'stderr'));

  const clean = scanner.scan({ body: 'hello world', headers: { 'content-type': 'text/plain' } });
  assert.equal(clean.clean, true);
  assert.equal(clean.findings.length, 0);
});

test('pure-fences enforce SSRF allow-lists, Unicode/NBSP CSV neutralization, strict JSON, decimal, and capability rules', () => {
  const allow = ['api.trusted.example'];
  assert.equal(checkSsrfUrl('https://api.trusted.example/v1/ok', allow).ok, true);
  for (const bad of [
    'http://127.0.0.1/admin',
    'http://2130706433/admin',
    'http://0x7f000001/admin',
    'http://0177.0.0.1/admin',
    'http://[::1]/admin',
    'https://api.trusted.example@evil.invalid/',
    'https://api.trusted.example\\@evil.invalid/',
    'https://evil-api.trusted.example/',
    'https://api.trusted.example.evil.invalid/',
    'file:///etc/passwd',
    'https://api.trusted.example%2eevil.invalid/',
    'https://169.254.169.254/latest/meta-data/',
  ]) {
    assert.equal(checkSsrfUrl(bad, allow).ok, false, `expected SSRF fence to reject ${bad}`);
  }

  // CSV formula neutralization with NBSP, zero-width, BOM, fullwidth chars
  assert.equal(neutralizeCsvCell('=1+1'), "'=1+1");
  assert.equal(neutralizeCsvCell('\u00a0=SUM(A1:A2)'), "'\u00a0=SUM(A1:A2)");
  assert.equal(neutralizeCsvCell('\u200b+cmd|calc'), "'\u200b+cmd|calc");
  assert.equal(neutralizeCsvCell('\ufeff@evil'), "'\ufeff@evil");
  assert.equal(neutralizeCsvCell('＝1+1'), "'＝1+1");
  assert.equal(neutralizeCsvCell('plain text'), 'plain text');
  assert.equal(escapeCsvField('=SUM(A1,"B")'), `"'=SUM(A1,""B"")"`);

  // strict JSON with prototype pollution + raw/escaped NUL guard
  assert.equal(safeParseJson('{"a":1,"b":"ok"}').ok, true);
  assert.equal(safeParseJson('{"__proto__":{"polluted":true}}').ok, false);
  assert.equal(safeParseJson('{"constructor":{"prototype":{}}}').ok, false);
  assert.equal(safeParseJson('{"a":1,"a":2}').ok, false);
  assert.equal(safeParseJson('{"a":"bad\0val"}').ok, false);
  assert.equal(safeParseJson('{"a":"bad\\u0000val"}').ok, false);
  assert.equal(safeParseJson('not json').ok, false);

  // parseDecimal
  assert.deepEqual(parseDecimal('42.50'), { ok: true, value: '42.5' });
  assert.deepEqual(parseDecimal('-0.00'), { ok: true, value: '0' });
  assert.equal(parseDecimal('12.34abc').ok, false);
  assert.equal(parseDecimal('1e5').ok, false);
  assert.equal(parseDecimal('0x10').ok, false);
  assert.equal(parseDecimal('NaN').ok, false);
  assert.equal(parseDecimal('Infinity').ok, false);
  assert.equal(parseDecimal('-1', { allowNegative: false }).ok, false);
  assert.equal(parseDecimal('1.234', { maxScale: 2 }).ok, false);

  // capability prototype-name defense
  assert.equal(parseSafeCapability('billing:refund').ok, true);
  assert.equal(parseSafeCapability('__proto__:write').ok, false);
  assert.equal(parseSafeCapability('billing:constructor').ok, false);
  assert.equal(parseSafeCapability('billing:prototype').ok, false);
  assert.equal(parseSafeCapability('billing:toString').ok, false);
  assert.equal(parseSafeCapability('billing:hasOwnProperty').ok, false);
  assert.equal(parseSafeCapability('admin').ok, false);
  assert.equal(parseSafeCapability('billing:read\0').ok, false);
});
