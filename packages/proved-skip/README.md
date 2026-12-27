# proved-skip

Checks whether a previous pass still holds by comparing the inputs the command used. By default the command always runs in shadow.
Recording needs Linux and gcc. Only Linux x64 can reuse a pass.

    node packages/proved-skip/bin/siso-proved-skip.ts <store> [--world=<second>-<seed>] -- <command...>
    node packages/proved-skip/bin/siso-proved-skip.ts <store> --apply -- <command...>
    node packages/proved-skip/bin/siso-proved-worlds.ts <store> -- <command...>   # in a cage, in all four worlds

Use `--apply` only for deterministic checks whose exit code is all you need. Use a trusted local store outside the inputs of the check.
A hit returns 0 without starting the command, replaying its output or creating its files. A miss runs under the recorder. If the recorder
cannot be built, `--apply` runs the command uncached. Fixed worlds always run and cannot be combined with `--apply`.

Run the same command without `--apply` to audit a hit. A red or incomplete real-world run discards the previous pass.
For paired measurements, time the command directly, then the wrapper twice with `--apply` and a fresh store, then the shadow audit.
The first wrapper invocation builds the recorder unless it is already in the store. Keep the environment and output redirection identical.

- `recorder.c` writes down every file, folder, program, port and host fact that the command and all it starts look at. `ready.ts`, loaded
  into every node, adds what no system call shows.
- A run that read the wall clock or random bytes, asked a server that is not its own, changed a file that was there before, or whose files
  changed while it ran is never kept, so never skipped. bash and python do one of these at every start; in a fixed world python can be kept.
- With `--world` the clock and random bytes are fixed and count as inputs, so a run that reads them can be kept. The clock starts at that
  second and runs on as fast as the real one: a wait ends and a duration is not 0. Each program draws its own row of bytes from the seed;
  `/dev/urandom` gives one MiB of that row and then ends. A pass of one world says nothing in another. What only fails on a real date or a
  real draw is green there: run the same command once a day without `--world`.
- Not fixed, so still never kept: keys and primes that node makes (but not a plain ed25519 or x25519 pair), the machine's uptime, the times that node
  reads off an open file, and outside a cage the process number (so all that OpenSSL draws) and `performance.now()`.
- The dates of what the run made or touched are shown as that moment on the fixed clock. Their inode numbers are taken not to matter there.
- In a cage (`cage/cage.sh <tree> <keep> <command>`, then `--world` and `--cage=<first process number>-<us>-<us>`) the command is alone: its own
  process numbers, `/tmp`, `/run`, `/dev/shm`, home and loopback, a fixed environment, and a layer over the tree that takes its writes and is thrown
  away. `--cage` refuses to run where that is not so. There the process number, elapsed time in node, free disk space and memory are fixed too. What
  node says a thing used (`cpuUsage`, `memoryUsage`) or when a process started is still never kept.
- A pass in a fixed world says skip only once the same command was green in four worlds, each in a cage: two dates, seeds and first process numbers,
  one where ten seconds of elapsed time go by at each look, and one where ten seconds of the date do. The last two find a verdict that rests on how
  long something took, by the clock of any program: "done in under 50 ms" is red there, so it is never kept. `siso-proved-worlds` runs the four and
  writes the admission beside the pass: 0 is admitted, 1 is not, 2 is no cage here. It holds for that very pass and those inputs, what only the
  other worlds read among them. One wrong skip takes it back. Without `--world` nothing is admitted and nothing needs to be: a run that read a
  clock is not kept.
- A cage does not make process numbers the same each time: threads take them too. `numbers` in `said.jsonl` has the ones a run asked for: compare them.
- `core/` is the decision in Rattle, with a proof: if it says skip, the kept run ended with 0 and the same check would end with 0 now. The
  proof takes for granted that the recorder names every input or says it lost one, that the command does the same on the same inputs, and
  that SHA-256 has no collision among the states compared. `core/holds-linux-x64` is that program as Rattle built it, and it alone says skip;
  where it does not run (anything but Linux on x64) every command runs. `proved-skip-core.yml` proves it again when it changes and compares
  the bytes. `holds.core.ts` is the same decision in plain code, asked beside it: where the two differ the command is red.
- A pass is signed with these files and with the node and recorder that made it. It stands only when `keptPassHolds`, a second proved rule
  (`packages/formal/cache-invalidation-core`), says that its input, rule and toolchain are the ones of now and that it is whole and green.
- Taken not to matter: the process number in the names git gives its temporary files, and the random end of a temporary folder's name.
- What a command takes over from whoever starts it (umask, user, groups, limits) is part of the name its pass is kept under.
- Not seen: a timeout on a slow machine, processor time that a program other than node asks for with `getrusage` or `times`, a clock read without
  the kernel (`rdtsc`), the order of threads, and what stands behind /proc of the run itself.
- What a skipped command would have written is not written. That is not looked at here.

`said.jsonl` records each decision. `"skipped":true` is an applied hit and `ms` counts only time under the recorder, so it is zero on a hit.
An audit with `"would":"skip"` and `"skipped":false` actually ran the check. Stop using `--apply` if an audit reports `"wrong":true`.
