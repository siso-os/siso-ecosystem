# siso-command-guard

`.agents/hooks/guard.sh` runs before every tool call of an agent. The rules are in `command-guard.ts`, and starting Node to read them costs far more than the reading. This program answers the plain calls (`git status`, `ls src | head`, a read of a source file) by itself and leaves the rest to the rules.

It has no dependencies, so it builds with an empty Cargo registry.

~~~sh
cargo build --release --locked --offline --manifest-path crates/siso-command-guard/Cargo.toml
echo '{"tool_input":{"command":"git status"},"cwd":"/tmp"}' | crates/siso-command-guard/target/release/siso-command-guard bash-guard .agents/hooks
~~~

`guard.sh` finds that build, or the one `siso hydrate-native` keeps in `~/.cache/siso-ecosystem/bin`. `SISO_COMMAND_GUARD_BIN` names another, and `SISO_NATIVE_OFF=1` leaves it out.

| Exit | Meaning | What guard.sh does |
|---|---|---|
| 0, and `allow` on stdout | no rule can apply | lets the call through |
| 2 | the input is not JSON | blocks, with the reason |
| 3, and the input on stdout | a doubt | asks `command-guard.ts` |
| 126 or 127 | it does not run on this machine | asks `command-guard.ts` |
| anything else | it is broken | blocks |

## Why it cannot weaken the guard

- It never says that a command is dangerous. It says that one is plain, or that it does not know. Each block, its message and its ledger row still come from one place.
- The programs, options and git commands it accepts are allowlists. Its text checks look for a piece of a name where the rules look for the whole name.
- Both rule files are compiled in. When the files on disk differ by a byte, every call is a doubt. After an edit of the rules, build it again: the parity test tells whether it still holds.

`tests/parity.test.ts` asks both about every probe of the hook corpus, and about each plain command with each of a list of twists. One call that passes here and that a rule would stop fails it.

~~~sh
cargo test --release --locked --offline --manifest-path crates/siso-command-guard/Cargo.toml
node --test crates/siso-command-guard/tests/parity.test.ts .agents/hooks/native-guard.test.ts
~~~
