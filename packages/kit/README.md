# The kit

`siso-kit` stamps a repo with Bedrock's checks, hooks and agent files, and keeps it in step with later versions. Run these
from the Bedrock root.

## Stamping a repo

```sh
node bin/siso-kit.ts init ../my-app --name my-app      # kit-owned files, kit.lock, MAP.md and gates.local.json
node bin/siso-kit.ts sync ../my-app --skills ui-hub     # one AGENTS.md line per kit skill; `skill` alone lists them
node bin/siso-kit.ts doctor ../my-app                   # every kit file byte-equal to its render, laws, gates at T3
node bin/siso-kit.ts verify ../my-app                   # typecheck, oxlint, doctor, then the tests
```

The kit owns `gates.config.json`; the repo owns `gates.local.json`, which is merged on top and may only add or
tighten (a key that would switch a check off is refused). The repo's map lives in its own `MAP.md`.

A product repo imports the library through package doors, never deep paths:

```ts
import { lintMigration, buildFrozenLedger, parseLockList } from '@siso/ecosystem/gates';
import { checkMatrix, pgRoleFindings, TempCluster, generateTypes } from '@siso/ecosystem/db';
import { replay, verifyPostCompaction } from '@siso/ecosystem/harness';
```

## Real people out of tests

`secret-scan` refuses a test that names a real person: in code, a comment or a data file, by name or by id. It is off until
`gates.local.json` names your list and your own salt:

```json
{ "secrets": { "realCreators": { "listFile": "locks/real-people.json", "salt": "my-app:" } } }
```

The list holds hashes, never names: `{ "hashes": ["<64 characters>"] }`. Text is read as runs of letters and digits in lower
case, so a name of two words is two hashes and a UUID is known by its first 8 digits. Leave out short and everyday words. To
make one hash, run this with your salt, type the word, then press Enter and Ctrl-D, so that it stays out of your shell history:

```sh
node -e 'const w = require("node:fs").readFileSync(0, "utf8").trim().toLowerCase(); console.log(require("node:crypto").createHash("sha256").update(process.argv[1] + w).digest("hex"))' my-app:
```

A finding (`secret/real-creator`) gives the file and line, not the name. A list that is missing, empty or malformed stops the
gate. Files under a `fixtures/` folder are not read. To switch it off, take `realCreators` out.

## Kit upgrades

```sh
node bin/siso-kit-sync-safe.ts ../my-app --kit .                                  # dry run: the exact diff and new rules, 0 bytes written
node bin/siso-kit-sync-safe.ts ../my-app --kit . --apply --verify-cmd "npm run verify" # on a PR branch; refused on main
node bin/siso-kit-sync-safe.ts check ../my-app --kit .                            # the baseline ratchet: a new hit is red
```

A rule the upgrade introduces (an optional `kit.rules.json` in the kit) has its existing hits recorded in
`.siso/sync-baseline.json`, which is committed and only shrinks. Every managed file is backed up first; a failed
verify restores each one byte for byte, and `recover` finishes a restore a crash interrupted. The stamped
`.gitignore` ignores `.siso/*` but keeps the baseline.

## Code that arrived from a release

A repo may keep a published release as source and change it: `blocks/`, laid by the release's own tool, with its own
list `blocks/RELEASE.json`. Nothing is configured. `doctor`, `verify` and `siso-gates` hold that list against the
releases in `packages/gates/generators.json` (`released`): a file as published is not judged again, a changed file is
judged by what the change adds (types too, with the release's settings), and any other file there is the repo's own.
Secrets, personal data and LIVE hosts are never forgiven. After an upgrade that merged an edit, keep the released text
in the repo: `node .agents/siso-kit.ts arrived . --from <the unpacked release>`, and commit `blocks/.base/`.
A new release needs its row in `generators.json`: the SHA-256 of its `RELEASE.json`, its `tsconfig.json` options and
the published example keys the secret scan hits.
What it does not see: a change that only alters what flows into a query or call the release already had, from outside
the function that holds it.

## Migrations

`migrations-forward` discovers every folder at or below a `migrations` directory, checks numbering, and lints each
file for previous-release safety (drops, renames, `SET NOT NULL`, blocking indexes, missing timeouts). Shipped
history can be frozen with `migrations.frozenLedger`: each file pinned by sha256 with the hits it shipped with, so
old files stay quiet while a new hit, or an edit to a shipped file, is red.

### What an upgrade finds in old code

A newer Bedrock may check something the last one did not. An upgrade cannot be blocked for that, and the finding must not be lost either,
so `kit auto-update` holds it on a list that only shrinks:

```sh
node .bedrock/bin/siso-kit.ts upgraded . --capture   # on the upgrade branch: writes gates.upgrade.json
node .bedrock/bin/siso-kit.ts upgraded . --lower     # any time later: drops what has been repaired
```

- An entry is the rule, the file and a hash of the line. Change the line and the finding is back.
- The list may grow only while `bedrockRef` in `kit.lock` differs from the trunk, and only for a file that is the same on both sides.
  Anything else is `upgrade-held/raised`. An entry whose finding is gone is `upgrade-held/lower` until it is taken out.
- Secrets, live hosts, money, sign-in, roles, migrations, the lockfile and every rule about switching checks off are never held.
- It covers `doctor` and `verify`. Findings of `siso-gates` run by itself, oxlint and the SQL gate still stop an upgrade.

### The SQL tools

The SQL gate needs `pgfence` and `squawk`. Where they are missing it installs the versions locked in `packages/db/sql-tools`, checked by
hash and without install scripts, into `~/.cache/siso-sql-tools`, and keeps them there. To do it ahead of time, such as in an image
without a network: `node .bedrock/bin/siso-kit.ts tools install`. `SISO_SQL_TOOLS=off` forbids it; the gate then stops with
the command to run. It never passes without them.

## The crucible

```sh
CRUCIBLE_REPO=/path/to/product npm run crucible
```

Runs the engine read-only on a real product checkout: each cold run inside its time budget, a second run from the
generated baseline green, a planted `SET NOT NULL` red, and the checkout's `git status` identical before and after.
The default preset (`test/crucible/preset.json`) holds only generic monorepo shapes; a product's own vocabulary goes
in a private preset passed with `CRUCIBLE_CONFIG`.

## Publishing

```sh
SISO_OSS_DENY_FILE=/private/deny.txt npm run oss-check
```

`siso-oss-check` scans the committed tree and every commit in history for secrets, personal paths, emails, large
files and a deny list of private names. The deny list is never in the repo: keep it with your private notes and pass
it by path.

## Release lifecycle gate

```sh
node bin/siso-kit.ts lifecycle --repo . --flags flags.json --forks SOURCES.json --now 2026-12-29 --json
```

`siso-kit lifecycle` (`packages/kit/release-lifecycle.ts`, `siso.release-lifecycle/1`) fails closed on stale or
undeclared feature flags, high-risk rollouts without a kill-switch, unpatched or stale forks lacking a recorded
`upstreamSha` / permissive SPDX license / patch rationale, and runtimes at or approaching End-of-Life without a
migration ticket. Exit `0` ALLOW, `1` BLOCK, `2` usage/input error.
