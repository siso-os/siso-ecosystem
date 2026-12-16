---
name: agent-compute-ecosystem
description: Use before designing agent sandboxes, context compression, local MCP/LSP daemons, or compute pipelines. Offline index of SISO compute rails, 5 ecosystem multipliers, measured receipts, OSS license fences, and billing or archive traps.
reviewBy: 2027-03-01
---

# agent-compute-ecosystem: SISO agent compute architecture, offline

Pinned, public-safe offline index (`catalogue.json` + `find.py`) covering SISO compute rails, five compounding multipliers, measured Radar receipts, OSS license fences, billing/archive traps, and primary research provenance.

## Rules

1. **Match tier to workload.** Keep waiting agents as kilobyte CoW overlays (`just-bash`/`InMemoryFs`) and drop shells between batches. Run pure JS/TS in local `cloudflare/workerd` (`globalOutbound: null`), pure Python in `pydantic/monty`, and native builds or secrets in daemonless microVMs (`microsandbox`, `gondolin` host-side secret injection, `sandstorm`).
2. **Real oracles certify.** Isolates filter cheaply; real PostgreSQL rollback/clone isolation, vault holdouts, and explicit business policy decide truth.
3. **System-only promotion.** Never ad-hoc install on the laptop. Promote via `siso-ecosystem` Radar -> `siso-cap-box` receipt (`packages/radar/benchmarks.json`) -> `siso-omarchy` runtime/systemd sync or opt-in portable hooks in `sisodias/siso`.
4. **License fences and tombstones.** Keep `AGPL`, `GPL`, `BUSL`, `ELv2`, and `FSL` tools (`lightpanda`, `unkernel`, `rtk` engine, `context-mode`, `forgemax`) strictly `PROCESS`-only. Official TS7 (`tsgo`) stays adopted per `SOURCES.json#F19`; `oxc-project/tsrs` stays `RADAR` (collides with Cloudflare's `128 MiB` isolate ceiling). Never rebuild archived dead ends (`daytonaio/daytona`, `linux-please`, `stack-graphs`, `data-diff`, `freestyle`).
5. **Cloud billing cliffs.** Pool Cloudflare Dynamic Worker IDs (or run local `workerd`) and set Container sleep timeouts.

## Use offline

Installed as `global-agent-compute-ecosystem` under `.claude/skills/`, `.codex/skills/`, or `.agents/skills/` (or `agent-compute-ecosystem` in spawned homes).

```bash
P=$(ls -d .claude/skills/global-agent-compute-ecosystem .agents/skills/global-agent-compute-ecosystem .codex/skills/global-agent-compute-ecosystem .claude/skills/agent-compute-ecosystem skills/agent-compute-ecosystem 2>/dev/null | head -1)
python3 -I "$P/find.py" --rails
python3 -I "$P/find.py" --multipliers
python3 -I "$P/find.py" --receipts
python3 -I "$P/find.py" --fences
python3 -I "$P/find.py" --traps
python3 -I "$P/find.py" --recommend "python sandbox"
python3 -I "$P/find.py" workerd --json
```

## Repo checks & refresh

```bash
node bin/siso-kb.ts query workerd
node packages/radar/bin/siso-radar-bench.ts --check
python3 -I skills/agent-compute-ecosystem/build.py --check
```

Regenerate with `python3 -I skills/agent-compute-ecosystem/build.py`, repin `skillSha256` in `skill.json`, and run `node evals/verify-skills.ts`.
