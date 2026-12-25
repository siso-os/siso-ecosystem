#!/usr/bin/env bash
# The tools the checks need beside the packages, each one version with its sha256. CI's jobs install from this file, and the image of the
# test box agents run the suite on is made from it too, so the two have the same tools. On 25 Dec 2026 the box had its own list, and nine
# test files were red there on a main that was green. `npm run locks` is red on a changed line until its pin follows (packages/teeth/tool-list.ts).
#   ci-tools.sh baseline | integration   for this user, in ~/.cache/siso-ci-tools; a machine that has them fetches nothing
#   ci-tools.sh box                      as root, for every user, with what GitHub's machines bring along and a bare Ubuntu 24.04 lacks
#   ci-tools.sh id                       the name of this list; the box keeps its own in /opt/siso-ci-tools/list
set -euo pipefail
root=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)
id=$(sha256sum "$0" "$root/packages/formal/every-input.ts" | cut -d ' ' -f 1 | sha256sum | cut -c 1-16)
CACHE=$HOME/.cache/siso-ci-tools
PG18=postgres@sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35 # 18-bookworm, for sql-prepare-check
case "$(uname -m)" in
  aarch64|arm64) arch=arm64 ;;
  x86_64|amd64) arch=amd64 ;;
  *) echo "Unsupported runner architecture" >&2; exit 1 ;;
esac

