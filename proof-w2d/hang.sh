# What waits for ever where elapsed time is sped up?
mkdir -p /opt/w/keep; node packages/proved-skip/bin/siso-proved-worlds.ts /opt/w/keep -- true; lib=$(ls /opt/w/keep/*/libdw.so)
for f in "$@"; do
  DW_LIB=$lib timeout 100 packages/proved-skip/cage/cage.sh "$PWD" /opt/w/keep "$(which node)" packages/proved-skip/bin/siso-proved-skip.ts /opt/w/keep --world=1766534400-a --cage=1000-10000000-1 -- "$(which node)" --test --test-reporter=tap "$f" > /tmp/out/hang.out 2>&1 &
  sleep 70; echo "== $f after 70 s"; ps -eo pid,ppid,etimes,stat,wchan:28,args --forest | grep -v "ps -eo" | tail -40 | cut -c1-260
  for p in $(pgrep -f "git|sleep|sh|node|flock" | tail -20); do echo "$p $(tr '\0' ' ' < /proc/$p/cmdline | cut -c1-120) | $(sudo cat /proc/$p/syscall 2>/dev/null)"; done
  wait; tail -30 /tmp/out/hang.out | cut -c1-240
done
