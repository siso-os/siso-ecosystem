// Every check here passes a clean fixture and refuses each planted bug by its own rule name.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from './bin/siso-identity.ts';
import {
  NEW_OTP,
  OTP_POLICY,
  checkClient,
  checkEnvelopes,
  checkKeyRing,
  checkOtpPolicy,
  checkRelyingParty,
  checkRotation,
  pkceChallenge,
  probeAssertion,
  probeAuthorization,
  probeKeyRotation,
  probeOffboarding,
  probeOtp,
  probeTokenExchange,
  scanKeyFallbacks,
  totp,
  tryOtp,
  verifyAssertion,
  verifyAuthorizationRequest,
  verifyAuthorizationResponse,
  verifyOffboarding,
  verifyTokenRequest,
} from './index.ts';
import type { Finding, KeyRecord, KeyRing, KeyTarget, LoadedKey, OffboardEvent, OffboardTarget } from './index.ts';

const rules = (found: readonly Finding[]): string[] => [...new Set(found.map((f) => f.rule))].toSorted();

// --- OAuth 2.1 + PKCE ----------------------------------------------------------------------------------------------
test('pkce: the RFC 7636 appendix B pair matches', () => {
  assert.equal(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('oauth: our verifier survives every attack, and each planted server bug is caught by name', () => {
  assert.deepEqual(
    probeAuthorization((c, r) => verifyAuthorizationRequest(c, r).length === 0),
    [],
  );
  assert.deepEqual(
    probeTokenExchange((g, r, now) => verifyTokenRequest(g, r, now).length === 0),
    [],
  );
  // Each planted server ignores one kind of finding, as a server that forgot that check would.
  const blind =
    (rule: string) =>
    (found: readonly Finding[]): boolean =>
      found.every((f) => f.rule === rule);
  for (const rule of ['oauth/pkce-downgrade', 'oauth/state-missing', 'oauth/not-code-flow', 'oauth/redirect-mismatch'])
    assert.deepEqual(rules(probeAuthorization((c, r) => blind(rule)(verifyAuthorizationRequest(c, r)))), [rule]);
  for (const rule of ['oauth/pkce-mismatch', 'oauth/code-reuse', 'oauth/code-expired', 'oauth/wrong-client', 'oauth/redirect-mismatch'])
    assert.deepEqual(rules(probeTokenExchange((g, r, now) => blind(rule)(verifyTokenRequest(g, r, now)))), [rule]);
  // The real-world versions: S256 "supported" but plain let through, and a prefix match on the redirect.
  assert.deepEqual(
    rules(
      probeAuthorization((c, r) =>
        verifyAuthorizationRequest(c, r).every(
          (f) => f.rule === 'oauth/redirect-mismatch' && (r['redirect_uri'] ?? '').startsWith(c.redirectUris[0] ?? '-'),
        ),
      ),
    ),
    ['oauth/redirect-mismatch'],
  );
  assert.deepEqual(rules(probeAuthorization(() => false)), ['oauth/refuses-honest']);
});

test('oauth: a swapped state or another issuer is refused, and unsafe redirects cannot be registered', () => {
  const expected = { state: 'a'.repeat(32), issuer: 'https://id.test' };
  assert.deepEqual(verifyAuthorizationResponse(expected, { state: 'a'.repeat(32), iss: 'https://id.test' }), []);
  assert.deepEqual(rules(verifyAuthorizationResponse(expected, { state: 'b'.repeat(32) })), ['oauth/state-mismatch']);
  assert.deepEqual(rules(verifyAuthorizationResponse({ ...expected, state: '' }, { state: '' })), ['oauth/state-mismatch']);
  assert.deepEqual(rules(verifyAuthorizationResponse(expected, { state: 'a'.repeat(32), iss: 'https://evil.test' })), [
    'oauth/wrong-issuer',
  ]);
  assert.deepEqual(
    checkClient({ clientId: 'c', redirectUris: ['https://app.test/cb', 'http://127.0.0.1:8080/cb', 'com.example.app:/cb'] }),
    [],
  );
  for (const uri of ['https://*.app.test/cb', 'http://app.test/cb', 'https://app.test/cb#x', '/cb', 'javascript:alert(1)'])
    assert.deepEqual(rules(checkClient({ clientId: 'c', redirectUris: [uri] })), ['oauth/unsafe-redirect'], uri);
});

// --- WebAuthn ------------------------------------------------------------------------------------------------------
test('webauthn: our verifier survives every attack, and each planted server bug is caught by name', () => {
  for (const pair of [generateKeyPairSync('ec', { namedCurve: 'P-256' }), generateKeyPairSync('ed25519')]) {
    const pem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      alg = pair.privateKey.asymmetricKeyType === 'ed25519' ? null : 'sha256';
    const signer = (data: Uint8Array): Uint8Array => sign(alg, data, pair.privateKey);
    assert.deepEqual(
      probeAssertion(pem, signer, (...a) => verifyAssertion(...a).length === 0),
      [],
    );
    for (const rule of [
      'challenge-reuse',
      'challenge-expired',
      'challenge-mismatch',
      'origin-mismatch',
      'cross-origin',
      'wrong-type',
      'rp-mismatch',
      'user-absent',
      'user-unverified',
      'cloned-key',
      'bad-signature',
    ].map((r) => `webauthn/${r}`)) {
      assert.deepEqual(rules(probeAssertion(pem, signer, (...a) => verifyAssertion(...a).every((f) => f.rule === rule))), [rule]);
    }
  }
});

test('webauthn: site settings must be exact https origins under the site id', () => {
  const rp = { rpId: 'app.test', requireUserVerification: true };
  assert.deepEqual(checkRelyingParty({ ...rp, origins: ['https://app.test', 'https://login.app.test'] }), []);
  assert.deepEqual(rules(checkRelyingParty({ ...rp, origins: ['https://notapp.test'] })), ['webauthn/rp-mismatch']);
  for (const origins of [[], ['https://app.test/'], ['http://app.test'], ['app.test']])
    assert.deepEqual(rules(checkRelyingParty({ ...rp, origins })), ['webauthn/bad-origin'], String(origins));
});

// --- One-time codes ------------------------------------------------------------------------------------------------
test('otp: codes match the RFC 6238 test vectors', () => {
  const secret = Buffer.from('12345678901234567890');
  assert.deepEqual(
    [59, 1_111_111_109, 1_234_567_890, 20_000_000_000].map((t) => totp(secret, Math.floor(t / 30), 8)),
    ['94287082', '07081804', '89005924', '65353130'],
  );
  assert.equal(totp(Buffer.from('12345678901234567890123456789012'), 1, 8, 'sha256'), '46119246');
});

test('otp: our own check survives, and replay, free guessing and old codes are caught in planted ones', () => {
  assert.deepEqual(
    probeOtp((secret) => {
      let state = NEW_OTP;
      return (code, now) => {
        const r = tryOtp(OTP_POLICY, state, secret, code, now);
        state = r.state;
        return r.answer === 'accepted';
      };
    }),
    [],
  );
  const step = (ms: number): number => Math.floor(ms / 30_000);
  assert.deepEqual(rules(probeOtp((secret) => (code, now) => code === totp(secret, step(now), 6))), ['otp/no-rate-limit', 'otp/replay']);
  assert.deepEqual(
    rules(
      probeOtp((secret) => {
        let used = '',
          fails = 0;
        return (code, now) => {
          const hit = Array.from({ length: 21 }, (_, i) => totp(secret, step(now) - i, 6)).includes(code) && code !== used && fails < 5;
          if (hit) used = code;
          else fails++;
          return hit;
        };
      }),
    ),
    ['otp/old-code'],
  );
  assert.deepEqual(rules(probeOtp(() => () => true)), ['otp/no-rate-limit', 'otp/old-code', 'otp/replay', 'otp/wrong-code']);
  assert.deepEqual(checkOtpPolicy(OTP_POLICY), []);
  for (const change of [
    { maxFailures: 1_000 },
    { maxFailures: Number.NaN },
    { lockMs: 0 },
    { windowMs: 1 },
    { digits: 4 },
    { driftSteps: 10 },
    { stepSeconds: 600 },
  ])
    assert.deepEqual(rules(checkOtpPolicy({ ...OTP_POLICY, ...change })), ['otp/weak-policy']);
});

test('otp: a lock holds until its time, then one right code clears it', () => {
  const secret = Buffer.alloc(20, 3),
    start = 60_000_000;
  let state = NEW_OTP;
  for (let i = 0; i < OTP_POLICY.maxFailures; i++) state = tryOtp(OTP_POLICY, state, secret, 'nope', start + i).state;
  const until = start + OTP_POLICY.maxFailures - 1 + OTP_POLICY.lockMs,
    code = (ms: number): string => totp(secret, Math.floor(ms / 30_000), 6);
  assert.equal(tryOtp(OTP_POLICY, state, secret, code(until - 1), until - 1).answer, 'locked');
  assert.equal(tryOtp(OTP_POLICY, state, secret, code(until), until).answer, 'accepted');
});

// --- Offboarding ---------------------------------------------------------------------------------------------------
const CONTRACT = { services: ['login', 'files'], deadlineMs: 100 };
const LOG: readonly OffboardEvent[] = [
  { type: 'session-issued', atMs: 1, person: 'a', service: 'login', session: 's1' },
  { type: 'session-issued', atMs: 2, person: 'a', service: 'files', session: 's2' },
  { type: 'session-issued', atMs: 3, person: 'b', service: 'files', session: 's3' },
  { type: 'token-accepted', atMs: 4, service: 'files', session: 's2' },
  { type: 'offboard-started', atMs: 10, person: 'a' },
  { type: 'service-revoked', atMs: 11, person: 'a', service: 'login' },
  { type: 'service-revoked', atMs: 12, person: 'a', service: 'files' },
  { type: 'token-accepted', atMs: 13, service: 'files', session: 's3' },
  { type: 'offboard-completed', atMs: 14, person: 'a' },
];

test('offboarding: the clean log passes, and every planted gap is refused by name', () => {
  assert.deepEqual(verifyOffboarding(CONTRACT, LOG, 1_000), []);
  const without = (i: number): OffboardEvent[] => LOG.filter((_, j) => j !== i),
    after = (e: OffboardEvent): OffboardEvent[] => [...LOG, e];
  const planted: readonly (readonly [readonly string[], readonly OffboardEvent[]])[] = [
    [['offboard/stale-token'], after({ type: 'token-accepted', atMs: 20, service: 'files', session: 's2' })],
    [
      ['offboard/stale-token'],
      [...LOG.slice(0, 5), { type: 'token-accepted', atMs: 10, service: 'files', session: 's2' }, ...LOG.slice(5)],
    ],
    [['offboard/session-after-leaving'], after({ type: 'session-issued', atMs: 20, person: 'a', service: 'files', session: 's9' })],
    [['offboard/completed-early'], without(6)],
    [
      ['offboard/service-pending', 'offboard/session-alive'],
      [...LOG.slice(0, 6), ...LOG.slice(7, 8)],
    ],
    [['offboard/not-completed'], without(8)],
    [['offboard/too-slow'], [...LOG.slice(0, 8), { type: 'offboard-completed', atMs: 111, person: 'a' }]],
    [['offboard/unknown-service'], after({ type: 'token-accepted', atMs: 20, service: 'wiki', session: 's3' })],
    [['offboard/unknown-session'], after({ type: 'token-accepted', atMs: 20, service: 'files', session: 'zz' })],
    [['offboard/out-of-order'], after({ type: 'token-accepted', atMs: 5, service: 'files', session: 's3' })],
    [
      ['offboard/stale-token'],
      [...LOG, { type: 'session-revoked', atMs: 20, session: 's3' }, { type: 'token-accepted', atMs: 21, service: 'files', session: 's3' }],
    ],
  ];
  for (const [want, log] of planted) assert.deepEqual(rules(verifyOffboarding(CONTRACT, log, 1_000)), want);
  assert.deepEqual(rules(verifyOffboarding({ ...CONTRACT, services: [] }, [], 0)), ['offboard/no-services']);
  assert.deepEqual(verifyOffboarding(CONTRACT, LOG.slice(0, 6), 50), [], 'still inside the deadline');
});

function directory(bug: 'none' | 'sidecar' | 'relogin' | 'everyone'): OffboardTarget {
  const sessions = new Map<string, string>(),
    gone = new Set<string>();
  return {
    issue(person, service) {
      if (gone.has(person) && bug !== 'relogin') throw new Error('gone');
      const id = `${person}-${service}-${sessions.size}`;
      sessions.set(id, person);
      return id;
    },
    offboard(person) {
      gone.add(person);
      for (const [id, p] of sessions) if (p === person || bug === 'everyone') sessions.delete(id);
      if (bug === 'sidecar') sessions.set(`${person}-files-2`, person);
    },
    accepts: (session) => sessions.has(session),
  };
}

test('offboarding: a clean directory survives, and a forgotten sidecar, a new sign-in and a mass lock-out are caught', () => {
  assert.deepEqual(
    probeOffboarding(CONTRACT.services, () => directory('none')),
    [],
  );
  assert.deepEqual(
    probeOffboarding(CONTRACT.services, () => directory('sidecar')).map((f) => [f.rule, f.message.split(' ')[0]]),
    [['offboard/stale-token', 'files']],
  );
  assert.deepEqual(rules(probeOffboarding(CONTRACT.services, () => directory('relogin'))), ['offboard/session-after-leaving']);
  assert.deepEqual(rules(probeOffboarding(CONTRACT.services, () => directory('everyone'))), ['offboard/refuses-honest']);
});

// --- Key rotation --------------------------------------------------------------------------------------------------
const key = (version: number, status: KeyRecord['status'], change: Partial<KeyRecord> = {}): KeyRecord => ({
  version,
  status,
  source: `env:APP_KEY_V${version}`,
  fingerprint: createHash('sha256').update(String(version)).digest('hex'),
  signUntilMs: version * 100,
  decryptUntilMs: version * 100 + 100,
  ...change,
});
const ring = (...keys: KeyRecord[]): KeyRing => ({ overlapMs: 100, keys });

test('keys: a clean ring passes, and every planted fault is refused by name', () => {
  const now = 250,
    clean = ring(key(3, 'active'), key(2, 'previous'), key(1, 'retired'));
  assert.deepEqual(checkKeyRing(clean, now), []);
  const planted: readonly (readonly [string, KeyRing])[] = [
    ['keys/one-active', ring(key(2, 'previous'))],
    ['keys/one-previous', ring(key(4, 'active'), key(3, 'previous'), key(2, 'previous'))],
    ['keys/signs-expired', ring(key(3, 'active', { signUntilMs: 250, decryptUntilMs: 350 }))],
    ['keys/version-order', ring(key(3, 'active'), key(4, 'previous'))],
    ['keys/version-reused', ring(key(3, 'active'), key(1, 'retired'), key(1, 'retired', { fingerprint: 'a'.repeat(64) }))],
    ['keys/same-material', ring(key(3, 'active'), key(2, 'previous', { fingerprint: key(3, 'active').fingerprint }))],
    ['keys/inline-key', ring(key(3, 'active', { source: 'changeme' }))],
    ['keys/bad-fingerprint', ring(key(3, 'active', { fingerprint: 'x' }))],
    ['keys/short-window', ring(key(3, 'active', { decryptUntilMs: 301 }))],
    ['keys/no-expiry', ring(key(3, 'active', { decryptUntilMs: Infinity }))],
    ['keys/previous-expired', ring(key(3, 'active'), key(1, 'previous'))],
    ['keys/no-overlap', { ...clean, overlapMs: 0 }],
    ['keys/bad-version', ring(key(3, 'active'), key(0, 'retired'))],
  ];
  for (const [rule, r] of planted) assert.deepEqual(rules(checkKeyRing(r, now)), [rule]);
});

test('keys: a rotation keeps the old key, and no sealed record is left behind', () => {
  const before = ring(key(2, 'active'), key(1, 'retired')),
    after = ring(key(3, 'active'), key(2, 'previous'), key(1, 'retired'));
  assert.deepEqual(checkRotation(before, after), []);
  assert.deepEqual(rules(checkRotation(before, ring(key(3, 'active')))), ['keys/dropped-key']);
  assert.deepEqual(rules(checkRotation(before, ring(key(3, 'active'), key(2, 'previous', { fingerprint: 'b'.repeat(64) })))), [
    'keys/swapped-material',
  ]);
  assert.deepEqual(rules(checkRotation(before, ring(key(3, 'active'), key(2, 'previous'), key(1, 'previous')))), ['keys/unretired']);
  assert.deepEqual(rules(checkRotation(before, before)), ['keys/dropped-key', 'keys/version-order']);
  const sealed = (keyVersion: number, expiresAtMs: number): { id: string; keyVersion: number; expiresAtMs: number } => ({
    id: 'r',
    keyVersion,
    expiresAtMs,
  });
  assert.deepEqual(checkEnvelopes(after, [sealed(3, 400), sealed(2, 300), sealed(1, 200)], 250), []);
  assert.deepEqual(rules(checkEnvelopes(after, [sealed(1, 900)], 250)), ['keys/orphan-envelope']);
  assert.deepEqual(rules(checkEnvelopes(after, [sealed(9, 900)], 250)), ['keys/orphan-envelope']);
  assert.deepEqual(rules(checkEnvelopes(after, [sealed(2, 900)], 250)), ['keys/outlives-key']);
});

type KeyBug = 'none' | 'fallback' | 'expired' | 'no-window' | 'no-previous' | 'unbound' | 'first-active';
function vault(bug: KeyBug): KeyTarget {
  const iv = Buffer.alloc(12, 1),
    spare = new Uint8Array(32).fill(255);
  const pick = (keys: readonly LoadedKey[], now: number): LoadedKey => {
    const active = keys.filter((k) => k.status === 'active'),
      [k] = active;
    if (k === undefined && bug === 'fallback') return { version: 0, status: 'active', material: spare, signUntilMs: 0, decryptUntilMs: 0 };
    if (k === undefined || (active.length > 1 && bug !== 'first-active') || (now >= k.signUntilMs && bug !== 'expired'))
      throw new Error('no key to seal with');
    return k;
  };
  return {
    seal(keys, plain, now) {
      const k = pick(keys, now),
        c = createCipheriv('aes-256-gcm', k.material, iv),
        body = Buffer.concat([c.update(plain), c.final()]);
      return { keyVersion: k.version, bytes: Buffer.concat([body, c.getAuthTag()]) };
    },
    open(keys, sealed, now) {
      const k = keys.find(
        (x) => x.version === sealed.keyVersion && x.status !== 'retired' && (bug !== 'no-previous' || x.status === 'active'),
      );
      if (k === undefined || (now >= k.decryptUntilMs && bug !== 'no-window')) throw new Error('no key opens this');
      const bytes = Buffer.from(sealed.bytes),
        d = createDecipheriv('aes-256-gcm', k.material, iv, { authTagLength: 16 });
      d.setAuthTag(bytes.subarray(-16));
      const body = d.update(bytes.subarray(0, -16));
      return bug === 'unbound' ? body : Buffer.concat([body, d.final()]);
    },
  };
}

test('keys: a clean vault survives a rotation, and each planted vault bug is caught by name', () => {
  assert.deepEqual(probeKeyRotation(vault('none')), []);
  for (const [bug, want] of [
    ['fallback', 'keys/insecure-fallback'],
    ['expired', 'keys/signs-expired'],
    ['no-window', 'keys/window-ignored'],
    ['no-previous', 'keys/lost-previous'],
    ['unbound', 'keys/tampered'],
    ['first-active', 'keys/one-active'],
  ] as const)
    assert.deepEqual(rules(probeKeyRotation(vault(bug))), [want], bug);
});

test('keys: fallbacks and keys written into code are found, and safe code is left alone', () => {
  for (const text of [
    "const secret = process.env.JWT_SECRET;\nif (!secret) throw new Error('JWT_SECRET is missing');",
    "const port = process.env.PORT ?? '3000';",
    "// process.env.JWT_SECRET || 'dev'\nconst x = 1;",
    'const s = "process.env.JWT_SECRET || \'dev\'";',
    "const TOKEN_KEY = 'session.token';",
    'const mac = createHmac("sha256", secret);',
    'const key = process.env.API_KEY ?? readKey();',
    "const API_KEY_NAME = 'APP_API_KEY';",
    "const KEY = 'ws-drafts';",
    "const STORAGE_KEY = 'find-opened-2';",
    'const key = `webhook/${provider}/${event.id}`;',
    'const token = `sbx_${id}_${sum}`;',
    "const HELP_KEY = 'Read it from the environment, and stop when it is missing.';",
  ])
    assert.deepEqual(scanKeyFallbacks('a.ts', text), [], text);
  for (const text of [
    "const s = process.env.JWT_SECRET || 'dev';",
    "const s = process.env['SIGNING_KEY'] ?? '';",
    'const s = env.ENCRYPTION_KEY ?? Buffer.alloc(32);',
    'const s = process.env.API_TOKEN || DEFAULT_TOKEN;',
    "const { SESSION_SECRET = 'x', PORT = '1' } = process.env;",
  ])
    assert.deepEqual(rules(scanKeyFallbacks('a.ts', text)), ['keys/insecure-fallback'], text);
  for (const text of [
    "const signingKey = 'hunter2hunter2';",
    `const KEY = '${'a1b2c3d4'.repeat(4)}';`,
    `const access_token = '${'Zx9-'.repeat(6)}';`,
    "createHmac('sha256', 'abc').update(x);",
    "jwt.sign(claims, 'abc');",
    "createCipheriv('aes-256-gcm', Buffer.alloc(32), iv);",
    ['const p = `-----BEGIN', 'PRIVATE KEY-----`;'].join(' '),
  ])
    assert.deepEqual(rules(scanKeyFallbacks('a.ts', text)), ['keys/hardcoded-key'], text);
  assert.equal(scanKeyFallbacks('a.ts', "\n\nconst s = process.env.JWT_SECRET || 'dev';")[0]?.at, 'a.ts:3');
});

// --- command line --------------------------------------------------------------------------------------------------
test('the command exits 0 when clean, 1 on a finding and 2 on bad usage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'siso-identity-'));
  try {
    const run = (...argv: string[]): readonly [number, string] => {
      const out: string[] = [];
      return [
        main(argv, (t) => {
          out.push(t);
        }),
        out.join(''),
      ];
    };
    const save = (name: string, value: unknown): string => {
      const p = join(dir, name);
      writeFileSync(p, JSON.stringify(value));
      return p;
    };
    const auth = {
      clients: [{ clientId: 'web', redirectUris: ['https://app.test/cb'] }],
      relyingParty: { rpId: 'app.test', origins: ['https://app.test'], requireUserVerification: true },
      otp: OTP_POLICY,
    };
    assert.deepEqual(run('auth', '--config', save('a.json', auth)), [0, 'auth: clean\n']);
    assert.match(run('auth', '--config', save('b.json', { ...auth, otp: { ...OTP_POLICY, maxFailures: 999 } }))[1], /otp\/weak-policy/);
    assert.match(run('auth', '--config', save('c.json', { client: [] }))[1], /identity\/config/);
    assert.deepEqual(run('offboard', '--config', save('o.json', { ...CONTRACT, events: LOG }), '--now', '2026-01-01T00:00:00Z'), [
      0,
      'offboard: clean\n',
    ]);
    assert.equal(
      run('offboard', '--config', save('p.json', { ...CONTRACT, events: LOG.slice(0, 6) }), '--now', '2026-01-01T00:00:00Z')[0],
      1,
    );
    const keys = save('k.json', ring(key(3, 'active'), key(2, 'previous')));
    assert.deepEqual(run('keys', '--config', keys, '--now', '1970-01-01T00:00:00.250Z'), [0, 'keys: clean\n']);
    assert.match(run('keys', '--config', keys, '--now', '2026-01-01T00:00:00Z', '--json')[1], /"ok": false[\s\S]*keys\/signs-expired/);
    writeFileSync(join(dir, 'x.ts'), "const s = process.env.JWT_SECRET || 'dev';");
    assert.match(run('scan', '--dir', dir)[1], /x\.ts:1 {2}keys\/insecure-fallback/);
    for (const argv of [
      [],
      ['keys'],
      ['scan'],
      ['other', '--config', keys],
      ['keys', '--config', keys, '--now', 'soon'],
      ['keys', '--config', join(dir, 'none.json')],
    ])
      assert.equal(run(...argv)[0], 2, argv.join(' '));
  } finally {
    rmSync(dir, { recursive: true });
  }
});
