#!/usr/bin/env bash
# cage.sh [-e NAME=VALUE]... <tree> <keep> <command...>: runs the command in <tree>, alone in a world of its own that is made anew each time:
#   process numbers from 1, no network but its own loopback, its own /tmp, /var/tmp, /run, /dev, /dev/shm and home, a short fixed environment;
#   <tree> as it is, and what the command writes there is thrown away with the rest. <keep> is the one place that is not.
# No root: Linux with user namespaces, and bwrap. The library is built beside <keep> by the caller (libdw.c); $DW_LIB names it.
set -euo pipefail
set_env=()
while [ "$1" = -e ]; do set_env+=(--setenv "${2%%=*}" "${2#*=}"); shift 2; done
tree=$(realpath "$1") keep=$(realpath "$2"); shift 2
here=$(cd "$(dirname "$(readlink -f "$0")")/../../.." && pwd) lib=$(realpath "$DW_LIB")
layer=/mnt # covered in the new mount namespace only, and one name each time: /proc/mounts shows it
tools=$HOME/.cache/siso-ci-tools
args=(--unshare-user --uid "$(id -u)" --gid "$(id -g)" --unshare-pid --unshare-ipc --unshare-net --unshare-uts --unshare-cgroup-try --hostname cage --die-with-parent
  --ro-bind / / --dev /dev --perms 1777 --tmpfs /dev/shm --proc /proc --ro-bind "$here/packages/proved-skip/cage/meminfo" /proc/meminfo --perms 1777 --tmpfs /tmp --perms 1777 --tmpfs /var/tmp --tmpfs /run --tmpfs "$HOME"
  --ro-bind-try "$tools" "$tools" --ro-bind "$here" "$here" --bind "$layer/tree" "$tree" --ro-bind "$tree" "$layer/was" --bind "$keep" "$keep" --ro-bind "$lib" "$lib" --chdir "$tree"
  --clearenv --setenv HOME "$HOME" --setenv USER runner --setenv LANG C.UTF-8 --setenv TZ UTC --setenv CI true --setenv PATH "$PATH" --setenv LD_PRELOAD "$lib"
  --setenv NODE_COMPILE_CACHE /tmp/node-cache --setenv PG_BIN /usr/lib/postgresql/16/bin --setenv SISO_PG_TMP /dev/shm --setenv SISO_TIME_SCALE 4 "${set_env[@]}")
# The tree under a layer that takes the writes, in memory: only this mount namespace has it, and it is gone with the command.
exec unshare --user --map-root-user --mount --propagation private -- bash -euc '
  tree=$1; shift
  mount -t tmpfs -o size=6g,mode=755 tmpfs /mnt; mkdir /mnt/{up,work,tree,was}; touch -r "$tree" /mnt/up
  mount -t overlay overlay -o "userxattr,lowerdir=$tree,upperdir=/mnt/up,workdir=/mnt/work" /mnt/tree
  exec bwrap "$@"' _ "$tree" "${args[@]}" -- "$@"
