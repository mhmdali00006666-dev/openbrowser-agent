#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
: "${CONTROL_PLANE_API_KEY:?Set CONTROL_PLANE_API_KEY as a Codespaces secret}"
: "${CONTROL_PLANE_TUNNEL_ID:?Set CONTROL_PLANE_TUNNEL_ID as a Codespaces secret}"
export MCP_SERVER_URL="http://127.0.0.1:${MCP_PORT:-8765}/mcp"
bash scripts/ensure-tunnel-client.sh
BIN="$ROOT/.runtime/bin/tunnel-client"
"$BIN" doctor --explain
exec "$BIN" run --log.level=info --log.format=struct-text
