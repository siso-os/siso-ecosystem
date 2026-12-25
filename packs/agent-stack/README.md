# SISO Agent Kit: the agent stack

**Make the agent good.** These are the instructions, skills and tools SISO gives its own coding agents, ready to put in your project.

[![The words "The agent stack we run every day". A command is typed, and four parts drop into their sockets on a machined board.](.github/assets/agent-kit.webp)](https://agents.sisolabs.space)

```sh
npx skills add siso-os/siso-agent-stack      # the skills, for whichever coding agent you use
```

- **Watch it in 24 seconds:** [we judged 156 tools for AI agents, and use 10](https://youtu.be/IfEiYZSIxVI).
- **See every tool we tried,** our pick for each job and why we passed on the rest: [agents.sisolabs.space](https://agents.sisolabs.space).
- **See how it fits** with everything else we make: [the big picture](https://www.sisolabs.space/ecosystem/).

<!-- siso-bigger:start siso-agent-stack. Written by bigger.py from bigger.json in SISO's platform repo. Edit it there, not here. -->
## The bigger picture

<a href="https://www.sisolabs.space/ecosystem/zoom/#siso-agent-stack"><picture><source media="(max-width: 600px)" srcset="https://www.sisolabs.space/ecosystem/zoom/siso-agent-stack-phone.svg"><img src="https://www.sisolabs.space/ecosystem/zoom/siso-agent-stack.svg" width="820" alt="A slow zoom out from Agent stack, to the part of SISO it belongs to, to all seven parts, to every kind of business."></picture></a>

Agents are going to run a lot of the world's businesses. They'll need software that's right, tools they can trust, and somewhere to look things up. We build those parts, in the open where we can, and each one makes the others better. The aim: any business says how it works, and gets a system of its own.

| | Agent stack |
|---|---|
| **Where it fits** | One of seven tools in Agent Kit, which makes the agents good. |
| **Today** | The instructions, skills and tools our own agents use, put into your project with one command. |
| **At 100 times the size** | Every agent, on every project, starts with what all the others have learned. |
| **The impossible job** | Agents that get better at the job by themselves, and share it with every other agent the same day. |

The last two rows are where we're heading, not what it does yet. [See how all the parts fit together](https://www.sisolabs.space/ecosystem/).
<!-- siso-bigger:end -->

## Put the whole stack in a project

An install copies one boot file, twenty-one skills and ten reference guides into a directory
you choose. The project's own instructions can then point agents to `AGENTS.stack.md`.
You can read the guides in this repository or run `npm run check` without installing anything.

The project installer leaves your global agent configuration alone. It does not provision machines,
create accounts or launch agents. The presentation tool and client handover tool run from
this source checkout and stay out of the installed copy. Use Node 22.18 or newer.

<!-- siso-systems:start agent-stack. Written by systems.py from systems.json in SISO's platform repo. Edit it there, not here. -->
## Where this fits

SISO builds business software, with agents doing the work. **Agent stack answers one question for all of it: how does a project get our agent instructions and tools?**
[The map of our systems](https://github.com/siso-os/siso-ecosystem/blob/main/GOALS/SYSTEMS.md) shows the others.

**Ask it:** `node bin/siso-install.ts --check`.

| Next to it | What Agent stack gives or gets | Today |
|---|---|---|
| [Bedrock](https://github.com/siso-os/siso-ecosystem) | Gets: answers an agent can look up while it works | joined |
| [Agent Kit](https://github.com/siso-os/siso-ecosystem/blob/main/GOALS/AGENT-KIT.md) | Gives: a way into other projects | by hand |

Learned something here that belongs in another system? Put it there too: [where a lesson goes](https://github.com/siso-os/siso-ecosystem/blob/main/GOALS/AGENT-KIT.md#where-a-lesson-goes).
<!-- siso-systems:end -->

## Check or install the guides

```sh
node bin/siso-install.ts --check
node bin/siso-install.ts --target /path/to/project --dry-run
node bin/siso-install.ts --target /path/to/project
```

The check compares the two guide lists with the filesystem, validates each guide and
checks its command references. A dry run lists planned changes without writing them.
The install checks first and stops on a conflict. Review local edits before using
`--force`. Use `--mode symlink` only for a local copy that should follow the source.

New copies keep a SHA-256 inventory in `siso-install-receipt.json`. Existing copies
continue using their original receipt. If both names exist, compare the inventories
and keep the one matching your installation before trying the upgrade again.

### Upgrade and retire old guides

Preview an upgrade with `node bin/siso-install.ts --target /path/to/project --dry-run`.
A `remove` action retires an unchanged managed copy or its exact installed link when a guide
leaves the source. Directories stay in place. If the retired guide has been edited or replaced,
the entire upgrade stops even with `--force`. Save your version separately and resolve the
blocked path before running the installer again.

The installer rechecks its plan before applying changes and publishes the receipt last.
If a write fails it attempts to restore the previous files. When a concurrent change prevents
restoration, it reports the retained backup directory. Avoid concurrent installs to one target.

## Owner continuation across projects

The project boot file routes to the owner guide and has a fallback for portable installs.
Change the decision rule in [one file](profiles/owner-continuation/SKILL.md). The personal
profile block is a stable pointer. Updating the guide leaves those instructions untouched.

The opt-in owner installer and its sync wrapper were retired: `siso-stack install` is the one writer of
seat instruction files. The guide stays readable and the [evidence helper](profiles/owner-continuation/EVIDENCE.md)
is read-only. This guide can change the next action during a turn. A finished session still needs a real return
event to resume.

For evidence checks, `cases` now requires the independent receiver digest for a
successful default exit. Existing coverage-only diagnostics must pass `--coverage-only`.
A missing return path is visible immediately for a waiting case. Agents still need
to check the current event source. See the [evidence contract](profiles/owner-continuation/EVIDENCE.md).

## Use personal guides and Agent Kit in one project

Use a separate install directory when your personal catalog already has names such as
`correct`. Set `PROJECT`, `STACK` and `KIT` to the project, this checkout and
`siso-ecosystem`. One command installs the portable guides, adds a marker-bounded
pointer to `AGENTS.md`, runs `siso-kit` (`init` or `sync`) and verifies with `doctor`:

```sh
node "$STACK/bin/siso-adopt.ts" --target "$PROJECT" --kit "$KIT" --dry-run
node "$STACK/bin/siso-adopt.ts" --target "$PROJECT" --kit "$KIT"
node "$STACK/bin/siso-adopt.ts" --target "$PROJECT" --kit "$KIT" --check
```

Omit `--kit "$KIT"` for portable guides and the `AGENTS.md` pointer only; add `--json`
or `--mode symlink` as needed. Re-runs are idempotent and preserve text outside
`<!-- siso-agent-stack:start/end -->` (and refuse to edit a wholly `siso-kit`-owned
`AGENTS.md`). Keep `.siso/portable` with `siso-kit` (`doctor` flags unowned files in
`.agents/` as `kit/unowned-plane-file`). Manual equivalent (Bedrock 3.0.0 moved project
stamping from `siso-agent-kit.ts` to `siso-kit.ts`):

```sh
node "$STACK/bin/siso-install.ts" --target "$PROJECT/.siso/portable"
# Add the pointer block to AGENTS.md first so kit.lock records guide: "own".
node "$KIT/bin/siso-kit.ts" init "$PROJECT" --name my-project   # or: sync "$PROJECT"
node "$STACK/bin/siso-install.ts" --check --root "$PROJECT/.siso/portable"
node "$KIT/bin/siso-kit.ts" doctor "$PROJECT"
```

```md
<!-- siso-agent-stack:start -->
Use the project guides at `.siso/portable/AGENTS.stack.md` for project-specific workflows.
<!-- siso-agent-stack:end -->
```

Resolve guides from `.siso/portable/` (e.g. `.siso/portable/skills/correct/SKILL.md`).
On a standalone project without `siso-kit`, `--install-dir .agents` puts all twenty-one
skills in Codex's catalog; check for personal-name overlap first.

## Where to start

- [Project instructions](AGENTS.stack.md) list the twenty-one skills in under 2,048 bytes.
- [Bedrock Hub](skills/bedrock-hub/SKILL.md) is the one default route. Its ten reference
  guides and the remaining twenty skills are opt-in.
- `clients/<acme|siso>/brand.json` contains the colors, typography and audience for a deck.
  The renderer checks contrast, design constraints and privacy before writing anything.

## Spells 2.0

A spell is one canonical file pair, `spells/<id>/SPELL.md` plus `spells/<id>/spell.json` (`siso.spell/1`).
`bin/siso-spell.ts` verifies the pair and projects `SPELL.md` into each runtime as a **zero-copy symlink**
named `SKILL.md`, so Claude and Codex read the same bytes and nothing can drift. `spells/spellbook.json`
(`siso.spellbook/1`) lists the active set, at most 7. The existing `skills/` and `packets/` are unchanged.

| Spell | School / tier | Use |
|---|---|---|
| `superintelligence` | meta-magic / T2-high | First-principles kernel with on-demand realm lookup |
| `spell-evolve` | meta-magic / T1-ritual | Async steward that folds observations back into spells under a 120-line ratchet |
| `siso-poteto-mode` | transmutation / T2-high | One defect, reproduced red, fixed, proven on a real artifact tier |

```sh
node bin/siso-spell.ts verify .                       # seal, size, reviewBy, fuses, command block, anti-hype scan
node bin/siso-spell.ts compile <project> --source . --dry-run
node bin/siso-spell.ts compile <project> --source .   # .claude/skills/<id>/SKILL.md and .agents/skills/<id>/SKILL.md -> spells/<id>/SPELL.md
node bin/siso-spell.ts compile <project> --source . --check   # exit 1 on drift
node bin/siso-spell.ts observe --spell <id> --kind scar --evidence "<cmd or log>" --delta "<one line>" [--exit-code 1]
node bin/siso-spell.ts echo --spell <id> --kind scar --evidence "<cmd or log>" --delta "<one line>" --exit-code 1   # evidence-only steward echo; refuses prose without a scalar proof
node bin/siso-spell.ts steward-check <id> --json [--record-wake]   # { wake, reason, count, echoes, hasScar }
node bin/siso-spell.ts compile <home> --source . --grimoire live-core --targets claude,codex,codexHome,gemini
node bin/siso-spell.ts coalesce                       # pending observations grouped per spell
node bin/siso-spell.ts seal <id>                      # rewrite spellSha256 after a reviewed SPELL.md edit
```

Rules that `verify` enforces: kebab-case `id` equal to its folder; `SPELL.md` at most 120 lines and sealed by the
SHA-256 in `spell.json`; `reviewBy` a real date, not expired and at most 90 days out; `invocation.maxActivePeers` in
1..7; `evolution.recursionDepthLimit` exactly 0; one executable `sh`/`node` block; no `!` or marketing words in prose.
`compile` writes `.siso/grimoire-<source-slug>.lock.json` (digests only, no timestamps; `--lock-name <slug>` renames it, `--legacy-lock` keeps the old single `.siso/grimoire.lock.json`) so two repos compiled into one home never retire each other's links. Targets: `claude`, `codex` (default), plus opt-in `codexHome` (`.codex/skills`) and `gemini` (`.gemini/config/skills`). A `<runtime>/<id>` folder that is already a directory symlink is reported as a conflict and never written through, never overwrites a real file, and retires
only links it created. Exit codes: 0 clean, 1 findings, 2 usage. Observations append to `.siso/spell-observations.jsonl`.

## Render a deck

```sh
node bin/siso-showcase.ts showcase/examples/acme-v3-stack.json --brand acme \
  --creator-hashes <acme-checkout>/ops/ci/real-creators.json
# -> out/acme-v3-stack/index.html     standalone page (light, dark, auto; no JS, no network)
# -> out/acme-v3-stack/fragment.html  one <section> with scoped CSS, for T3 html_render
show-page out/acme-v3-stack acme-v3-stack   # publish: privacy scan, Cloudflare Pages, URL after HTTP 200
```

Exit codes: 0 written, 1 bad brief/brand/usage, 2 refused by the leak scan (nothing written). The creator list is
read in place. You can also set `SISO_CREATOR_HASHES` to its path.

## Brief shape

`slug`, `eyebrow`, `title`, `dek`, `date`, `kpis` (exactly 4), `cards` (1-12, each with a `stat` that has a `before`
baseline, `unit` and `better: lower|higher`), optional `ranked`, `trend`, `phone` (`{ caption, card }` or
`{ caption, src: https }`), and `unchecked` (required: what you did not check).

## Test

```sh
node --test
```

## Test a client handover offline

The client supplies `roles.json`. Use `cockpit/roles.schema.json` and the synthetic example below.
Seat identifiers look like `seat-a1`. Keep names and emails out. Write budgets in integer cents.
The render command writes four files into the output directory.

```sh
node bin/siso-cockpit.ts render --roles examples/acme-roles.json --out rendered
node bin/siso-cockpit.ts exit-drill --roles examples/acme-roles.json --dir rendered
```

The offline drill checks the generated files for agency references and compares them
byte for byte with a new render. It returns 0 on success, 1 for bad input and 2 for a failed drill.
Clients keep a neutral generator identifier in their lock. O, S and R mean automatic edit
acceptance, approval required and read-only respectively.

## Earlier versions

The `cyto-install`, `cyto-showcase` and `cyto-cockpit` command names still work.
The installer retains an existing `cyto-install-receipt.json`. Both the old
`CYTO_CREATOR_HASHES` and current `SISO_CREATOR_HASHES` lists apply if supplied together.
Earlier cockpit locks are still checked against the original generator name. Existing
deck CSS selectors remain stable for embedded pages.

MIT licensed. See [LICENSE](LICENSE) for the original copyright notice.

### siso-spells-mcp

`bin/siso-spells-mcp.ts` is a zero-dependency stdio MCP server (JSON-RPC 2.0) with exactly two tools, so Turn 0 carries one small schema instead of one tool per spell.

| Tool | Input | Does |
| --- | --- | --- |
| `spell_query` | `{ domain: spells\|world\|pantheon\|gq\|corpus, query, kind?, limit? }` | Read-only search: sealed spells and grimoires, the world spellbook, Pantheon lookup or gaps (`query: "gaps"`), the God Questions atlas, the corpus |
| `spell_exec` | `{ action: cast\|echo\|steward_check\|gq_get, id, args? }` | `cast` returns the verified `SPELL.md` and manifest, `echo` appends a scalar-proof steward echo (prose is rejected), `steward_check` evaluates the wake gate, `gq_get` fetches one `GQ-`, `MGQ-` or `PGQ-` record |

No arbitrary shell: backends are fixed argv calls. Env: `SISO_SPELL_ROOTS` (default this repo, siso-ui-bank, siso-ecosystem), `SISO_WORLD_SPELLBOOK_DIR`, `SISO_GQ_ATLAS_DIR`, `SISO_BEDROCK_DIR`, `SISO_SPELLS_STATE_DIR` (default `./.siso`). A missing backend returns a tool error, not a crash.

<!-- siso-os:ask -->
---

Want this set up for your business? [Talk to us](https://www.sisolabs.space/book-demo/?for=software&from=siso-agent-stack)
<!-- /siso-os:ask -->
