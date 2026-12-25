# Sourced by the three engine scripts: the pinned Blood 0.0.22, bbench from the same tag's source, and a fresh $WORK.
set -euo pipefail
export TZ=UTC
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
WORK="${RUNNER_TEMP:-$(mktemp -d)}/blood-next"
OUT="$REPO/.out/blood-next"
mkdir -p "$WORK" "$OUT"

BLOOD_SUM=f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b
BLOOD_COMMIT=0d07ddcf89721ce27cff19f8a346029fc0f28937
GITLEAKS_SUM=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb

# One line and one table row a measurement: before and after of a bbench report whose first command is the old way.
measured() {
  local line
  line="$(jq -r '.results as [$a, $b] | def ms: . * 1000 | . * 10 | round / 10; def cpu: .resources | .user_median_ms + .sys_median_ms;
    "\($a.stats.median_s | ms) ms | \($b.stats.median_s | ms) ms | \($a.stats.median_s / $b.stats.median_s * 10 | round / 10)x | \(($a | cpu) / ([($b | cpu), 0.001] | max) * 10 | round / 10)x"' "$2")"
  say "[M] $1: $line (wall before, wall after, wall speedup, CPU speedup)"
  printf '| %s | %s | %s |\n' "$1" "$line" "$3" >> "$OUT/table.md"
}
say() { printf '%s\n' "$*" | tee -a "$OUT/numbers.txt"; }
die() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

# fetch <url> <sha256> <file>
fetch() {
  curl --retry 4 --retry-all-errors -fsSLo "$3" "$1"
  echo "$2  $3" | sha256sum -c --quiet -
}

if [ ! -x "$WORK/toolchain.ok" ]; then
  mkdir -p "$WORK/blood" "$WORK/bin"
  fetch https://github.com/anomalyco/blood/releases/download/v0.0.22/blood-0.0.22-linux-x86_64.tar.gz "$BLOOD_SUM" "$WORK/blood.tgz"
  tar -xzf "$WORK/blood.tgz" -C "$WORK/blood"
  dirname "$(find "$WORK/blood" -type f -name blood -perm -u+x | head -1)" > "$WORK/toolchain.dir"
  git -c advice.detachedHead=false clone -q --depth 1 --branch v0.0.22 https://github.com/anomalyco/blood.git "$WORK/src"
  [ "$(git -C "$WORK/src" rev-parse HEAD)" = "$BLOOD_COMMIT" ] || die "the v0.0.22 tag moved"
  install -m 755 /dev/null "$WORK/toolchain.ok"
fi
PATH="$(cat "$WORK/toolchain.dir"):$WORK/bin:$PATH"
CC="$(command -v clang-18)"
export PATH CC

# Every diagnostic of the engine in this folder at once; the tests' own build stops at the first.
checked() { blood --db "$WORK/db-check" check; }

# built <dir> <entry> <name> [flags]: a release build of one engine
built() {
  local dir="$1" entry="$2" name="$3"
  shift 3
  (cd "$dir" && blood --db "$WORK/db-$name" build "$entry" -o "$WORK/bin/$name" "$@")
}

# red <name> <why> <command...>: a planted bug must make the command fail, and not because the build broke
red() {
  local name="$1" log
  shift
  log="$WORK/red-$name.log"
  if "$@" >"$log" 2>&1; then tail -5 "$log"; die "planted bug $name stayed green"; fi
  say "planted bug $name: caught"
}

# planted <engine dir> <patch name>: a copy of the engine with the bug in it, at $WORK/<patch name>
planted() {
  mkdir "$WORK/$2"
  cp -R "$1/." "$WORK/$2/"
  patch -s -d "$WORK/$2" -p1 < "$1/edits/$2.patch"
}

if [ ! -x "$WORK/bin/bbench" ]; then
  (cd "$WORK/src/apps/bbench" && blood --db "$WORK/db-bbench" build bbench.main -o "$WORK/bin/bbench")
fi
