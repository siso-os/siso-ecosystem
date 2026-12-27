# `packages/ui-verify`

Zero-dependency browser verification gates for loopback web apps: `chrome.ts`, `dev-fuzz-guard.ts`, `pixel-diff.ts` (Rust + bit-exact TS), `pixel-judge.ts`, `smoke.ts`, `cut-off.ts`, and `press/`.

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
