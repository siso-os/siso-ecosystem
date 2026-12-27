# `packages/ui-verify`

Deterministic UI and API verification gates for Bedrock apps (loopback / DEV only).

## Door tester (`packages/ui-verify/bin/siso-door-tester.ts`)

Tests an app's HTTP doors against missing/spoiled sign-in, cross-actor record access (IDOR) with canary leak scanning,
privilege escalation and client-supplied role spoofing (headers, query, body), form-before-role ordering, SQL/path/XSS/CRLF
injection, prototype pollution, malformed JSON, Host-header reflection, and oversize bodies — naming the exact request for
every fault.

- **Throwaway copy required:** before probing a protected route, the runner sends a valid request as an allowed actor to
  prove the route is actually reachable and measurable (`NOT_MEASURED` otherwise). That allowed request writes real data
  on write routes, so **always point `door-tester` at a throwaway copy** (fresh local database and state), never at shared
  or live data.
- **Loopback only:** `assertLoopbackOrigin` (`dev-fuzz-guard.ts`) refuses every non-loopback host (including `dev.*` and
  external hosts) before opening a socket.
- **CLI:** `node packages/ui-verify/bin/siso-door-tester.ts --config <spec.json> [--origin http://127.0.0.1:<port>] [--run-timeout-ms 60000] [--json]`
  (or `node bin/siso.ts door-tester ...`).
