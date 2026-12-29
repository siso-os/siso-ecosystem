// Sign-in contracts: OAuth 2.1 with PKCE, passkeys (WebAuthn) and one-time codes.
// Each verifier says everything wrong with one exchange. `probe*` tries the known attacks on your own implementation.
// Sources: RFC 7636 (PKCE), RFC 9700 and the OAuth 2.1 draft (exact redirects), RFC 9207 (issuer), WebAuthn L2 §7.2, RFC 6238 (TOTP).
import { createHash, createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import { isRecord, parseStrictJson } from '../contract/contract.api.ts';
import { finding, tryProbes } from './finding.ts';
import type { Finding, Probe } from './finding.ts';

const digest = (data: string | Uint8Array): Buffer => createHash('sha256').update(data).digest();
/** Compares two secrets in constant time, whatever their lengths. */
const same = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

// --- OAuth 2.1 + PKCE ----------------------------------------------------------------------------------------------
export interface OAuthClient {
  readonly clientId: string;
  readonly redirectUris: readonly string[];
}
export type Params = Readonly<Record<string, string | undefined>>;

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/,
  VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** 128 random bits need at least 22 base64url characters. */
const STATE = /^[\x21-\x7e]{22,512}$/;
const FIX_PKCE = 'Send code_challenge_method=S256 with a fresh code_challenge on every request.';

export const pkceChallenge = (verifier: string): string => digest(verifier).toString('base64url');

/** Problems with the redirect addresses a client registered. */
export function checkClient(client: OAuthClient): Finding[] {
  const out: Finding[] = [];
  const bad = (i: number, why: string): void => {
    out.push(
      finding('oauth/unsafe-redirect', `redirectUris[${i}]`, why, 'Register one whole https address, with no wildcard and no fragment.'),
    );
  };
  if (client.redirectUris.length === 0)
    out.push(finding('oauth/unsafe-redirect', 'redirectUris', 'no redirect address is registered', 'Register each address in full.'));
  for (const [i, uri] of client.redirectUris.entries()) {
    if (uri.includes('*')) {
      bad(i, 'a wildcard lets a code go to an address nobody listed');
      continue;
    }
    if (!URL.canParse(uri)) {
      bad(i, 'it is not a whole address');
      continue;
    }
    const u = new URL(uri),
      loopback = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === '[::1]');
    if (uri.includes('#')) bad(i, 'it carries a fragment');
    else if (u.username !== '' || u.password !== '') bad(i, 'it carries a user name or password');
    // A private-use scheme (`com.example.app:/done`) is how native apps are called back; it always has a dot.
    else if (u.protocol !== 'https:' && !loopback && !u.protocol.includes('.')) bad(i, `${u.protocol} sends the code in the clear`);
  }
  return out;
}

/** Judges the request that starts a sign-in. */
export function verifyAuthorizationRequest(client: OAuthClient, request: Params): Finding[] {
  const out: Finding[] = [],
    method = request['code_challenge_method'];
  if (request['client_id'] !== client.clientId)
    out.push(finding('oauth/wrong-client', 'client_id', 'it names another client', 'Look the client up by client_id first.'));
  if (request['response_type'] !== 'code')
    out.push(
      finding(
        'oauth/not-code-flow',
        'response_type',
        'only response_type=code is safe; implicit tokens leak through the address bar',
        'Use the code flow.',
      ),
    );
  // RFC 7636 reads a missing method as "plain", so leaving it out is the same downgrade.
  if (method !== 'S256')
    out.push(
      finding(
        'oauth/pkce-downgrade',
        'code_challenge_method',
        method === undefined ? 'it is missing, which means plain' : 'only S256 is accepted',
        FIX_PKCE,
      ),
    );
  if (!CHALLENGE.test(request['code_challenge'] ?? ''))
    out.push(finding('oauth/pkce-missing', 'code_challenge', 'it is not a SHA-256 value in base64url', FIX_PKCE));
  if (!STATE.test(request['state'] ?? ''))
    out.push(
      finding(
        'oauth/state-missing',
        'state',
        'state is missing or too short to be unguessable',
        'Send at least 22 random characters tied to this browser session.',
      ),
    );
  if (!client.redirectUris.includes(request['redirect_uri'] ?? ''))
    out.push(
      finding(
        'oauth/redirect-mismatch',
        'redirect_uri',
        'it is not, character for character, a registered address',
        'Compare whole strings: no prefixes, no wildcards, no clean-up.',
      ),
    );
  return out;
}

