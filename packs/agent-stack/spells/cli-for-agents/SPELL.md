---
name: cli-for-agents
school: transmutation
tier: T1-ritual
description: Design agent-reliable CLIs (non-interactive flags, layered --help examples, JSON stdout, idempotency, dry-run) and drive or profile interactive TUIs via repeatable tmux or PTY harnesses.
reviewBy: "2027-03-14"
disable-model-invocation: false
---

# cli-for-agents

CLIs built only for human terminals stall autonomous agents with interactive menus, vague errors, and wall-of-text manuals. Build headless-first interfaces and verify interactive tools with deterministic local harnesses.

## 1. Agent-ready CLI design rules

1. **Non-interactive first:** express every input as an explicit flag or stdin (`--stdin`); only fall back to prompts when flags are omitted and a TTY is attached.
2. **Layered discovery with examples:** keep root `--help` short and put concrete copy-pasteable invocations on every subcommand `--help`.
3. **Actionable fail-fast errors:** exit non-zero immediately on missing inputs and print a valid example command plus how to list valid values.
4. **Stream discipline and machine output:** emit parseable JSON or key-value IDs/URLs/durations on `stdout` and send progress logs to `stderr`.
5. **Safe retries and mutations:** make commands idempotent on re-run, provide `--dry-run` previews for destructive operations, and support `--yes`/`--force` for headless automation.
6. **Consistent grammar:** use uniform `<resource> <verb>` shapes across every command family.

## 2. Deterministic TUI/CLI harness loop (control-cli)

When testing, debugging, or profiling an interactive CLI or TUI:
1. Reuse repo-native test harnesses first; otherwise launch in an isolated `tmux` session or Python `pty.openpty()` probe with deterministic env vars.
2. Capture screen state, send one key/action at a time, and wait on explicit prompt text rather than arbitrary sleeps.
3. For Node/Bun latency, hang, or memory checks, start with `NODE_OPTIONS="--inspect=127.0.0.1:0"` and compare baseline vs candidate profiles.
4. Never pass secrets into scratch sessions and always kill sessions and temp dirs on exit.

```sh
SESSION="cli-probe-$(date +%s)"
tmux new-session -d -s "$SESSION" -- mycli --help
tmux capture-pane -pt "$SESSION"
tmux kill-session -t "$SESSION"
```

## 3. Review gate

Verify all 8 properties: non-interactive flags, layered `--help` with examples, stdin/pipeline support, JSON/structured stdout, actionable errors, idempotency, `--dry-run`, and clean deterministic harness teardown.
