#!/usr/bin/env bash
set -euo pipefail
H=$(cd "$(dirname "$0")" && pwd); O=${RUNNER_TEMP:?}/count; D=$RUNNER_TEMP/tree; mkdir -p "$O"
git worktree add -q --detach "$D" "${BASE:-origin/main}"; cd "$D"; git log -1 --format='tree %h %s'
npm ci --ignore-scripts >/dev/null; npm rebuild @ast-grep/cli >/dev/null; lscpu | grep 'Model name'
export NODE_COMPILE_CACHE=$RUNNER_TEMP/cs-cache
B=$D/node_modules/.clean-start # inside the tree, so a tool still finds its packages
time node "$H/bundle.mjs" "$D" "$B"; du -sh "$B"
python3 "$H/ways.py" "$D" "$O" "$B"