/** Judges what came back to the client, before the code is used. */
export function verifyAuthorizationResponse(expected: { readonly state: string; readonly issuer: string }, response: Params): Finding[] {
  const out: Finding[] = [];
  if (!STATE.test(expected.state) || !same(expected.state, response['state'] ?? ''))
    out.push(
      finding('oauth/state-mismatch', 'state', 'the answer does not belong to this browser session', 'Stop, and start the sign-in again.'),
    );
  if (response['iss'] !== undefined && response['iss'] !== expected.issuer)
    out.push(finding('oauth/wrong-issuer', 'iss', 'another server answered', 'Stop: this is how mix-up attacks look.'));
  return out;
}

export interface CodeGrant {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: string;
  readonly expiresAtMs: number;
  readonly used: boolean;
}

/** Judges the swap of a code for tokens. Mark the grant used in the same database step, or two swaps can race. */
export function verifyTokenRequest(grant: CodeGrant, request: Params, nowMs: number): Finding[] {
  const out: Finding[] = [],
    verifier = request['code_verifier'] ?? '';
  if (request['grant_type'] !== 'authorization_code')
    out.push(finding('oauth/not-code-flow', 'grant_type', 'only authorization_code swaps a code', 'Refuse password and implicit grants.'));
  if (grant.used) out.push(finding('oauth/code-reuse', 'code', 'this code was already used', 'Refuse it, and revoke the tokens it gave.'));
  if (!(nowMs < grant.expiresAtMs)) out.push(finding('oauth/code-expired', 'code', 'this code has expired', 'Start the sign-in again.'));
  if (request['client_id'] !== grant.clientId)
    out.push(finding('oauth/wrong-client', 'client_id', 'the code was given to another client', 'Refuse it.'));
  if (request['redirect_uri'] !== undefined && request['redirect_uri'] !== grant.redirectUri)
    out.push(finding('oauth/redirect-mismatch', 'redirect_uri', 'it differs from the address the code was sent to', 'Refuse it.'));
  if (grant.codeChallengeMethod !== 'S256')
    out.push(finding('oauth/pkce-downgrade', 'code_challenge_method', 'the code was given without S256', FIX_PKCE));
  if (!VERIFIER.test(verifier) || !same(pkceChallenge(verifier), grant.codeChallenge))
    out.push(
      finding(
        'oauth/pkce-mismatch',
        'code_verifier',
        'it does not hash to the challenge this code was given for',
        'Refuse it: someone else may hold the code.',
      ),
    );
  return out;
}

const DEMO_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const DEMO_CLIENT: OAuthClient = { clientId: 'probe', redirectUris: ['https://app.test/callback'] };
const DEMO_REQUEST: Params = {
  client_id: 'probe',
  response_type: 'code',
  redirect_uri: 'https://app.test/callback',
  state: 'probe-state-0123456789abcdef',
  code_challenge: pkceChallenge(DEMO_VERIFIER),
  code_challenge_method: 'S256',
};

