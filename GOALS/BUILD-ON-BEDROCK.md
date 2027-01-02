# Build on Bedrock

**This is the guide to Bedrock's shared code.** Bedrock as a whole is the search for the perfect form of software: read
[What Bedrock is](BEDROCK.md). Code is the part of the answer that a client product can run.

We build a package once and make it as hard to break as we can. Every client reuses it, and every client's improvements
go back into it. The next client starts from the better version, and so do the existing ones when they upgrade.

**The rule:** if a second client would need it, build or fix it in Bedrock, then bring it into the client. Never fix a
shared thing only in the client.

## The three layers

| Layer | What lives here | Role in `ECOSYSTEM.json` |
|---|---|---|
| Foundation | What any software needs: money, permissions, data, deploys, tests, agent tools | `core` (this repo) |
| Business packs | What many businesses need: ledger, approvals, inbox, booking, invoices, industry starters | `pack` |
| Client | Only what makes this client different: brand, data, rules, their own workflow | `client` |

Code moves up a layer when a second client needs it. Client data, names and secrets never move up.

## What you can reuse today

`<client>` is a path to the client's repo. The commands on this page were run on 22 Dec 2026 against a trial client,
except the final `--apply`.

| You need | Use | How the client gets it |
|---|---|---|
| A new client product | `bin/siso-new.ts` with a pack from `packs/business-starter/packs/industries` | Generated into its own repo |
| Tables, access rules and typed handlers | `packages/edg`, compiled from one `graph.edg.json` | Generated into its own repo |
| Quality checks, agent rules, CI | `bin/siso-kit.ts` | Stamped in, pinned by `kit.lock` |
| Regression runner, anti-fake checks, parity ledger, database role guard | `bin/siso.ts adopt` | Copied in, pinned by `.upstream-graft.json` |
| Approvals: one person proposes, another approves exactly that, it happens once | `bin/siso.ts adopt --add approvals` | Copied to `packages/approvals` with its database tables, pinned by `.upstream-graft.json` |
| A form, booking or payment that is sent twice happens once | `bin/siso.ts adopt --add do-once` | Copied to `packages/do-once` with its SQLite store, pinned by `.upstream-graft.json`. The Postgres store is in `packages/db`, from a checkout |
| Hear when something fails for a real visitor | `bin/siso.ts adopt --add hear-users` | Copied to `packages/hear-users`, pinned by `.upstream-graft.json` |
| See which pages people open and which buttons they press | `bin/siso.ts adopt --add usage-recorder` | Copied to `packages/usage-recorder` with its one table, pinned by `.upstream-graft.json` |
| Rules for a ledger and permissions | `bin/siso.ts adopt --add business-core` | Copied to `packages/business-core`, pinned by `.upstream-graft.json` |
| The data model, read exactly as the compiler reads it | `bin/siso.ts adopt --add edg-spec` | Copied to `packages/edg`, pinned by `.upstream-graft.json`; each release that changes the reader brings it along |
| Money, parsing, retries, safe logging | `packages/contract` | **Not yet:** import from a checkout only |
| Postgres test cluster, migration safety, query types | `packages/db` | Development only, from a checkout |
| Signed pull deploys with rollback | `packages/deploy` | From a checkout |
| Business screens | The separate `siso-os/siso-ui-bank` repo | Compiled from small spec files |
| A whole app for a business: customers, bookings, stock, money, staff, chat, docs | SISO's Business OS, a separate kit that stands on `approvals` and `do-once` | On our machines: `siso uihub os new <folder>`. Generated into its own repo; `siso online <folder>` puts it on the internet |

Approvals live in the client's own Postgres or SQLite, and the database itself refuses a broken rule, whoever writes to
it. The ledger and permissions are rules with no storage: the client saves the results in its own database. The outbox
in the same file keeps everything in memory. It shows the correct behaviour, but a live client needs one that
writes to Postgres.

Rules to follow when you use them:

- Give `validateRoles` the list of every permission your app checks. A misspelt "deny" is then an error, not a hole.
- Build the approval's `ask` from what is about to happen, not from what was stored, and `start` it right before you act.
  If anything changed since the person read it, `start` refuses.
- When the act leaves your database (a payment, a post, an email), commit `start` first, act, then `finish`. A crash in
  between leaves it `started`: check whether it happened before anyone tries again. It is never repeated by itself.
- `hear-users` collects something new from visitors. Say so on the site's privacy page first, then turn it on by naming that
  page. An agent may read its report, which holds nothing a visitor wrote. The `visitor_words` column is for people only.
- Never start a `commit` inside another `commit`. It is refused, because one of the two would be lost.

`node bin/siso.ts store search <word>` searches the catalog of business blocks. Read each block's `status` before you
promise it: `built` has code, `partial` has some, `net-new` is only a plan.

## Start a new client

