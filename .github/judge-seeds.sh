#!/usr/bin/env bash
# The judge of the engine with fresh draws, for as long as it is given: judge-seeds.sh <seconds> <name of the run>
# A red names its seed, the file it was planted into and both answers. The same draw again, on the same commit:
#   JUDGE_SEED=<seed> node --test --test-name-pattern='a thousand' packages/gates/v2/engine-judge.test.ts
set -uo pipefail
until=$(($(date +%s) + $1)) name=$2 out=$(mktemp -d) step=$(($(getconf _NPROCESSORS_ONLN) / 2))
[ "$step" -ge 1 ] || step=1
trap 'rm -rf "$out"' EXIT
work() { # every step-th seed from $1 on; the last one ends after the time is up
  for ((i = $1; $(date +%s) < until; i += step)); do
    if JUDGE_SEED=$name-$i node --test --test-reporter=tap --test-name-pattern='a thousand' packages/gates/v2/engine-judge.test.ts > "$out/$i.log" 2>&1 \
      && grep -Eq '^ *ok .*a thousand' "$out/$i.log"; then
      touch "$out/$i.ok"
    else
      touch "$out/$i.red"
      printf 'RED JUDGE_SEED=%s\n%s\n' "$name-$i" "$(sed -n '/^ *error:/,/^ *code:/p' "$out/$i.log" | head -120)"
    fi
  done
}
for ((w = 1; w <= step; w++)); do work "$w" & done
wait
green=$(find "$out" -name '*.ok' | wc -l) red=$(find "$out" -name '*.red' | wc -l)
echo "judge-seeds: $((green + red)) seeds of about 2200 plants each, $((red)) red"
[ "$green" -gt 0 ] && [ "$red" -eq 0 ]