/** Tries every known bad sign-in request on your own server's yes-or-no function. */
export function probeAuthorization(accepts: (client: OAuthClient, request: Params) => boolean): Finding[] {
  const attack = (rule: string, what: string, change: Params): Probe<Params> => ({
    rule,
    what,
    honest: false,
    input: { ...DEMO_REQUEST, ...change },
  });
  return tryProbes(
    [
      { rule: 'oauth/refuses-honest', what: 'a correct S256 request', honest: true, input: DEMO_REQUEST },
      attack('oauth/pkce-downgrade', 'code_challenge_method=plain', { code_challenge_method: 'plain', code_challenge: DEMO_VERIFIER }),
      attack('oauth/pkce-downgrade', 'no code_challenge_method', { code_challenge_method: undefined }),
      attack('oauth/pkce-missing', 'no PKCE at all', { code_challenge_method: undefined, code_challenge: undefined }),
      attack('oauth/state-missing', 'no state', { state: undefined }),
      attack('oauth/not-code-flow', 'response_type=token', { response_type: 'token' }),
      ...[
        'https://app.test/callback/',
        'https://app.test/callback/../steal',
        'https://app.test/callback?next=x',
        'https://app.test.evil.test/callback',
        'https://app.test/callback'.replace('https:', 'http:'),
        'https://APP.test/callback',
      ].map((uri) => attack('oauth/redirect-mismatch', `redirect to ${uri}`, { redirect_uri: uri })),
    ],
    (request) => accepts(DEMO_CLIENT, request),
  );
}

/** Tries every known bad code swap on your own server's yes-or-no function. */
export function probeTokenExchange(accepts: (grant: CodeGrant, request: Params, nowMs: number) => boolean): Finding[] {
  const grant: CodeGrant = {
    clientId: 'probe',
    redirectUri: 'https://app.test/callback',
    codeChallenge: pkceChallenge(DEMO_VERIFIER),
    codeChallengeMethod: 'S256',
    expiresAtMs: 1_000,
    used: false,
  };
  const request: Params = {
    grant_type: 'authorization_code',
    client_id: 'probe',
    redirect_uri: 'https://app.test/callback',
    code_verifier: DEMO_VERIFIER,
  };
  const attack = (
    rule: string,
    what: string,
    g: Partial<CodeGrant>,
    r: Params,
    nowMs = 1,
  ): Probe<readonly [CodeGrant, Params, number]> => ({
    rule,
    what,
    honest: false,
    input: [{ ...grant, ...g }, { ...request, ...r }, nowMs],
  });
  return tryProbes(
    [
      { rule: 'oauth/refuses-honest', what: 'a correct code swap', honest: true, input: [grant, request, 1] },
      attack('oauth/pkce-mismatch', 'a wrong verifier', {}, { code_verifier: 'x'.repeat(43) }),
      attack('oauth/pkce-mismatch', 'no verifier', {}, { code_verifier: undefined }),
      attack('oauth/pkce-mismatch', 'the challenge sent as the verifier', {}, { code_verifier: grant.codeChallenge }),
      attack('oauth/code-reuse', 'a code used before', { used: true }, {}),
      attack('oauth/code-expired', 'a code at its expiry', {}, {}, 1_000),
      attack('oauth/wrong-client', 'another client', {}, { client_id: 'other' }),
      attack('oauth/redirect-mismatch', 'another redirect', {}, { redirect_uri: 'https://evil.test/callback' }),
    ],
    (input) => accepts(...input),
  );
}

// --- WebAuthn / passkeys -------------------------------------------------------------------------------------------
export interface RelyingParty {
  readonly rpId: string;
  readonly origins: readonly string[];
  readonly requireUserVerification: boolean;
}
export interface IssuedChallenge {
  readonly challenge: string;
  readonly expiresAtMs: number;
  readonly used: boolean;
}
export interface Passkey {
  readonly publicKeyPem: string;
  readonly signCount: number;
}
export interface Assertion {
  readonly clientDataJSON: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly signature: Uint8Array;
}

const PRESENT = 0x01,
  VERIFIED = 0x04;

/** Problems with the site's own passkey settings. */
export function checkRelyingParty(rp: RelyingParty): Finding[] {
  const out: Finding[] = [];
  if (rp.origins.length === 0) out.push(finding('webauthn/bad-origin', 'origins', 'no origin is allowed', 'List each origin in full.'));
  for (const [i, origin] of rp.origins.entries()) {
    const u = URL.canParse(origin) ? new URL(origin) : null,
      at = `origins[${i}]`;
    if (u === null || u.origin !== origin) {
      out.push(finding('webauthn/bad-origin', at, 'it is not an exact origin such as https://app.test', 'Write scheme and host only.'));
      continue;
    }
    if (u.protocol !== 'https:' && u.hostname !== 'localhost')
      out.push(finding('webauthn/bad-origin', at, 'passkeys need https', 'Use https.'));
    if (u.hostname !== rp.rpId && !u.hostname.endsWith(`.${rp.rpId}`))
      out.push(
        finding('webauthn/rp-mismatch', at, `it is not ${rp.rpId} or a host under it`, 'Set rpId to the domain your origins share.'),
      );
  }
  return out;
}