```sh
node bin/siso-new.ts <name> --pack universal-starter --out-dir <client>   # makes the repo and its first commit
(cd <client> && node --test)                                             # the client's own first tests
node bin/siso-kit.ts doctor <client>                                     # the kit files and checks are intact
```

1. Fill in `DISCOVERY-INTAKE.json` with the client.
2. Describe their business in `edg/graph.edg.json`. Never edit `edg/out/*` by hand.
3. Recompile: `node packages/edg/bin/edg-compile.ts <client>/edg/graph.edg.json --out <client>/edg/out`.
4. Add a block with `node bin/siso.ts store hire <block> --mode twin`. It prints an entry for `modules.json`. It does
   not install code, and `twin` means a stand-in, not the live service.

Industry packs today: `universal-starter`, `cafe-ops`, `clinic-ops`, `law-firm-ops`, `retail-pos-ops`.

## Use it in a product that already exists

```sh
node bin/siso.ts adopt --scan <client>              # read-only: what would help
node bin/siso.ts adopt --add <module> <client>      # copy one module in, with its hash
node bin/siso.ts adopt --upgrade <client> --pr      # later: open a pull request with the newer version, merged and tested
node bin/siso.ts adopt --offer <client>             # bring the client's own edits back into this checkout
node bin/siso-kit.ts init <client> --name <name>    # add the full kit
```

Copied code runs without Bedrock on the server. That matters: a live product must not depend on this checkout.

`--add` copies the module's test as well and prints a `ciHook`: the command that runs it. Put that line in the client's
CI. It fails if the test file is ever deleted.

- `adopt --add` never replaces a file the client wrote. It names the file and stops, unless you pass `--force`.
- `adopt --upgrade` merges what changed here with what the client changed. Where both changed the same lines it leaves
  the module alone; with `--pr` it opens a draft with both versions marked, for a person to settle.
- The modules use `import`. A client whose `package.json` says `"type": "commonjs"` sees the `ciHook` fail, so change
  that setting first.

The kit keeps an `AGENTS.md` the client already has: its text stays on top and theirs to edit, and the kit adds one marked
section below it. Only that section is held to the byte.

### Files another generator laid

A client made by a generator carries hundreds of files nobody there wrote. The kit does not judge them as the client's own
code while their bytes match the generator's list. `doctor` says in one line how many findings that left out, and whose they are.

- One changed byte puts every rule back on that file. Security, secrets, live hosts, personal data and files too large for
  git are checked in every file, always. So is a listed file that is reached through a link.
- `init` pins the list it finds, by SHA-256, in `kit.lock`. While the list differs from the pin, `doctor` and `verify` are red
  and say that nobody has proven it.
- After the generator updated the client, pin its new list. The command makes a fresh copy with that generator and refuses a
  list with any entry the copy does not have:

```sh
node .agents/siso-kit.ts laid . --generator <the generator's own folder>
```

- A new generator is one row in `packages/gates/generators.json`: the name of its list, the names of the fields, and how to run it.
- Read `packages/gates/laid.ts` before you trust it further. Someone who edits both the list and the pin by hand gets past
  `doctor`. What gives them away is the changed `kit.lock` in the pull request, and that `laid` refuses their list.

## Keep an old bug from coming back

`SCARS.json` lists the bugs a product has had, each with the test that guards it. Give each row the bug itself, as one exact edit:

```json
"plant": { "file": "src/pay.ts", "search": "  if (paid) return 0;\n", "replace": "" }
```

```sh
node .agents/siso-kit.ts old-bugs . --only PAY-007    # in the client's repo, right after writing the row
npm run verify                                        # does it from then on: every row in CI, the ones you touched at your desk
npm run check:fast                                    # runs no test: names a row with no bug, one whose line moved, one that is gone
```

It puts each bug back in a throwaway copy and runs its guard. `MISSED` means the guard stayed green with its own bug in the
code, so it guards nothing. `BROKEN` means nothing was proved: the edit only crashed the code, or the search text is no longer
found because the code moved (aim it at the line that holds the bug shut now).

A row without its bug is refused too, so write one only for a mistake that code and a test can show.

A repo with a long older list, or several lists, calls the check directly:

```sh
node packages/scar-promote/vaccines/bin/siso-scar-guards.ts --replant --repo <client>                                 # every night: all of them
node packages/scar-promote/vaccines/bin/siso-scar-guards.ts --replant --repo <client> --base origin/main --touched    # on a pull request
```

With `--base`, only a new row must bring its bug, and no row may lose it. When a bug can no longer happen, remove its row
and say why in the ledger: `"retired": { "<id>": "<why>" }`. `verify` refuses a row, or a whole list, that went without one.

`--touched` follows what a guard imports, not what a program it starts loads, so run all of them before a release. Where guards
import most of the repo, add `--direct`: only a change to the row, its planted file or its guard counts.

## Send an improvement back

This is what makes Bedrock better with each client. Do it in the same week as the client fix.

