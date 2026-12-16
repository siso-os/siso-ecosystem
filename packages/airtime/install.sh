#!/usr/bin/env bash
# Standalone zero-dependency installer for `siso-air` (@siso/ecosystem/airtime).
# Works on macOS (Apple Silicon / Intel) and Linux with Node >= 22.6.
#
# Usage:
#   bash install.sh                          # sparse-fetch from siso-os/siso-ecosystem
#   bash install.sh --from /path/to/repo     # install from local checkout
#   bash install.sh --ref feat/airtime-wifi-os
set -euo pipefail

REPO="${SISO_AIR_REPO:-https://github.com/siso-os/siso-ecosystem.git}"
REF="${SISO_AIR_REF:-main}"
FROM_DIR=""
INSTALL_DIR="${SISO_AIR_HOME:-$HOME/.local/share/siso-airtime}"
BIN_DIR="${SISO_AIR_BIN:-$HOME/.local/bin}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from) FROM_DIR="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --bin) BIN_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "install.sh: unknown arg: $1" >&2; exit 2 ;;
  esac
done

pick_node() {
  for cand in /opt/homebrew/bin/node "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node"; do
    [[ -n "$cand" && -x "$cand" ]] || continue
    local maj
    maj="$("$cand" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
    if [[ "$maj" -ge 22 ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(pick_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "siso-air install: Node.js >= 22 is required (for native TypeScript execution)." >&2
  exit 1
fi

TMP_CLONE=""
cleanup() {
  if [[ -n "$TMP_CLONE" && -d "$TMP_CLONE" ]]; then
    rm -rf "$TMP_CLONE"
  fi
}
trap cleanup EXIT

SRC_ROOT="$FROM_DIR"
if [[ -z "$SRC_ROOT" ]]; then
  TMP_CLONE="$(mktemp -d)"
  git clone --quiet --depth 1 --filter=blob:none --sparse --branch "$REF" "$REPO" "$TMP_CLONE"
  git -C "$TMP_CLONE" sparse-checkout set --cone packages/airtime packages/contract bin
  SRC_ROOT="$TMP_CLONE"
fi

for req in "$SRC_ROOT/packages/airtime/index.ts" "$SRC_ROOT/packages/contract/index.ts" "$SRC_ROOT/bin/siso-air.ts"; do
  if [[ ! -f "$req" ]]; then
    echo "siso-air install: missing required file: $req" >&2
    exit 1
  fi
done

mkdir -p "$INSTALL_DIR/packages/airtime" "$INSTALL_DIR/packages/contract" "$INSTALL_DIR/bin" "$BIN_DIR"
cp -R "$SRC_ROOT/packages/airtime/." "$INSTALL_DIR/packages/airtime/"
cp -R "$SRC_ROOT/packages/contract/." "$INSTALL_DIR/packages/contract/"
cp "$SRC_ROOT/bin/siso-air.ts" "$INSTALL_DIR/bin/siso-air.ts"
printf '{"name":"@siso/airtime-runtime","type":"module"}\n' > "$INSTALL_DIR/package.json"

rm -f "$BIN_DIR/siso-air"
cat > "$BIN_DIR/siso-air" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$INSTALL_DIR/bin/siso-air.ts" "\$@"
EOF
chmod +x "$BIN_DIR/siso-air"

echo "Installed siso-air -> $BIN_DIR/siso-air (runtime: $INSTALL_DIR, node: $("$NODE_BIN" -v))"
help_out="$("$BIN_DIR/siso-air" --help)"
printf '%s\n' "$help_out" | sed -n '1,4p'
