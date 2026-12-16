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
declare -A nearby=()
while IFS= read -r file; do
  nearby["$file"]=1
  nearby["${file%.ts}.test.ts"]=1
done < "$GITHUB_WORKSPACE/.pr-files"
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
# The mutation runner keeps only the tail. Include assertion locations for CI-only failures.
run_tests() {
  node "$runner" -- "$@" | awk '
    /^[[:space:]]*not ok [0-9]+ - / || /\.test\.ts:[0-9]+:[0-9]+\)?$/ || /[[:space:]]code: .[A-Z_]+./
  '
}
if (( ${#direct[@]} )); then
  run_tests "${direct[@]}"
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
      run_tests "$test_file" ;;
    test/crucible/crucible.test.ts)
      # Exercise the gates on the read-only Bedrock checkout with its own slice layout.
      config="$RUNNER_TEMP/bedrock-crucible-$$.json"
      node -e 'const preset = require("./test/crucible/preset.json")
        preset.layout = require("./gates.config.json").layout
        console.log(JSON.stringify(preset))' > "$config"
      NODE_DISABLE_COMPILE_CACHE=1 CRUCIBLE_REPO="$GITHUB_WORKSPACE" CRUCIBLE_CONFIG="$config" run_tests "$test_file" ;;
    *) run_tests "$test_file" ;;
  esac
done
if (( ${#remaining[@]} )); then
  run_tests "${remaining[@]}"
fi