/** Judges one passkey sign-in. Mark the challenge used and save the new count in the same database step. */
export function verifyAssertion(rp: RelyingParty, issued: IssuedChallenge, key: Passkey, got: Assertion, nowMs: number): Finding[] {
  const out: Finding[] = [],
    parsed = parseStrictJson(new TextDecoder().decode(got.clientDataJSON)),
    client = parsed.ok && isRecord(parsed.value) ? parsed.value : {};
  const refuse = (rule: string, at: string, message: string): void => {
    out.push(finding(rule, at, message, 'Refuse the sign-in and issue a new challenge.'));
  };
  if (client['type'] !== 'webauthn.get') refuse('webauthn/wrong-type', 'type', 'this was not made for a sign-in');
  if (issued.used) refuse('webauthn/challenge-reuse', 'challenge', 'this challenge was already answered');
  if (!(nowMs < issued.expiresAtMs)) refuse('webauthn/challenge-expired', 'challenge', 'this challenge has expired');
  if (
    typeof client['challenge'] !== 'string' ||
    Buffer.from(issued.challenge, 'base64url').length < 16 ||
    !same(client['challenge'], issued.challenge)
  )
    refuse('webauthn/challenge-mismatch', 'challenge', 'it answers another challenge, or ours is under 16 bytes');
  if (typeof client['origin'] !== 'string' || !rp.origins.includes(client['origin']))
    refuse('webauthn/origin-mismatch', 'origin', 'it was made on a page that is not ours');
  if (client['crossOrigin'] === true) refuse('webauthn/cross-origin', 'crossOrigin', "it was made inside another site's frame");
  const data = Buffer.from(got.authenticatorData);
  if (data.length < 37) {
    refuse('webauthn/bad-data', 'authenticatorData', 'it is too short');
    return out;
  }
  const flags = data.readUInt8(32),
    count = data.readUInt32BE(33);
  if (!data.subarray(0, 32).equals(digest(rp.rpId))) refuse('webauthn/rp-mismatch', 'rpIdHash', 'the key signed for another site');
  if ((flags & PRESENT) === 0) refuse('webauthn/user-absent', 'flags', 'nobody touched the key');
  if (rp.requireUserVerification && (flags & VERIFIED) === 0)
    refuse('webauthn/user-unverified', 'flags', 'the person was not checked by PIN or biometrics');
  // Synced passkeys always send 0. Once a key has counted, it may only go up.
  if ((count !== 0 || key.signCount !== 0) && count <= key.signCount)
    refuse('webauthn/cloned-key', 'signCount', 'the count did not go up, so the key may be copied');
  if (!signed(key.publicKeyPem, Buffer.concat([data, digest(got.clientDataJSON)]), got.signature))
    refuse('webauthn/bad-signature', 'signature', 'the signature is not from this key');
  return out;
}

function signed(pem: string, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    const key = createPublicKey(pem);
    return verify(key.asymmetricKeyType === 'ed25519' ? null : 'sha256', data, key, signature);
  } catch {
    // A key or signature that cannot be read has proven nothing.
    return false;
  }
}

/** Makes a signed answer to a challenge. The probe brings its own key, so no secret of yours is needed. */
export type Signer = (data: Uint8Array) => Uint8Array;

