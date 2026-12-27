#!/usr/bin/env bash
# The mutation runner selects the tests and runs us in its isolated copy.
# Fail fast on the changed modules first. Every green run must pass all groups.
set -euo pipefail
runner=$1
shift
if (( $# == 0 )); then
  echo "No tests supplied by the mutation runner" >&2
  exit 2
fi
if [[ -z "${GITHUB_WORKSPACE:-}" || ! -f "$GITHUB_WORKSPACE/.pr-files" || ! -r "$GITHUB_WORKSPACE/.pr-files" ]]; then
  echo "mutation-tests: missing or unreadable .pr-files in GITHUB_WORKSPACE (generate the changed file list first)" >&2
  exit 2
fi
declare -A nearby=()
while IFS= read -r file || [[ -n "$file" ]]; do
  [[ -n "$file" ]] || continue
  nearby["$file"]=1
  nearby["${file%.ts}.test.ts"]=1
done < "$GITHUB_WORKSPACE/.pr-files"
if (( ${#nearby[@]} == 0 )); then
  echo "mutation-tests: empty .pr-files in GITHUB_WORKSPACE (expected changed TypeScript files)" >&2
  exit 2
fi
direct=()
isolated=()
remaining=()
for test_file in "$@"; do
  case "$test_file" in
    bin/siso-oss-check.repo.test.ts|test/crucible/crucible.test.ts)
      isolated+=("$test_file") ;;
    *)
      if [[ -n "${nearby[$test_file]:-}" ]]; then
        direct+=("$test_file")
      else
        remaining+=("$test_file")
      fi ;;
  esac
done
# A mistake can make a test wait for ever, and the runner's own limit is the whole job's. So each group writes down how long it takes with
# no mistake in it (in the copy's .git, for nothing outside the copy can be written), and with one it gets six times that and 30 s more.
# Exit 124 is the runner's word for "timed out".
# The mutation runner keeps only the tail. Include assertion locations for CI-only failures.
run_tests() {
  local took=".git/mutation-seconds.${1//\//_}" limit=0 began=$SECONDS
  shift
  if [[ "${SISO_DIFF_MUTANT:-}" != baseline && -f "$took" ]]; then limit=$(( $(<"$took") * 6 + 30 )); fi
  timeout -k 5 "$limit" node "$runner" -- "$@" | awk '
    /^[[:space:]]*not ok [0-9]+ - / || /\.test\.ts:[0-9]+:[0-9]+\)?$/ || /[[:space:]]code: .[A-Z_]+./
  '
  if [[ "${SISO_DIFF_MUTANT:-}" == baseline ]]; then echo $(( SECONDS - began + 1 )) > "$took"; fi
}
if (( ${#direct[@]} )); then
  run_tests direct "${direct[@]}"
fi
# Keep checkout snapshots, cold CPU measurements and browser teardown free of competing tests.
for test_file in "${isolated[@]}"; do
  case "$test_file" in
    bin/siso-oss-check.repo.test.ts)
      # The runner creates an unborn Git repository. Supply its real history and index once,
      # without checking out files over a mutation or writing to the source repository.
      if [[ "${SISO_DIFF_MUTANT:-}" == baseline ]]; then
        [[ -d .git && ! . -ef "$GITHUB_WORKSPACE" ]]
        git fetch -q --no-tags "$GITHUB_WORKSPACE" HEAD
        git update-ref HEAD FETCH_HEAD ''
        git read-tree HEAD
      fi
      run_tests "$test_file" "$test_file" ;;
    test/crucible/crucible.test.ts)
      # Exercise the gates on the read-only Bedrock checkout with its own slice layout.
      config="$(mktemp)"
      node -e 'const preset = require("./test/crucible/preset.json")
        preset.layout = require("./gates.config.json").layout
        console.log(JSON.stringify(preset))' > "$config"
      NODE_DISABLE_COMPILE_CACHE=1 CRUCIBLE_REPO="$GITHUB_WORKSPACE" CRUCIBLE_CONFIG="$config" run_tests "$test_file" "$test_file" ;;
    *) run_tests "$test_file" "$test_file" ;;
  esac
done
if (( ${#remaining[@]} )); then
  run_tests remaining "${remaining[@]}"
fi
