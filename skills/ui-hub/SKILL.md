---
name: ui-hub
description: Use before building any UI (screen, page, component, dashboard). Gives the SISO UI hub offline - the 15 house rules, the decided pick per category with its install line, and the 138-row curated component bank ranked by signal - from a pinned catalogue.json, no monorepo needed.
reviewBy: 2027-03-01
---

# ui-hub: the SISO UI hub, offline

The UI hub lives in `sisodias/siso-ui-bank` (site ui.sisolabs.space). This skill is its agent pack: a pinned,
public-safe index in `catalogue.json` beside this file, so an agent in any repo can pick components without the
monorepo, a network call or an API key.

## The rule

Every component comes from the catalogue: take before you build (rule 0011). Order of preference:

1. The **decided pick** for the category (`--decided`). It has an install line; use it.
2. The **curated bank**, best signal first: `star` and `love` outrank `good`; `maybe` and `meh` are weak.
3. Nothing fits: build it, and say so in the PR.

Mark each component file with a line `// uihub: <id>` (the `pick` or the bank `id`), so `uihub check` can trace it.
Adapt to the project's tokens; never paste a component unchanged.

## Use it

The folder name depends on the harness: Agent Kit installs it as `global-ui-hub` under `.claude/skills/`,
`.codex/skills/` or `.agents/skills/`.

```bash
U=$(ls -d .claude/skills/global-ui-hub .agents/skills/global-ui-hub .codex/skills/global-ui-hub 2>/dev/null | head -1)
python3 -I "$U/find.py" --rules                 # the 15 house rules
python3 -I "$U/find.py" --decided               # category -> pick -> install line
python3 -I "$U/find.py" notification            # decided picks first, then bank rows by signal
python3 -I "$U/find.py" --type chart            # every bank row of one family (chart, card, nav, auth, ai, ...)
python3 -I "$U/find.py" sign-in --json          # rows as JSON
```

Search words match the category, type, id and URL. Search by what the thing is (`sign-in`, `chart`, `toast`), not
by the project it is for: project targets are not in the pack.

## What is not in the pack, and where it is

The pack is public-safe by construction: `build.py` keeps an allowlist of fields (no verbatim notes, no project
targets), drops text that matches the hub's own private-name pattern, and refuses to write if one survives. For the
rest, use the hub itself (`siso-ui`, `ui-bank`, `ui-pick` in the skills hub):

- The note on each pick and the private build: ui.sisolabs.space signed in, or `uihub show <id>` in a monorepo checkout.
- Shells, patterns and the page kit: `hub.py kit` (skill `siso-ui`).
- Ranking against a described need with a model: `ui-pick` (needs an OpenRouter key).
- Rendered-page checks: `uihub check <url>` or `hub.py check`.

## Refresh (maintainers)

`catalogue.json` is generated. In a siso-ecosystem checkout, pointing at a `sisodias/siso` checkout:

```bash
python3 -I skills/ui-hub/build.py --repo "$SISO_UI_REPO" --ref origin/main   # rewrites catalogue.json, prints counts and the ref
```

Then refresh `skill.json` (`skillSha256` is the sha256 of SKILL.md) if SKILL.md changed, and ship through the kit's
normal release. The `source.ref` field in `catalogue.json` says which monorepo commit it was built from.