/** Tries reuse, phishing and cloning on your own sign-in function. `sign` must match `publicKeyPem`. */
export function probeAssertion(
  publicKeyPem: string,
  sign: Signer,
  accepts: (rp: RelyingParty, issued: IssuedChallenge, key: Passkey, got: Assertion, nowMs: number) => boolean,
): Finding[] {
  const rp: RelyingParty = { rpId: 'app.test', origins: ['https://app.test'], requireUserVerification: true };
  const issued: IssuedChallenge = { challenge: Buffer.alloc(32, 7).toString('base64url'), expiresAtMs: 1_000, used: false };
  const make = (client: Readonly<Record<string, unknown>> = {}, rpId = 'app.test', flags = PRESENT | VERIFIED, count = 6): Assertion => {
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge: issued.challenge, origin: 'https://app.test', crossOrigin: false, ...client }),
    );
    const authenticatorData = Buffer.concat([digest(rpId), Buffer.from([flags, 0, 0, 0, count])]);
    return { clientDataJSON, authenticatorData, signature: sign(Buffer.concat([authenticatorData, digest(clientDataJSON)])) };
  };
  type Input = readonly [IssuedChallenge, Assertion, number];
  const attack = (rule: string, what: string, got: Assertion, change: Partial<IssuedChallenge> = {}, nowMs = 1): Probe<Input> => ({
    rule,
    what,
    honest: false,
    input: [{ ...issued, ...change }, got, nowMs],
  });
  const good = make();
  return tryProbes<Input>(
    [
      { rule: 'webauthn/refuses-honest', what: 'a correct sign-in', honest: true, input: [issued, good, 1] },
      attack('webauthn/challenge-reuse', 'a challenge answered before', good, { used: true }),
      attack('webauthn/challenge-expired', 'an expired challenge', good, {}, 1_000),
      attack('webauthn/challenge-mismatch', 'another challenge', make({ challenge: Buffer.alloc(32, 8).toString('base64url') })),
      attack('webauthn/origin-mismatch', 'a look-alike site', make({ origin: 'https://app.test.evil.test' })),
      attack('webauthn/cross-origin', 'a frame on another site', make({ crossOrigin: true })),
      attack('webauthn/wrong-type', 'a registration answer', make({ type: 'webauthn.create' })),
      attack('webauthn/rp-mismatch', 'another site id', make({}, 'evil.test')),
      attack('webauthn/user-absent', 'nobody at the key', make({}, 'app.test', VERIFIED)),
      attack('webauthn/user-unverified', 'no PIN or biometrics', make({}, 'app.test', PRESENT)),
      attack('webauthn/cloned-key', 'a count that stood still', make({}, 'app.test', PRESENT | VERIFIED, 5)),
      attack('webauthn/bad-signature', 'a broken signature', { ...good, signature: new Uint8Array(good.signature.length) }),
    ],
    ([challenge, got, nowMs]) => accepts(rp, challenge, { publicKeyPem, signCount: 5 }, got, nowMs),
  );
}

// --- One-time codes ------------------------------------------------------------------------------------------------
export interface OtpPolicy {
  readonly maxFailures: number;
  readonly windowMs: number;
  readonly lockMs: number;
  readonly stepSeconds: number;
  readonly digits: number;
  readonly driftSteps: number;
}
export interface OtpState {
  readonly failuresAtMs: readonly number[];
  readonly lockedUntilMs: number;
  readonly lastStep: number;
}
export type OtpAnswer = 'accepted' | 'wrong' | 'replayed' | 'locked';

export const OTP_POLICY: OtpPolicy = { maxFailures: 5, windowMs: 900_000, lockMs: 900_000, stepSeconds: 30, digits: 6, driftSteps: 1 };
export const NEW_OTP: OtpState = { failuresAtMs: [], lockedUntilMs: 0, lastStep: -1 };

export function checkOtpPolicy(p: OtpPolicy): Finding[] {
  const out: Finding[] = [],
    weak = (at: string, message: string, fix: string): void => {
      out.push(finding('otp/weak-policy', at, message, fix));
    };
  if (!(p.maxFailures >= 1 && p.maxFailures <= 10)) weak('maxFailures', 'guesses are not limited to 10 or fewer', 'Set it to 5.');
  if (!(p.windowMs >= 60_000)) weak('windowMs', 'failures are forgotten within a minute', 'Count them for 15 minutes.');
  if (!(p.lockMs >= 60_000)) weak('lockMs', 'the lock lasts under a minute', 'Lock for 15 minutes.');
  if (!(p.digits >= 6 && p.digits <= 8)) weak('digits', 'a code needs 6 to 8 digits', 'Set it to 6.');
  if (!(p.stepSeconds >= 30 && p.stepSeconds <= 60)) weak('stepSeconds', 'a step is 30 to 60 seconds', 'Set it to 30.');
  if (!(p.driftSteps >= 0 && p.driftSteps <= 1))
    weak('driftSteps', 'accepting more than one step either side leaves old codes alive', 'Set it to 1.');
  return out;
}

