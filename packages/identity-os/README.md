# identity-os: sign-in, offboarding and key rotation, checked

Contracts for the parts of identity that fail quietly. Each has a verifier that names what is wrong with one exchange, and a probe
that tries the known attacks on **your own** function and reports the ones that get through. No network, model or account.

```
node bin/siso.ts identity auth     --config auth.json
node bin/siso.ts identity offboard --config events.json [--now 2026-01-01T00:00:00Z]
node bin/siso.ts identity keys     --config ring.json   [--now 2026-01-01T00:00:00Z]
node bin/siso.ts identity matrix   --config matrix.json [--now 2026-01-01T00:00:00Z]
node bin/siso.ts identity scan     --dir src
node bin/siso.ts identity repo     ../my-app
```

Exit 0 is clean, 1 has findings, 2 is bad usage. `--json` prints `siso.identity/1`, and `siso.identity-repo/1` for `repo`.

`repo` reads a real checkout: the files git knows, tests and build output left out. It looks for keys in the code, holds every `openapi.json`
it finds to the route matrix, and runs the policies the repo keeps in `.siso/identity/auth.json`, `keys.json`, `offboard.json` and
`matrix.json`. A check without its file says `NOT CHECKED` and which file it needs.

## Probe your own sign-in

```ts
import { probeAuthorization, probeOffboarding, probeOtp } from '../identity-os/index.ts';

assert.deepEqual(probeAuthorization((client, request) => myServer.allows(client, request)), []);
```

A probe also sends honest requests, so code that refuses everything fails too.

| probe | what it tries |
| --- | --- |
| `probeAuthorization` | PKCE `plain`, a missing method, no PKCE, no state, implicit flow, six near-miss redirect addresses |
| `probeTokenExchange` | wrong or missing verifier, a used code, an expired code, another client, another redirect |
| `probeAssertion` | passkey challenge reuse and expiry, look-alike origin, frames, another site id, cloned key, broken signature |
| `probeOtp` | the same code twice, an old code, the right code after 20 wrong ones |
| `probeOffboarding` | every old token at every service after someone leaves, and signing in again |
| `probeKeyRotation` | sealing with no key or an expired one, opening after the window, a retired key, changed bytes |

## The other checks

- `verifyAuthorizationRequest`, `verifyTokenRequest`, `verifyAssertion` and `tryOtp` judge one real exchange. They hold no state: save
  "used" and the new counts in the same database step as the sign-in, or two requests can race.
- `verifyOffboarding` replays an event log. Every service answers for itself, no token is accepted from the moment someone leaves, and
  "complete" is refused while a service or session is left.
- `checkKeyRing`, `checkRotation` and `checkEnvelopes` read key records (version, source, SHA-256 and times), never the keys.
- `scanKeyFallbacks` finds `process.env.JWT_SECRET || 'dev'` and keys written into code. It reads text, not types, so a key passed
  through several names is missed. Use a secret scanner beside it.
- `checkPrincipalRouteMatrix`, `extractRoutesFromOpenApi`, `checkSignaturePolicy`, and `verifySignatureTimestamp` evaluate OpenAPI /
  route-table specs across `anonymous`, `member`, `tenant_admin`, `support`, and `system` principals, failing closed on anonymous
  mutations without `x-public-reason`, tenant-scoped routes missing `tenantParam` or `ownershipCheck` (BOLA/IDOR), privileged-route
  escalation, and non-UTC / wide-replay webhook signature timestamps.

Rules follow RFC 7636, RFC 9207, RFC 9700, the OAuth 2.1 draft, WebAuthn Level 2 section 7.2 and RFC 6238.

## Test

`node --test packages/identity-os/planted-bugs.test.ts packages/identity-os/principal-route-matrix.test.ts` runs each check on clean
input and on planted bugs.
