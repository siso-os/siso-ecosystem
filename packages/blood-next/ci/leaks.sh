#!/usr/bin/env bash
# leaks-simd: the SIMD secret scanner against gitleaks 8.30.1. Both read the same files under the same rules, and every
# finding of either is compared by rule, file and line. No secret is printed or kept: the made-up ones stay in $WORK.
. "$(dirname "$0")/blood.sh"
export LC_ALL=C
cd "$HERE/leaks-simd"
blood pkg fetch

if [ ! -x "$WORK/bin/gitleaks" ]; then
  fetch https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz "$GITLEAKS_SUM" "$WORK/gitleaks.tgz"
  tar -xzf "$WORK/gitleaks.tgz" -C "$WORK/bin" gitleaks
fi
checked
blood --db "$WORK/db-test" test leaks
built . leaks.main leaks

RULES="$REPO/packages/engine/gitleaks.toml"
CONFIG="$REPO/.gitleaks.toml"
# The same patterns with everything that quiets them taken out: no entropy floor, no allowlist.
LOUD="$WORK/loud.toml"
awk '/^\[/ { quiet = ($0 ~ /allowlist/) } !quiet && !/^[ \t]*entropy *=/' "$RULES" > "$LOUD"
[ "$(grep -c '^\[\[rules\]\]' "$LOUD")" = "$(grep -c '^\[\[rules\]\]' "$RULES")" ] || die "the loud rules lost a rule"
# shellcheck disable=SC2016
echo '{{range .}}{{.RuleID}} {{.File}} {{.StartLine}}{{"\n"}}{{end}}' > "$WORK/lines.tmpl"

# PROFILE (temporary)
sudo apt-get install -y -q "linux-tools-$(uname -r)" linux-tools-azure > /dev/null 2>&1 || true
sudo sysctl -q kernel.perf_event_paranoid=-1 kernel.kptr_restrict=0
built . leaks.main leaks-symbols --symbols
cd "$REPO"
for t in "$CONFIG ." "- $WORK/src"; do
  # shellcheck disable=SC2086
  perf record -q -e cpu-clock -F 1999 -o "$WORK/perf.data" leaks-symbols scan "$RULES" $t --time > /dev/null || true
  perf report -i "$WORK/perf.data" --stdio --no-children -s symbol 2>/dev/null | grep -v '^#' | sed '/^$/d' > "$WORK/perf.txt" || true
  sed -n 1,45p "$WORK/perf.txt"
done
# theirs <config> <tree> <out>; ours <binary> <rules> <config or -> <tree> <out>
theirs() {
  gitleaks dir "$2" --config "$1" --no-banner --log-level error --exit-code 0 --report-format template --report-template "$WORK/lines.tmpl" --report-path "$3.raw"
  sed '/^$/d' "$3.raw" | sort > "$3"
}
ours() {
  local code=0
  "$1" scan "$2" "$3" "$4" --time > "$5.raw" || code=$?
  [ "$code" -le 1 ] || die "the scanner stopped with $code"
  sort "$5.raw" > "$5"
}

# compare <name> <rules> <config or -> <config for gitleaks> <tree>
compare() {
  local a="$WORK/$1.gitleaks" b="$WORK/$1.ours" missed extra
  theirs "$4" "$5" "$a"
  ours leaks "$2" "$3" "$5" "$b"
  missed=$(comm -23 "$a" "$b" | wc -l)
  extra=$(comm -13 "$a" "$b" | wc -l)
  say "$1: gitleaks $(wc -l < "$a") findings of $(cut -d' ' -f1 "$a" | sort -u | wc -l) rules, ours $(wc -l < "$b"), missed $missed, extra $extra"
  if [ "$missed" != 0 ] || [ "$extra" != 0 ]; then
    comm -23 "$a" "$b" | head -40 | sed 's/^/missed /'
    comm -13 "$a" "$b" | head -40 | sed 's/^/extra /'
    WRONG=1
  fi
}
WRONG=0

cd "$REPO"
compare repo "$RULES" "$CONFIG" "$CONFIG" .
[ ! -s "$WORK/repo.gitleaks" ] || die "the repo has a leak"
compare repo-loud "$LOUD" - "$LOUD" .
compare blood-source "$LOUD" - "$LOUD" "$WORK/src"
for seed in 1 2 3; do
  leaks torture "$RULES" "$WORK/torture-$seed" "$seed"
  compare "torture-$seed" "$RULES" - "$RULES" "$WORK/torture-$seed"
  compare "torture-$seed-loud" "$LOUD" - "$LOUD" "$WORK/torture-$seed"
done
cat "$WORK"/torture-?-loud.gitleaks | cut -d' ' -f1 | sort -u > "$WORK/met"
say "torture: $(wc -l < "$WORK/met") of $(grep -c '^\[\[rules\]\]' "$RULES") rules found something"
grep '^id = ' "$RULES" | cut -d'"' -f2 | sort | comm -23 - "$WORK/met" | sed 's/^/never met: /'
[ "$WRONG" = 0 ] || die "the two scanners differ"

# A file gitleaks takes for an archive by its name, though it is text: it opens one of these two, and reports nothing amiss.
first="$(awk 'NR == 1 { print $2 }' "$WORK/torture-1.gitleaks")"
mkdir "$WORK/named"
cp "$first" "$WORK/named/app.ts"
cp "$first" "$WORK/named/app.browser.ts"
theirs "$RULES" "$WORK/named" "$WORK/named.gitleaks"
ours leaks "$RULES" - "$WORK/named" "$WORK/named.ours"
say "app.browser.ts: gitleaks finds $(grep -c 'app.browser.ts' "$WORK/named.gitleaks" || true), ours $(grep -c 'app.browser.ts' "$WORK/named.ours" || true)"
grep -q 'app.browser.ts' "$WORK/named.ours" || die "app.browser.ts was not read"

# The comparison has to see a scanner that loses a vector's tail, half the keyword groups, the base64 pass, or a match's end.
same_as_gitleaks() {
  ours "$1" "$RULES" - "$WORK/torture-1" "$WORK/$1.ours" && cmp -s "$WORK/torture-1.gitleaks" "$WORK/$1.ours"
}
for bug in short-tail half-the-groups no-base64 narrow-window; do
  planted "$HERE/leaks-simd" "$bug"
  built "$WORK/$bug" leaks.main "leaks-$bug"
  red "$bug" same_as_gitleaks "leaks-$bug"
done

bbench -w 1 -r 5 --json "$OUT/leaks-repo.json" --markdown "$OUT/leaks-repo.md" \
  -n gitleaks "gitleaks dir . --config $CONFIG --no-banner --log-level error" -n leaks-simd "leaks scan $RULES $CONFIG ."
bbench -w 1 -r 5 --ignore-failure --no-verify --json "$OUT/leaks-source.json" --markdown "$OUT/leaks-source.md" \
  -n gitleaks "gitleaks dir $WORK/src --config $RULES --no-banner --log-level error" -n leaks-simd "leaks scan $RULES - $WORK/src"
measured 'this repo' "$OUT/leaks-repo.json" "0 missed, 0 extra"
measured "Blood's own source" "$OUT/leaks-source.json" "0 missed, 0 extra"
