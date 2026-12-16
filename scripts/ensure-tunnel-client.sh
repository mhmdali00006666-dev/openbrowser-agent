#!/usr/bin/env bash
set -euo pipefail
VERSION="${TUNNEL_CLIENT_VERSION:-0.0.23}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="$ROOT/.runtime/bin"
mkdir -p "$BIN_DIR"
if [[ -x "$BIN_DIR/tunnel-client" ]]; then
  "$BIN_DIR/tunnel-client" --version
  exit 0
fi
case "$(uname -m)" in
  x86_64|amd64) ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) echo "Unsupported CPU architecture: $(uname -m)" >&2; exit 1 ;;
esac
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
NAME="tunnel-client-v${VERSION}-linux-${ARCH}.zip"
BASE="https://github.com/openai/tunnel-client/releases/download/v${VERSION}"
curl -fsSL "$BASE/$NAME" -o "$WORK/$NAME"
curl -fsSL "$BASE/SHA256SUMS.txt" -o "$WORK/SHA256SUMS.txt"
grep -E "[[:space:]]$NAME$" "$WORK/SHA256SUMS.txt" > "$WORK/checksum.txt"
if [[ ! -s "$WORK/checksum.txt" ]]; then echo "No checksum entry found for $NAME" >&2; exit 1; fi
(cd "$WORK" && sha256sum -c checksum.txt)
mkdir "$WORK/unpacked"
unzip -q "$WORK/$NAME" -d "$WORK/unpacked"
FOUND="$(find "$WORK/unpacked" -type f -name tunnel-client -print -quit)"
if [[ -z "$FOUND" ]]; then echo "tunnel-client binary not found in release archive." >&2; exit 1; fi
install -m 0755 "$FOUND" "$BIN_DIR/tunnel-client"
"$BIN_DIR/tunnel-client" --version
