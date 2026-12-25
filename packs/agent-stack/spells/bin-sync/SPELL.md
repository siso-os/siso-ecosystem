---
name: bin-sync
school: cantrip
tier: T0-cantrip
description: Idempotently sync executable shims for canonical SISO bin scripts into ~/.local/bin without clobbering user binaries.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# bin-sync

Deterministic T0-cantrip that creates executable managed shims in `--target-dir` (default `~/.local/bin`) for `siso-agent-stack/bin/*` and optional `--extra-repo` trees while refusing to overwrite unmanaged user binaries.

## Cast

```sh
node bin/siso-bin-sync.ts --dry-run --prune-bak --json
node bin/siso-bin-sync.ts --apply --prune-bak --json
node bin/siso-bin-sync.ts --self-test
```

## Contract

- Exit 0: sync plan computed (`--dry-run`) or applied cleanly (`--apply`), preserving any unmanaged binaries.
- `--prune-bak` removes stale `.bak` files and dangling symlinks inside `--target-dir`.
- Repeated runs are idempotent (`pendingChanges: 0`).

## Counterspell

Run `node bin/siso-bin-sync.ts --self-test` to verify dry-run safety, dangling/bak pruning, unmanaged binary preservation, and idempotence.
