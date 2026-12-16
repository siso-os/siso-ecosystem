# ADR-006 · Ideas Lounge CRDT Sync & Cheap-Rail vs Frontier-Rail Law

[PRIMARY: corpus/ABLATION-RAIL-SPLIT.json]

Adopted for fleet-wide SISO operations across `shaans-mac-mini` and `omarchy-laptop`. This decision codifies
(1) the lock-free CRDT vault for SISO Ideas Lounge (`siso.lounge/1`) and (2) the empirical split between
Cheap-Rail (`T0-cantrip`) deterministic verifiers and Frontier-Rail (`superintelligence`) reasoning.

## 1. Ideas Lounge CRDT Sync (`siso.lounge/1`)

- **One immutable file per entry:** Every agent writes atomic JSON to
  `_data/ideas-lounge/entries/<timestamp>-<agent>-<slug>-<rand4>.json` via temp-file `os.replace`, giving
  zero lock contention across concurrent writers on both hosts [PRIMARY: _data/ideas-lounge/README.md].
- **Cross-host CRDT set-union merge:** Because entry IDs include timestamp, agent, slug, and 4 random hex
  bytes, merging `shaans-mac-mini` and `omarchy-laptop` is a commutative, idempotent set union via `rsync -a`
  followed by a deterministic local index rebuild [PRIMARY: _data/ideas-lounge/README.md]:

```sh
rsync -a shaans-mac-mini:~/SISO_Workspace/_data/ideas-lounge/entries/ \
  ~/SISO_Workspace/_data/ideas-lounge/entries/
rsync -a ~/SISO_Workspace/_data/ideas-lounge/entries/ \
  shaans-mac-mini:~/SISO_Workspace/_data/ideas-lounge/entries/
siso-lounge rebuild --json
```

- **FTS5 index & latency envelope:** `siso-lounge rebuild` atomically swaps SQLite FTS5 (`lounge.sqlite`,
  `porter unicode61` tokenizer, BM25 ranking), flat `index.jsonl`, and `LOUNGE-SUMMARY.json`. Cold query
  latency stays `< 1 ms` [PRIMARY: _data/ideas-lounge/README.md]; full rebuild stays `< 25 ms` on small
  vaults (`<= 50` entries) [DERIVED: linear SQLite FTS5 bulk insert] and measured `69.07 ms` across `182`
  entries (`474,400` captured tokens) [MEASURED: _data/ideas-lounge/LOUNGE-SUMMARY.json].
- **Metadata hygiene:** Normalize `host` strictly to `omarchy-laptop` or `shaans-mac-mini` and require
  non-empty `evidence` on every `status: live` record
  [PRIMARY: _data/gold-mine-runs/meta-wave-2/META-B-GAPS-AND-FRONTIER-ABLATION.md].

## 2. Empirical Cheap-Rail vs Frontier-Rail Law

The 36-run Mac Mini blinded ablation (`claude-haiku-5-5`, 4 arms x 3 tasks x 3 replicates, `75 s` wall cap)
proved that injecting heavy frontier prose spells onto cheap-rail execution loops degrades pass rate and
inflates token spend [MEASURED: _data/world-spellbook/ablation-crucible/ABLATION-RESULTS-2026-12-14.md]:

| Arm (`claude-haiku-5-5`) | Passes | Pass Rate | Mean Tokens | Cost-of-Pass (tok/pass) | Timeouts | Grade |
|---|---:|---:|---:|---:|---:|---|
| `bare` | 6/9 | 66.7% | 105,156 | 157,734 | 0 | [MEASURED: ABLATION-RESULTS-2026-12-14.md] |
| `superintelligence` | 5/9 | 55.6% | 110,542 | 198,976 | 2 | [MEASURED: ABLATION-RESULTS-2026-12-14.md] |
| `siso-poteto-mode` | 4/9 | 44.4% | 118,480 | 266,579 | 3 | [MEASURED: ABLATION-RESULTS-2026-12-14.md] |
| `world-harvest` | 3/9 | 33.3% | 128,880 | 386,640 | 3 | [MEASURED: ABLATION-RESULTS-2026-12-14.md] |

Forensic audit of raw run logs established why cheap-rail prose ablation cannot judge frontier meta-spells
(measured in `_data/gold-mine-runs/meta-wave-2/META-B-GAPS-AND-FRONTIER-ABLATION.md`):

1. **Wrong model class:** `superintelligence` requires `preferredModelClass: frontier`, not `claude-haiku-5-5`.
2. **Task saturation:** `task-01-money-split` hit `12/12` (`100%` ceiling; `superintelligence` reduced tokens
   `22.8%` from `130,030` to `100,415`), `task-02-ui-craft` hit `0/12` (`0%` floor), and bare already hit `3/3`
   on `task-03-ledger-race` where all `8` timeouts occurred (both `superintelligence` timed-out runs passed
   `12/12` checks on disk before `SIGKILL`).
3. **Statistical power floor:** At `n = 3` per task (`p_min = 0.1000`) or `n = 9` pooled vs bare `6/9`
   (`p_min = 0.2059`), exact two-sided Fisher `p < 0.05` is mathematically unreachable
   [DERIVED: exact two-sided Fisher test].

## 3. Enforcement Rules

- **Cheap-Rail (`T0-cantrip`, `$0`, `0` tokens):** Route deterministic invariants exclusively to zero-token
  CLIs with planted-defect negative controls (`100%` catch rate on planted defects)
  [MEASURED: test/agents-md-congruence-lint.test.ts]. Example: `CANTRIP-03`
  (`bin/siso-agents-md-congruence-lint.ts`) enforces `AGENTS.md <= 32,768 B`, thin `@AGENTS.md` `CLAUDE.md`
  shims `<= 500 B`, `SKILL.md`/`SPELL.md` frontmatter + line budget (`<= 65`) + relative path containment, and
  CI-vs-`AGENTS.md` congruence at `tokens: 0, costUsd: 0`.
- **Frontier-Rail (`claude-opus-5-5`, `gemini-4-neon`):** Reserve `superintelligence` (`<= 650` tokens +
  4-field contract `DELETED`, `PHYSICS_FLOOR`, `KILLS_IT`, `DECISIVE_PROBE`) and on-demand Realm Packs for
  ambiguous multi-system architecture, strategy, and legal/security decisions. Evaluate only on discriminable
  tasks (`15%` to `70%` bare pass band), `R >= 5` replicates (`N = 30`/arm/model), `420 s` soft / `480 s` hard
  timeouts, USD-per-pass cost accounting, and `NODE_TEST_CONTEXT` scrubbed
  [PRIMARY: _data/gold-mine-runs/meta-wave-2/frontier-ablation-spec.json].