1. **Spot it.** The client fixed or built something a second client would need.
2. **Strip it.** Remove every client name, id and rule. What differs between clients becomes a parameter.
3. **Bring it.** `adopt --offer <client>` merges the client's edits to a copied module into this checkout.
4. **Prove it.** Add the bug that prompted it as a failing test, then the fix that makes it pass.
5. **Check it.** A lint rule goes through `node bin/siso-promote-gate.ts <dir>`. Ordinary code goes through a pull
   request here, with `npm run verify` and `npm test` green.
6. **Release it.** Ship it in a tagged version, with one line on what clients gain.
7. **Spread it.** `adopt --upgrade <client> --pr` opens the pull request in each client. For the kit's own files,
   `node bin/siso-kit-sync-safe.ts <client> --kit .` shows the change first. Add `--apply --verify-cmd "npm run verify"`
   to apply it. A failed check puts every file back.
8. **Delete the copy.** Replace the client's own version with the shared one. Until then there are two versions to fix.

## What "perfect" means here

No one can promise code with no bugs. We can promise that a known mistake is not repeated. A package is Bedrock grade
when all of these are true:

- It does one job behind one door (`index.ts`), with no client's name in it.
- Bad input is refused at the edge: no floating-point money, no unchecked JSON, no role-name checks.
- It has been broken on purpose, and its tests noticed every time.
- It has run against the real thing it talks to, such as a real Postgres, not only a fake.
- It can be upgraded and rolled back without hand edits.
- At least two client products run it in production.

The last line matters most. A package no client runs is a draft, however clean it looks.

## What is missing

1. **Part of the foundation cannot travel yet.** Installing this repo as a package fails: Node refuses to run `.ts` files
   inside `node_modules`, so a product takes a pinned copy with `adopt`. Approvals, the ledger and permissions travel that
   way. Money and retries do not yet, and the outbox and ledger need a Postgres version, as approvals now have.
2. **No block has a client.** In `corpus/store/starter-25-blocks.json`, 8 of 25 blocks are `built`, 3 `partial` and 14
   `net-new`, and every `adoptedHousesCount` is 0.
3. **There is no gate for shared code.** `siso-promote-gate` admits lint rules only.
4. **Parts sit in several repos.** The foundation, screens and business blocks do not share one money type.
5. **Someone has to start an upgrade.** `adopt --upgrade --pr` opens the pull request, but nothing runs it for every
   client when Bedrock releases.

## How we know it is working

| Measure | On 22 Dec 2026 | Goal |
|---|---|---|
| Built blocks running in at least two clients | 0 of 8 | 8 of 8 |
| Foundation packages a live product can take with one command | 3: permissions, ledger, approvals | Money and the outbox too |
| Improvements sent back per client each month | Not counted | At least one |
| Clients on the latest version within a week of release | Not counted | All |
| A mistake fixed in one client that later hits another | Not counted | 0 |

## Checks you can run on a client's app

Each takes the app's folders as settings. A check that saw nothing says NOT MEASURED, not pass.

- What production loads and what can be deleted:
  `node bin/siso.ts connected-check --census --repo DIR --config FILE`
  ([settings](../packages/code-grader/README.md)).
- Every screen call has a route on the server (reads source, sends nothing):
  `node bin/siso.ts screen-calls --repo DIR --config FILE`
  Settings, under `routeWire`:
  `{ "clientRoots": ["src"], "serverRoots": ["src/server"], "manifests": [], "ignorePrefixes": [], "helpers": { "get": "GET" },`
  `"clientPrefixes": ["/api"], "routeVariables": ["path"], "routeMatchers": ["is"] }`
- The UI laws and dead CSS (raw colours, float money, bare fetch, switched-off types, unsafe retry keys and more):
  `node bin/siso.ts ui-laws --repo DIR --config FILE`
  Settings are listed at the top of [the command](../packages/ui-verify/bin/run-ui-laws.ts); `allow` keeps today's counts as a ceiling.
- The screen rules on a running app (contrast, sideways scroll, 44px taps, covered controls, broken images, console errors, blank pages):
  `node bin/siso.ts screen-rules --url URL --routes /,/a --shots DIR`
  `--json` output saved to a file and passed back as `--baseline` makes only new or worse findings fail.
- No screenshot becomes the approved one without a name and a reason, and a blank one never does:
  `node bin/siso.ts screen-bless approve --dir DIR --ledger FILE --by NAME --why TEXT`, then `check` with the same folder and ledger.
- All of a project's checks on one board, each under its own time limit; one that saw nothing is NOT MEASURED, never green:
  `node bin/siso.ts health-board --config FILE --repo DIR --html FILE`
  Settings are listed at the top of [the command](../packages/truth/bin/siso-health-board.ts).
  Bedrock's own board (every check but the tests, which the merge queue runs): `--config packages/truth/bedrock-health.json`.
