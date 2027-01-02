#!/bin/sh
# The type errors of the project in this folder, without starting Node: live-types-fast.sh [-p <tsconfig>]
# It asks the program that `siso types` keeps in memory, under the rules of ../index.ts: the pinned program, built from this source, and not
# inside a test. The bytes were read when the stamp beside the program was made; without a stamp that fits, index.ts reads them again.
# Whatever goes wrong, one line says why and fast-typecheck.ts answers. Exit 0, or 2 and the errors, as tsc.
case $0 in */*) here=${0%/*}/.. ;; *) here=.. ;; esac

stat_of() { case $system in Darwin*) /usr/bin/stat -f '%z %i %Fm %Fc' "$1" ;; *) stat -c '%s %i %.9Y %.9Z' "$1" ;; esac; }
sha_of() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi; }
# As sourceHash in ../index.ts.
source_of() (
  LC_ALL=C
  cd "$here" && for f in build.sh fork.patch crate/Cargo.toml crate/src/*.rs; do printf '%s\0' "$f" && cat "$f" && printf '\0' || exit; done | sha_of
)

ask() {
  # As mayAskMemory in packages/contract/env.ts.
  if [ "${SISO_LIVE-}" != 1 ] && [ -n "${NODE_TEST_CONTEXT+x}${SISO_LIVE_OFF+x}" ]; then why='a test asks'; return 75; fi
  system=$(uname -sm)
  case $system in
    'Darwin arm64') machine=darwin-arm64 ;; 'Darwin x86_64') machine=darwin-x64 ;;
    'Linux aarch64') machine=linux-arm64 ;; 'Linux x86_64') machine=linux-x64 ;;
    *) why="there is no build for $system"; return 75 ;;
  esac
  want='' source='' stamp=''
  while IFS='"' read -r _ key _ value _; do
    case $key in source) source=$value ;; "$machine") want=$value ;; esac
  done <"$here/pin.json"
  bin=${XDG_CACHE_HOME:-$HOME/.cache}/live-types/$want/live-types
  [ -f "$bin.stamp" ] && read -r stamp <"$bin.stamp"
  if [ -n "$want" ] && [ "$stamp" = "$want $(stat_of "$bin" 2>/dev/null)" ]; then
    got=$(source_of)
    [ "${got%% *}" = "$source" ] || { why='its source changed since its last release'; return 75; }
  else
    why=$(node "$here/../../../bin/siso-types.ts" why 2>&1) || { why=${why#not used: }; return 75; }
  fi
  { why=$("$bin" check "$@" 2>&1 >&3 3>&-); } 3>&1
}

ask "$@"
code=$?
case $code in 0 | 2) exit $code ;; esac
why=${why#live-types: }
echo "live-types is not used: ${why:-it failed (exit $code)}" >&2
exec node "$here/../../compiler/bin/fast-typecheck.ts" "$@"