# get <file> <sha256 for arm64> <for amd64> '<url, the part that differs as {arm64|amd64}>'
get() {
  local sum=$2 url=$4 either
  either=${url#*\{} either=${either%%\}*}
  if [ "$arch" = arm64 ]; then url=${url/"{$either}"/"${either%|*}"}; else sum=$3 url=${url/"{$either}"/"${either#*|}"}; fi
  curl --retry 4 --retry-all-errors -fsSLo "$1" "$url"
  echo "$sum  $1" | sha256sum -c -
}
named() { [ -z "${GITHUB_PATH:-}" ] || printf '%s\n' "$CACHE/bin" "$CACHE/gold/bin" >> "$GITHUB_PATH"; }
work() { mkdir -p "$CACHE/bin" "$CACHE/gold"; work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/ci-tools-XXXXXX"); cd "$work"; }

# Hydrate the pre-packed tools archive from the public multi-arch GHCR image matching this exact $id (0 B Actions cache).
# Any failure (image not yet published for a new $id, offline runner, no docker) falls straight through to verified get().
hydrate() {
  if [ -n "${SISO_CI_TOOLS_NO_GHCR:-}" ] || [ -f "$CACHE/.hydrated-$id" ] || ! command -v docker >/dev/null 2>&1; then return 0; fi
  local img="ghcr.io/siso-os/ci-tools:$id" cid="" tmp
  docker pull -q "$img" >/dev/null 2>&1 || return 0
  mkdir -p "$CACHE"
  tmp=$(mktemp -d "${RUNNER_TEMP:-/tmp}/ci-tools-ghcr-XXXXXX")
  if cid=$(docker create "$img" / 2>/dev/null) && docker cp "$cid:/siso-ci-tools.tar" "$tmp/ci-tools.tar" 2>/dev/null && tar -xf "$tmp/ci-tools.tar" -C "$CACHE" 2>/dev/null; then
    touch "$CACHE/.hydrated-$id"
  fi
  if [ -n "$cid" ]; then docker rm -f "$cid" >/dev/null 2>&1 || true; fi
  rm -rf "$tmp"
}

baseline() {
  [ ! -f "$CACHE/.baseline-$id" ] || return 0
  hydrate
  [ ! -f "$CACHE/.baseline-$id" ] || return 0
  work
  get gitleaks.tgz e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb \
    'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_{arm64|x64}.tar.gz'
  tar -xzf gitleaks.tgz -C "$CACHE/bin" gitleaks
  get actionlint.tgz 325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6 8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8 \
    'https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_{arm64|amd64}.tar.gz'
  tar -xzf actionlint.tgz -C "$CACHE/bin" actionlint
  get zizmor.tgz aa487c792a7cbbe86e4f8dccd3b66de33b3b51813c090aaa0842d7ea08a3fc35 3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43 \
    'https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-{aarch64|x86_64}-unknown-linux-gnu.tar.gz'
  tar -xzf zizmor.tgz -C "$CACHE/bin" zizmor
  get dotenv-linter.tgz c4113aafd35e5f9095b2f757061d07cc8eb5cc0bcd755249877af08b7ffafb9a 9e2f1f6eb88a71ac15ef209f78f5a68644db82f132d2677112b4f80ec2bd2127 \
    'https://github.com/dotenv-linter/dotenv-linter/releases/download/v4.0.0/dotenv-linter-linux-{aarch64|x86_64}.tar.gz'
  tar -xzf dotenv-linter.tgz -C "$CACHE/bin" dotenv-linter
  NPM_CONFIG_PREFIX="$CACHE/gold" npm install -g @flvmnt/pgfence@0.9.0 squawk-cli@2.75.0
  rm -rf "$work"; touch "$CACHE/.baseline-$id"
}

system() { # what needs root: where there is none, the machine has to have it
  sudo -n true 2>/dev/null || return 0
  if [ ! -x /usr/lib/postgresql/16/bin/initdb ] || ! command -v sqlite3 >/dev/null || ! command -v shellcheck >/dev/null; then
    sudo apt-get update -q
    sudo apt-get install -y -q postgresql-16 sqlite3 python3-venv python3-yaml shellcheck
  fi
  /usr/lib/postgresql/16/bin/postgres --version
  # Ubuntu 24.04 restricts unprivileged user namespaces, which bwrap needs.
  local userns=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
  if [ -r "$userns" ] && [ "$(cat "$userns")" != 0 ]; then sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0; fi
}

integration() {
  if [ ! -f "$CACHE/.integration-$id" ]; then
    hydrate
  fi
  if [ ! -f "$CACHE/.integration-$id" ]; then
    work
    get caddy.tgz 6781a68e090fecda8c563b5a3b00115e18d7134084099ae804a017622471bed1 f032f8805e4df2ce5e1a8a624495c91e9ff763d8ff3ceddadd4784a07c472f40 \
    'https://github.com/caddyserver/caddy/releases/download/v2.11.8/caddy_2.11.8_linux_{arm64|amd64}.tar.gz'
    tar -xzf caddy.tgz -C "$CACHE/bin" caddy
    get oasdiff.tgz 6a61b7ae41de86fd9b2dcf3ef082ac8394fc1a34e26e6ad9f047578f944d0987 38e86350eac8a1cb6e0dfe2e87b0fee04ebb44f552e2db693ce7284cbaed9462 \
    'https://github.com/oasdiff/oasdiff/releases/download/v1.42.0/oasdiff_1.42.0_linux_{arm64|amd64}.tar.gz'
    tar -xzf oasdiff.tgz -C "$CACHE/bin" oasdiff
    # A hosted runner lacks bwrap and restic. From apt they cost every job a package index: up to 75 s on a slow mirror.
    get restic.bz2 9d2f44538ea0c6309426cb290d3a6b8b0b85de5de7f1496ff40c843b36bf8a8d 3d4d43c169a9e28ea76303b1e8b810f0dcede7478555fdaa8959971ad499e324 \
    'https://github.com/restic/restic/releases/download/v0.16.4/restic_0.16.4_linux_{arm64|amd64}.bz2'
    get bwrap.deb dce3a2e5f0302eab717a64fe9c9411fe2d40469e2a7946e0f2ce1420a61025c3 2461f1beee9cb04c8942739fe1a2b37e7b7c2a3d518f0779dc75f9245baa3094 \
    'https://launchpad.net/ubuntu/+archive/primary/+files/bubblewrap_0.9.0-1ubuntu0.3_{arm64|amd64}.deb'
    bunzip2 -c restic.bz2 > restic && dpkg -x bwrap.deb bwrap-deb
    install -m 0755 restic bwrap-deb/usr/bin/bwrap "$CACHE/bin/"
    get betterleaks.tgz 62a63199f9f61a6b5e5a6f58f048493db20fbc8c770014f4d903a4d97886e1bf c174b42d7aa60caf58c0c3e555c0e4bed01fe6b0d99a412bce777b5af4ce913e \
    'https://github.com/betterleaks/betterleaks/releases/download/v1.10.1/betterleaks_1.10.1_linux_{arm64|x64}.tar.gz'
    tar -xzf betterleaks.tgz -C "$CACHE/bin" betterleaks
    get osv-scanner 983d22fbad9724514e3fcc6acc83b5fa64c5ffa6b0d9f510028f22c1b223ff81 fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8 \
    'https://github.com/google/osv-scanner/releases/download/v2.7.1/osv-scanner_linux_{arm64|amd64}'
    install -m 0755 osv-scanner "$CACHE/bin/osv-scanner"
    get bombadil 9290b443aa2bb179187a936974c9314dc00319b87c140d6de0f2127d5e41051c 5a776ff47bf7408dda3878abd13b8e7757bdf05ec3a7249fcb95b9764181023f \
    'https://github.com/antithesishq/bombadil/releases/download/v0.8.1/bombadil-{aarch64|x86_64}-linux'
    install -m 0755 bombadil "$CACHE/bin/bombadil"
    # uv (kept off PATH) builds the schemathesis venv in ~2 s; pip's serial resolve and install took ~24 s of every job.
    get uv.tgz 0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9 \
    'https://github.com/astral-sh/uv/releases/download/0.13.13/uv-{aarch64|x86_64}-unknown-linux-gnu.tar.gz'
    tar -xzf uv.tgz --strip-components=1 --wildcards 'uv-*-unknown-linux-gnu/uv'
    UV_PYTHON_DOWNLOADS=never ./uv venv -q --clear -p python3 "$CACHE/st"
    ./uv pip install -q --python "$CACHE/st/bin/python" schemathesis==4.35.3
    ln -sf "$CACHE/st/bin/schemathesis" "$CACHE/bin/schemathesis"
    # kamal-proxy ships no release binary: built from its tagged module, which the Go checksum database pins.
    GOTOOLCHAIN=auto GOFLAGS=-mod=readonly GOBIN="$CACHE/bin" go install github.com/basecamp/kamal-proxy/cmd/kamal-proxy@v0.10.4
    NPM_CONFIG_PREFIX="$CACHE/gold" npm install -g wrangler@4.158.0 odiff-bin@4.5.1
    cd "$root"; rm -rf "$work"; touch "$CACHE/.integration-$id"
  fi
  # ts-prove and Z3 are pinned by sha256 in that file.
  node "$root/packages/formal/every-input.ts" --fetch
}

box() {
  CACHE=/opt/siso-ci-tools; export DEBIAN_FRONTEND=noninteractive
  # The newest git, from where GitHub's own image has it; Ubuntu's 2.43 is too old for the deploy tests. zip packs a test's archive.
  apt-get update -q; apt-get install -y -q --no-install-recommends software-properties-common
  add-apt-repository -y ppa:git-core/ppa
  local apt=(git zip unzip bzip2 jq podman podman-docker fuse-overlayfs uidmap slirp4netns golang-go)
  apt-get install -y -q --no-install-recommends "${apt[@]}"
  baseline; system; integration
  # apt gives the newest of the day, so two images of one list can differ: this says in what.
  dpkg-query -W -f '${Package} ${Version}\n' "${apt[@]}" crun postgresql-16 sqlite3 python3-venv python3-yaml shellcheck > "$CACHE/versions"
  # A command there runs with /usr/local/bin, /usr/bin and /bin only. What stood under one of these names, as a wrapper, goes.
  ln -sf "$CACHE"/bin/* "$CACHE"/gold/bin/* /usr/sbin/chroot /usr/local/bin/
  # What every-input and podman look for in their user's own home: the box's setup links each home to it.
  mkdir -p "$CACHE/user/.cache/siso-ci-tools" "$CACHE/user/.config/containers"
  cp -R "$HOME"/.cache/siso-ci-tools/every-input-* "$CACHE/user/.cache/siso-ci-tools/"
  # docker, without a daemon that would make everybody who may use it root: podman, with the one image a test needs, read by all.
  touch /etc/containers/nodocker
  local images=/var/lib/siso-images
  mkdir -p "$images"
  podman --root "$images" pull -q "docker.io/library/$PG18" || podman --root "$images" pull -q "mirror.gcr.io/library/$PG18"
  podman --root "$images" tag "$(podman --root "$images" images -q | head -1)" docker.io/library/postgres:18-bookworm
  # Without fuse-overlayfs a user's container finds the shared image and cannot start from it: it may not write what root's layers hold.
  printf '[storage]\ndriver = "overlay"\n[storage.options]\nadditionalimagestores = ["%s"]\n[storage.options.overlay]\nmount_program = "%s"\n' \
    "$images" /usr/bin/fuse-overlayfs > "$CACHE/user/.config/containers/storage.conf"
  printf 'unqualified-search-registries = ["docker.io"]\n' > /etc/containers/registries.conf.d/siso.conf
  chmod -R a+rX "$CACHE" "$images"
  echo "$id" > "$CACHE/list"
}

case "${1:-}" in
  baseline) baseline; named ;;
  integration)
    system; integration; named
    if [ -n "${JAVA_HOME_21_X64:-}" ] && [ -n "${GITHUB_ENV:-}" ]; then echo "JAVA_HOME=$JAVA_HOME_21_X64" >> "$GITHUB_ENV"; fi ;;
  box) box ;;
  id) echo "$id" ;;
  *) sed -n '5,7p' "$0" | cut -c 3- >&2; exit 2 ;;
esac
