# proved-skip

Says whether a command that passed before would pass again, because everything it took from outside itself is the same. In shadow: the
command always runs. Off unless you call it. Linux with gcc.

    node packages/proved-skip/bin/siso-proved-skip.ts <store> [--world=<second>-<seed>] -- <command...>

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
- A pass in a cage is only worth keeping when the same command is green in four: two dates, seeds and first process numbers, one where ten seconds
  of elapsed time go by at each look, and one where ten seconds of the date do. The last two find a verdict that rests on how long something took.
- A cage does not make process numbers the same each time: threads take them too. `numbers` in `said.jsonl` has the ones a run asked for: compare them.
- `core/` is the decision in Rattle, with a proof: if it says skip, the kept run ended with 0 and the same check would end with 0 now. The
  proof takes for granted that the recorder names every input or says it lost one, that the command does the same on the same inputs, and
  that SHA-256 has no collision among the states compared. `core/holds-linux-x64` is that program as Rattle built it, and it alone says skip;
  where it does not run (anything but Linux on x64) every command runs. `proved-skip-core.yml` proves it again when it changes and compares
  the bytes. `holds.core.ts` is the same decision in plain code, asked beside it: where the two differ the command is red.
- Taken not to matter: the process number in the names git gives its temporary files, and the random end of a temporary folder's name.
- Not seen: a timeout on a slow machine, elapsed time in a program other than node, the order of threads, and what stands behind /proc of the run itself.
- What a skipped command would have written is not written. That is not looked at here.

`said.jsonl` in the store has a line for each run. `"wrong":true` is a run that would have been skipped and went red: one is enough to not use this.
