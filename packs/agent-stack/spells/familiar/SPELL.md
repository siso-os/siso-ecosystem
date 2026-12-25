---
name: familiar
description: Run or audit Familiar v1, the T3-native autonomous codebase autopilot with real engineering probes, oracle monotonicity, cross-vendor judging, real PR shipping, and a real `<=10%` tithe.
school: meta-magic
tier: T1-ritual
reviewBy: 2027-03-14
disable-model-invocation: true
---

# familiar

Familiar v1 turns upstream T3 Code into a bounded, self-improving codebase operator. Every run obeys five hard invariants enforced in code rather than prose.

## Hard invariants

1. **Zero-token discovery first:** Sync GitHub PR outcomes, verify checkout freshness (`HEAD === origin/main`), pinned-lane cap (`<= 75%`, `>= 5%` reserve), WIP cap (`<= 3` open PRs), and headroom before any LLM turn. Probe real failing `verifyCmds`, open GitHub `familiar` issues, `.siso/control-objectives.json`, and `.beads/issues.jsonl`; quiet-settle at `$0` if nothing clears Expected Merge Value.
2. **Oracle monotonicity:** Existing tests, evals, hooks, workflows, and `.familiar/policy.json` are immutable (`bwrap --ro-bind` + SHA-256 tripwire). New regression tests with real assertions and zero `.skip`/`.todo` are allowed and encouraged.
3. **Strict cross-vendor judging:** Author and read-only judge must belong to different vendor families (`claude`/`anthropic`, `codex`/`openai`, `gemini`/`antigravity`/`google`).
4. **Real PR shipping and feedback loop:** Every approved run branches, commits without `--no-verify`, pushes without `--force`, opens a GitHub PR with a proof receipt via `ship-pr`, records real work spend, and syncs merged/closed outcomes back into the Beta-Bernoulli radar.
5. **Evidence-only tithe (`<= 10%` ceiling, default `5%` subtractive):** Wakes only on a `scar` or `>= 3` scalar echoes in `.siso/spell-observations.jsonl` (`depth === 0`), runs an isolated author + cross-vendor judge cycle, and ships a real tithe PR.

## Commands

```sh
node bin/siso-familiar.ts init <repo>
node bin/siso-familiar.ts preflight <repo> --json
node bin/siso-familiar.ts radar <repo> --json
node bin/siso-familiar.ts snapshot <repo> --out /tmp/oracle.json
node bin/siso-familiar.ts guard-check <repo> --snapshot /tmp/oracle.json --json
node bin/siso-familiar.ts ship-pr <worktree> --repo <repo> --run-id <id> --meta /tmp/meta.json --json
node bin/siso-familiar.ts sync-outcomes <repo> --json
node bin/siso-familiar.ts tithe-check <repo> --tokens 12000 --spell familiar --json
node bin/siso-familiar.ts install-workflow --repo <repo>
```

## T3 workflow control

```sh
t3 workflow start familiar --input '{"repo":"/abs/path","dryRun":true,"allowLocalHead":true}' --key dry-1
t3 workflow store set familiar/schedule-enabled true
t3 workflow store set familiar/tithe-enabled true
t3 workflow list --tag familiar
```
