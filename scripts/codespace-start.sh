#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p .runtime/logs
if ! curl -fsS "http://127.0.0.1:${MCP_PORT:-8765}/healthz" >/dev/null 2>&1; then
  nohup npm start > .runtime/logs/server.log 2>&1 < /dev/null &
fi
for attempt in $(seq 1 45); do
  if curl -fsS "http://127.0.0.1:${MCP_PORT:-8765}/healthz" >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! curl -fsS "http://127.0.0.1:${MCP_PORT:-8765}/healthz" >/dev/null 2>&1; then
  echo "OpenBrowser MCP server did not become healthy. Check .runtime/logs/server.log" >&2
  exit 1
fi
echo "OpenBrowser MCP server is healthy."
if [[ -n "${CONTROL_PLANE_API_KEY:-}" && -n "${CONTROL_PLANE_TUNNEL_ID:-}" ]]; then
  if ! pgrep -f "[t]unnel-client run" >/dev/null 2>&1; then
    nohup bash scripts/run-tunnel.sh > .runtime/logs/tunnel.log 2>&1 < /dev/null &
  fi
  echo "Secure MCP Tunnel startup requested. Check .runtime/logs/tunnel.log for readiness."
else
  echo "Tunnel secrets are not configured; browser dashboard is available, but ChatGPT is not connected."
fi
echo "Dashboard: open forwarded Codespaces port ${DASHBOARD_PORT:-8788} (Private)."