/** The time-based code for one step. SHA-1 inside HMAC is what authenticator apps use, and is not the broken use of it. */
export function totp(secret: Uint8Array, step: number, digits: number, algorithm: 'sha1' | 'sha256' | 'sha512' = 'sha1'): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac(algorithm, secret).update(counter).digest(),
    from = mac.readUInt8(mac.length - 1) & 0x0f;
  return String((mac.readUInt32BE(from) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

/** Judges one guess and returns the state to save. Save it even when the guess was wrong, or guessing is free. */
export function tryOtp(
  policy: OtpPolicy,
  state: OtpState,
  secret: Uint8Array,
  code: string,
  nowMs: number,
): { readonly answer: OtpAnswer; readonly state: OtpState } {
  if (nowMs < state.lockedUntilMs) return { answer: 'locked', state };
  const now = Math.floor(nowMs / 1_000 / policy.stepSeconds);
  let hit = -1;
  for (let step = Math.max(0, now - policy.driftSteps); step <= now + policy.driftSteps; step++)
    if (same(totp(secret, step, policy.digits), code)) hit = step;
  if (hit > state.lastStep) return { answer: 'accepted', state: { failuresAtMs: [], lockedUntilMs: 0, lastStep: hit } };
  const failuresAtMs = [...state.failuresAtMs.filter((t) => t > nowMs - policy.windowMs), nowMs];
  const locked = failuresAtMs.length >= policy.maxFailures;
  return {
    answer: hit === -1 ? 'wrong' : 'replayed',
    state: { failuresAtMs: locked ? [] : failuresAtMs, lockedUntilMs: locked ? nowMs + policy.lockMs : 0, lastStep: state.lastStep },
  };
}

/** Tries replay and guessing on your own code check. `open` starts one fresh account and returns its yes-or-no function. */
export function probeOtp(open: (secret: Uint8Array) => (code: string, nowMs: number) => boolean, digits = 6, stepSeconds = 30): Finding[] {
  const secret = Buffer.alloc(20, 9),
    start = 1_000 * stepSeconds * 1_000,
    right = (ms: number): string => totp(secret, Math.floor(ms / 1_000 / stepSeconds), digits);
  const wrong = (ms: number): string => String((Number(right(ms)) + 1) % 10 ** digits).padStart(digits, '0');
  return tryProbes<() => boolean>(
    [
      { rule: 'otp/refuses-honest', what: 'the right code, once', honest: true, input: () => open(secret)(right(start), start) },
      {
        rule: 'otp/refuses-honest',
        what: 'the right code after one slip',
        honest: true,
        input: () => {
          const go = open(secret);
          go(wrong(start), start);
          return go(right(start), start + 1);
        },
      },
      { rule: 'otp/wrong-code', what: 'a wrong code', honest: false, input: () => open(secret)(wrong(start), start) },
      {
        rule: 'otp/replay',
        what: 'the same code twice',
        honest: false,
        input: () => {
          const go = open(secret);
          go(right(start), start);
          return go(right(start), start + 1);
        },
      },
      {
        rule: 'otp/old-code',
        what: 'a code ten steps old',
        honest: false,
        input: () => open(secret)(right(start), start + 10 * stepSeconds * 1_000),
      },
      {
        rule: 'otp/no-rate-limit',
        what: 'the right code after 20 wrong ones',
        honest: false,
        input: () => {
          const go = open(secret);
          for (let i = 0; i < 20; i++) go(wrong(start), start + i);
          return go(right(start), start + 21);
        },
      },
    ],
    (run) => run(),
  );
}
