# `@siso/ecosystem/airtime` (`siso-air`)

Zero-dependency Wi-Fi bufferbloat governance, uncapped-by-default host hygiene, runaway-loop circuit breaking, shared git mirroring, and 0-quota GitHub ETag-304 API caching for multi-agent developer fleets.

## One-Command Install (macOS & Linux, Node 22+)

```bash
# Install from GitHub (sparse checkout of packages/airtime + packages/contract + bin/siso-air.ts)
bash <(gh api repos/siso-os/siso-ecosystem/contents/packages/airtime/install.sh --jq .content | base64 -d)

# Or install directly from a local checkout:
bash packages/airtime/install.sh --from .
```

This installs a zero-dependency runtime into `~/.local/share/siso-airtime` and exposes `~/.local/bin/siso-air`.

## Daily Commands

```bash
# 1-screen cockpit: Wi-Fi/router/WAN RTT, CAKE/AWDL status, governor, GitHub REST+GraphQL quota, watchdog
siso-air status

# 0-100 Infrastructure Efficiency X-Ray (orphan test DBs, runaway logs, CPU/RAM hogs, disk floor, GitHub burn, Wi-Fi)
siso-air audit

# Universal deterministic execution guard for ANY cron/timer/LaunchAgent (permanent-error circuit breaker + disk/quota/airtime gates)
siso-air guard my-sync --min-disk-gib 25 --min-gh-quota 500 --yield-on-air -- /path/to/script.sh

# Safely reap PPID=1 orphaned /tmp test PostgreSQL servers (dry-run by default; add --apply to execute)
siso-air reap --min-age-hours 12

# Controlled multi-flow loaded bufferbloat benchmark (Waveform grade + Apple RPM + air/line split)
siso-air bench --bytes 25000000 --reflector 8.8.8.8

# 0-quota GitHub REST GET (ETag / If-None-Match HTTP 304 cache — costs 0 rate-limit on unchanged responses)
siso-air gh-get "repos/owner/repo/actions/runners?per_page=100"

# Live GitHub REST/GraphQL quota, burn-rate projection & reserve gate (exits 1 if below reserve)
siso-air quota --require-remaining 500

# Idempotent host setup plan (uncapped awdl0-down + LEDBAT on macOS; full-line CAKE diffserv4 + siso-bulk.slice on Linux)
siso-air setup

# Adaptive dual-direction CAKE governor (single-spike fast backoff under heavy self-upload + Dad Mode auto-yield)
siso-air govern --apply --daemon --state ~/.local/state/siso-airtime/state.json

# Runaway-loop & congestion watchdog
siso-air watchdog --netlog ~/path/to/netlog.log

# Shared bare git mirror + partial clone (--filter=blob:none --reference-if-able)
siso-air mirror https://github.com/org/repo.git --clone-to /path/to/checkout

# Vetted catalog of 20 GitHub Wi-Fi/SQM/bufferbloat projects
siso-air catalog
```

## Library Exports (`@siso/ecosystem/airtime`)

- **Governor (`governor.core.ts`):** `stepGovernor`, `createGovernorState`, `computeDoubleHopLanCapKbps`, presets (`LAPTOP_UPLOAD_PRESET`, `LAPTOP_DOWNLOAD_PRESET`, `MINI_WIFI_DOWNLOAD_PRESET`). Includes gateway-vs-internet air/line split, House-Active Auto-Yield ("Dad Mode"), and single-spike heavy-load fast backoff.
- **GitHub Quota & Backoff (`quota.core.ts`):** `assessApiQuota`, `planDiskFloorBackoff`, `ghApiCached`, `probeGitHubQuota`.
- **Circuit Breaker & Watchdog (`breaker.core.ts`, `watchdog.core.ts`):** `recordBreakerEvent`, `checkAdmission`, `isBotBlockFingerprint`, `evaluateFleetHealth`, `runFleetWatchdog`.
- **Transfer & Git Coalescing (`delta-gate.core.ts`, `git-coalesce.core.ts`):** `planDeltaTransfer`, `fingerprintManifest`, `planGitFetch`, `buildMirrorClonePlan`, `syncGitMirror`.
- **Shaper Planning & Grading (`shaper-plan.core.ts`, `grade.core.ts`, `bench.ts`):** `buildLinuxShaperPlan`, `buildMacShaperPlan`, `gradeBufferbloat`, `judgeIncident`, `runBufferbloatBench`, `runHostDoctor`, `runFleetStatus`.
