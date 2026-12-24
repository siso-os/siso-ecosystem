#!/bin/bash
# sealed.sh <cmd...>: run cmd on a throwaway copy of the checkout in the same place, with its own network (loopback only), process list, /tmp, /run,
# /dev/shm and home folder, and a short fixed environment. $OUT is the one place that is kept.
W=$PWD
exec sudo -n unshare -m -n -i -p --fork --kill-child --mount-proc --propagation private bash -c '
W=$1 u=$2 g=$3 home=$4 path=$5 java=$6 keep=$7; shift 7
mount -t tmpfs -o size=6g,mode=1777 tmpfs /tmp; mount -t tmpfs -o size=2g,mode=1777 tmpfs /dev/shm; mount -t tmpfs -o mode=755 tmpfs /run; ip link set lo up
mkdir -p /tmp/.k/u /tmp/.k/w /tmp/hm/.cache; ln -s $home/.cache/siso-ci-tools /tmp/hm/.cache/siso-ci-tools; ln -s $home/.quint /tmp/hm/.quint; chown -R $u:$g /tmp/.k /tmp/hm
mount -t overlay overlay -o lowerdir=$W,upperdir=/tmp/.k/u,workdir=/tmp/.k/w $W || exit 99
cd $W; exec setpriv --reuid $u --regid $g --init-groups -- env -i HOME=/tmp/hm USER=runner LANG=C.UTF-8 TZ=UTC CI=true PATH=$path JAVA_HOME=$java \
  NODE_COMPILE_CACHE=/tmp/cc PG_BIN=/usr/lib/postgresql/16/bin SISO_PG_TMP=/dev/shm SISO_TIME_SCALE=4 "$@"' _ "$W" "$(id -u)" "$(id -g)" "$HOME" "$PATH" "$JAVA_HOME" - "$@"
