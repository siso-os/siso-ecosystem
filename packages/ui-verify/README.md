# `packages/ui-verify`

Zero-dependency browser and HTTP API verification gates for loopback web apps: `chrome.ts`, `dev-fuzz-guard.ts`, `door-tester.ts`, `pixel-diff.ts` (Rust + bit-exact TS), `pixel-judge.ts`, `smoke.ts`, `cut-off.ts`, and `press/`.

`ui-laws` checks each app root’s `index.html` (set `roots` in a monorepo) for `<html translate="no">` and `<meta name="google" content="notranslate">` in the head. Use `<!-- allow-translate: public multilingual site -->` to opt out. Set `"allow": {"PROTECT_APP_PAGE": 0}` or use the current count to turn warnings into a limit.

## Route contracts

Run `node bin/siso.ts verify-routes --url http://127.0.0.1:3000 --config routes.json --json` against a local test server.

```json
{"routes":[{"path":"/ready","status":200,"headers":{"Cache-Control":"no-store"}},{"path":"/account","status":401}]}
```

Each GET must return the declared status and optional exact response header values. Redirects are checked in place. Exit 0 means all routes passed, 1 means a request or expectation failed, and 2 means the contract or origin was invalid.

## Door tester (`packages/ui-verify/bin/siso-door-tester.ts`)

Tests an app's HTTP doors against missing/spoiled sign-in, cross-actor record access (IDOR) with canary leak scanning,
privilege escalation and client-supplied role spoofing (headers, query, body), form-before-role ordering, SQL/path/XSS/CRLF
injection, prototype pollution, malformed JSON, Host-header reflection, and oversize bodies — naming the exact request for
every fault.

- **Throwaway copy required:** for every protected route and record, the runner sends the hostile/stranger probes first and
  then sends the allowed actor/owner's same valid schema-built request afterward. A `404` counts as "record hidden" only
  when the owner's same request on that record succeeds (`2xx`) afterward; otherwise the route/record is reported
  `NOT_MEASURED` and the run cannot be `CLEAN`. Because the allowed/owner request mutates or consumes real state (create,
  cancel, pay, close, archive, delete), **always point `door-tester` at a throwaway copy** (fresh local database and state),
  never at shared or live data.
- **Loopback only:** `assertLoopbackOrigin` (`dev-fuzz-guard.ts`) refuses every non-loopback host (including `dev.*` and
  external hosts) before opening a socket.
- **CLI:** `node packages/ui-verify/bin/siso-door-tester.ts --config <spec.json> [--origin http://127.0.0.1:<port>] [--run-timeout-ms 60000] [--json]`
  (or `node bin/siso.ts door-tester ...`).

## Every screen a role is offered (`role-walk`)

Signs in as each role, opens every link on its menu, and opens the screens it must not have. Every visit is a fresh browser that only reads.

```sh
node packages/ui-verify/bin/siso-walks.ts role-walk --url http://127.0.0.1:3000 --manifest roles.json [--json]
```

```json
{
  "home": "/",
  "menu": "nav a[href]",
  "denied": "^Ask the owner for access$",
  "roles": [
    { "name": "owner", "cookieFile": "owner.cookies", "offered": ["/reports"] },
    { "name": "cook", "cookieFile": "cook.cookies", "blocked": ["/reports", "/settings/pay"] },
    { "name": "visitor", "blocked": ["/reports"] }
  ]
}
```

- A cookie file is mode 0600, one `name=value` a line, found from the manifest's folder. Never commit one. In code a role may sign in by
  itself with `signIn(page, base)`.
- An offered screen fails on 4xx, 5xx, a sign-in form, a trip back to the start, a heading that refuses, an uncaught error, an empty page,
  one that never stops loading, or data refused behind it. Write `denied` if your app says no in other words.
- A blocked screen passes on 401, 403, 404, a sign-in, another address, or a heading that refuses. Breaking is not refusing.
- A blocked address that no other role can open is a finding, because a misspelt one is "blocked" for everybody. So is a role without a
  menu, because after a session runs out everything is blocked.

## Fields that stay put (`form-walk`)

```sh
node packages/ui-verify/bin/siso-walks.ts form-walk --url http://127.0.0.1:3000/orders/new [<page>...] [--cookie-file me.cookies] [--json]
```

Types into every field with real keys and looks after each: is the keyboard still there, is the text what was typed, does the next key go to
the end, is the field where it was? It waits half-way and at the end, when a late save or refresh would wipe it. A field that tidies what is
typed (`4,821`) is fine. It submits nothing, but what the page saves by itself while you type is saved, so it opens loopback and `dev.*`
only. Dates, choices and files are listed as left out.

Both exit 0 clean, 1 with findings, 2 when they could not run. In code: `walkRoles` and `walkForms`.

## Press Every Button (`press/`)

`packages/ui-verify/press/` walks every page of a loopback web app like a person: it opens each page cleanly, presses every safe pressable control to a configured depth (including controls inside newly opened menus and dialogs), resets to a clean state between presses, and reports every fault with the exact press path that triggered it.

### CLI call for an app (e.g. Agency OS `prove-screens`)

```sh
node packages/ui-verify/bin/run-press.ts \
  --url http://127.0.0.1:3000 \
  --pages /,/settings,/orders \
  --viewports desktop:1280x800,mobile:390x844 \
  --depth 3 \
  --per-page 40 \
  --block-words "Sign out,Pay for real,Delete workspace" \
  --json .out/press-report.json
```

Two-build comparison against a baseline server (using Bedrock's `pixel-diff.ts`):

```sh
node packages/ui-verify/bin/run-press.ts \
  --baseline http://127.0.0.1:3000 \
  --url http://127.0.0.1:3001 \
  --pages /,/settings \
  --accepted ui-press.accepted.json \
  --json .out/press-compare.json
```

### Programmatic call

```ts
import { pressAll, comparePress, analyzeUiImpact } from './packages/ui-verify/index.ts';

const report = await pressAll({
  url: 'http://127.0.0.1:3000',
  pages: ['/', '/settings'],
  viewports: [{ name: 'desktop', width: 1280, height: 800 }],
  limits: { depth: 3, perPage: 40, perGroup: 6, opened: 14, twins: 2 },
  blockPolicy: { blockedWords: ['Pay for real'], blockedRoles: [] },
});
```

### What it checks and enforces

- **Faults with exact replay paths**: uncaught errors, console errors, failed requests (HTTP >= 400 or network failures), no-op buttons, pop-ups that cannot be closed (Escape or close button), text/control cutoffs & horizontal overflow, blank pages, silent sign-in redirects, and pages where 0 controls were pressed despite interactive controls existing.
- **Honest coverage**: every page lists `foundCount`, `pressedCount`, and named `omitted` controls with explicit reasons (`limit:perPage`, `limit:perGroup`, `limit:twins`, `limit:opened`, `limit:depth`, `skipped:blocked`, `skipped:slice`).
- **Loopback-only safety**: enforces loopback origins through `dev-fuzz-guard.ts` before starting Chromium and blocks off-loopback sub-requests at the CDP Fetch layer.
- **UI impact**: `analyzeUiImpact` / `--impact-base <ref>` hashes UI inputs and selects affected pages, failing safe to every page when uncertain and marking any skipped page `not-measured` (never `passed`).
