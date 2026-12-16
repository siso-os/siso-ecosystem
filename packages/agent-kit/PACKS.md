# Capability packs

A pack is a set of skills (plus the data they read) that gives an agent one capability. The first one is the UI
pack: the UI hub (`packages/ui` in `sisodias/siso`) as one skill, `skills/ui-hub/`.

## Verdict (13 Dec 2026): ship packs through the global tier; no client or slice tier yet

The question was whether packs need the client and slice tiers, which today are spec only (`corpus/AGENT-KIT-SPEC.json`)
with no source and no writer in `sync.ts`. They do not. A pack is a skill directory in this repo's `skills/`, and
`sync` already ships every file in a skill directory, pinned by sha256 in `agent-kit.lock`:

| Check (scratch git repos, real CLI, real `skills/`) | Result |
| --- | --- |
| Pack alone into a fresh repo: `diff`, `sync`, `doctor` | 16 files added (5 per harness + manifest), doctor PASS |
| `find.py` run from the consumer, no monorepo, no network | decided picks, bank by family, house rules all answer |
| Repo on the 2.11.36 kit, then sync with the pack landed in `skills/` | 15 added, 108 unchanged, 0 removed, doctor and route-check PASS |
| `rollback` after that upgrade | 15 removed, 1 restored, doctor PASS at 2.11.36 |
| Client already has its own `.claude/skills/ui-hub/` | preserved byte for byte (the kit writes only `global-*`) |
| The pack as its own `--source` on that repo | **108 removed**: one source owns the whole `global-` namespace |

Test 10 in `agent-kit.test.ts` pins all of this, including the last row.

What was killed: a separate pack source and a client tier for it. The pack reaches every kit repo, and that is right:
every consumer builds UI, and a skill costs only its description at turn 0 (the pack adds 277 of the 8,192-byte
budget).

## When a real tier is needed

Build one when a pack must reach some repos and not others, or a client needs its own version of a kit skill. The
last table row is the trap: today a second `--source` deletes the first. The minimum then is several sources merged
into one lock (a name collision is an error), not the full spec. The spec's lock (`scope`, `tiers`, `outputs`,
`receiptSha256`, `policySha256`) and the code's lock (`kitVersion`, `ref`, `layers`, `files`) stay different until
then. Reconciling them without a writer for the client and slice tiers would only add fields nothing reads.

## The UI pack

- `skills/ui-hub/SKILL.md`: when to use it and the order of preference (decided pick, then the curated bank by signal,
  then build), plus where the rest of the hub lives.
- `catalogue.json`: 15 house rules, 28 decided picks with install lines, 138 curated bank rows. Built by `build.py`
  from the monorepo at a named commit (`source.ref`). It holds no verbatim notes and no project targets; its free text
  is filtered with the hub's own private-name pattern. CI's oss-check deny list scans the shipped bytes too.
- `find.py`: stdlib search over it.

Refresh: `python3 -I skills/ui-hub/build.py --repo <sisodias/siso checkout>`, then repin `skill.json`.

## How a new agent gets it

- **A repo:** it already has it after the next kit release and `siso-agent-kit sync <repo> --source <kit> ...`. The
  skill lands as `.claude/skills/global-ui-hub/` (and `.codex`, `.agents`).
- **An agent home (`siso-agent-kit spawn <agent.json>`):** list the pack by its skill id and put the kit's `skills/`
  in `skillRoots`. Spawn links `.claude/skills/ui-hub` to it; test 10 runs `find.py` from the new home.

```json
{ "schema": "siso.agent-spawn/1", "skills": ["ui-hub"], "skillRoots": ["<kit checkout>/skills", "<skills hub>/registry/skills"] }
```

  A per-agent `skills.json` (siso-omarchy `siso-spawn`) should use the same entry: the bare id `ui-hub`, resolved
  against the kit's `skills/`. To pin a kit version, point `skillRoots` at an installed release rather than a checkout:
  `siso-agent-kit release ~/.local/share/siso/agent-kit/releases` packs the CLI, its packages, the templates and
  `skills/` at `<releases>/<sha>/` (immutable, every file pinned in `release.json`; `release-check` re-hashes it), so
  `<releases>/<sha>/skills` is a valid root and `<releases>/<sha>` a valid `sync --source`.
- **Hub skills that go with it** (`siso-ui`, `ui-bank`, `ui-pick`) stay in the skills hub; list them as hub entries
  when the agent does design work, not only UI builds.
