#!/usr/bin/env bash
# How many times all test files start node, and what those starts cost. Compiled code is kept, as in the real job.
set -uo pipefail
H=$(cd "$(dirname "$0")" && pwd); O=${RUNNER_TEMP:?}/count; D=$RUNNER_TEMP/tree; mkdir -p "$O/acct" "$O/files"; TIMEFORMAT='%U %S %R'
git worktree add -q --detach "$D" "${BASE:-origin/main}"; cd "$D" || exit 1; git log -1 --format='tree %h %s'
npm ci --ignore-scripts >/dev/null && npm rebuild @ast-grep/cli >/dev/null
lscpu | grep -E 'Model name|^CPU\(s\)|Thread'; node -v
export NODE_COMPILE_CACHE=$RUNNER_TEMP/cs-cache
acct() { sudo python3 -c "import ctypes; assert ctypes.CDLL(None).acct($1) == 0"; }
suite() { # <label> [hook]
  local env=(); [ -z "${2:-}" ] || { : > "$O/$1.lines"; env=("CLEAN_START_OUT=$O/$1.lines" "NODE_OPTIONS=--require=$H/hook.cjs"); }
  touch "$O/acct/$1"; acct "b'$O/acct/$1'"
  { time env "${env[@]}" npm run test:cold > "$O/$1.out" 2>&1; } 2> "$O/$1.time"; acct None; sudo chmod a+r "$O/acct/$1"
  echo "SUITE $1: user system wall $(cat "$O/$1.time")"; grep -v '^ *$' "$O/$1.out" | tail -12 | cut -c1-400; }
part=${1:?which part: suite, or files I/N}
if [ "$part" = suite ]; then suite fill hook; suite counted hook; python3 "$H/load.py" "$D" "$O" counted; exit; fi
# Every file by itself, so each start has one test file it belongs to. Four at a time, as many as the machine has processors.
# Twice: the first round fills the store of compiled code, the second is the one that counts.
export H O; one() { local a=$O/files/$ROUND.${1//\//_}; TIMEFORMAT="%U %S %R"
  { time env -u NODE_TEST_CONTEXT CLEAN_START_FILE="$1" CLEAN_START_OUT="$O/$ROUND.lines" NODE_OPTIONS="--require=$H/hook.cjs" GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=maintenance.auto GIT_CONFIG_VALUE_0=false GIT_CONFIG_KEY_1=gc.auto GIT_CONFIG_VALUE_1=0 \
    timeout 300 node --test --test-isolation=none "$1" > "$a.out" 2>&1; echo $? > "$a.code"; } 2> "$a.time"
  echo "$1 $(cat "$a.time") $(cat "$a.code")" >> "$O/$ROUND.time"; [ "$(cat "$a.code")" = 0 ] || { echo "RED $1"; grep -m3 -E 'not ok|Error|error:' "$a.out" | cut -c1-200; }; }
export -f one; IFS=/ read -r I N <<< "${part#files }"
for ROUND in warm files; do export ROUND; : > "$O/$ROUND.lines"; : > "$O/$ROUND.time"
  git ls-files '*.test.ts' | grep -v -E '/fixtures?/' | awk -v i="$I" -v n="$N" 'NR % n == i - 1' | xargs -P 4 -I{} bash -c 'one {}'; done
awk '{t += $2 + $3} END {printf "FILES: %.0f processor s in %d test files\n", t, NR}' "$O/files.time"
python3 "$H/load.py" "$D" "$O" files
