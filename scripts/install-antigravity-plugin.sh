#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGIN_SRC="${REPO_ROOT}/antigravity-plugin"
PLUGIN_DST="${HOME}/.gemini/config/plugins/agy-go"

echo "==> 1. Building Agy Go Antigravity MCP App plugin..."
cd "${PLUGIN_SRC}"
if [[ ! -d node_modules ]]; then
  npm install --no-audit --no-fund
fi
npm run build

echo "==> 2. Installing plugin to ${PLUGIN_DST}..."
mkdir -p "${PLUGIN_DST}/bin" "${PLUGIN_DST}/dist" "${PLUGIN_DST}/assets" "${PLUGIN_DST}/rules"
cp "${PLUGIN_SRC}/plugin.json" "${PLUGIN_DST}/plugin.json"
cp "${PLUGIN_SRC}/mcp_config.json" "${PLUGIN_DST}/mcp_config.json"
cp "${PLUGIN_SRC}/hooks.json" "${PLUGIN_DST}/hooks.json"
cp "${PLUGIN_SRC}/assets/logo.svg" "${PLUGIN_DST}/assets/logo.svg"
for preset in "${PLUGIN_SRC}"/assets/logo-*.svg; do
  if [[ -f "${preset}" ]]; then
    cp "${preset}" "${PLUGIN_DST}/assets/$(basename "${preset}")"
  fi
done
cp "${PLUGIN_SRC}/rules/AGENTS.md" "${PLUGIN_DST}/rules/AGENTS.md"
cp "${PLUGIN_SRC}/bin/mcp-server.mjs" "${PLUGIN_DST}/bin/mcp-server.mjs"
cp "${PLUGIN_SRC}/bin/agy-sync-hook.mjs" "${PLUGIN_DST}/bin/agy-sync-hook.mjs"
cp "${PLUGIN_SRC}/bin/sync-ls-endpoint.sh" "${PLUGIN_DST}/bin/sync-ls-endpoint.sh"
if [[ -f "${PLUGIN_SRC}/bin/ensure-relay-hook.mjs" ]]; then
  cp "${PLUGIN_SRC}/bin/ensure-relay-hook.mjs" "${PLUGIN_DST}/bin/ensure-relay-hook.mjs"
fi
cp "${PLUGIN_SRC}/dist/relay.html" "${PLUGIN_DST}/dist/relay.html"
chmod +x "${PLUGIN_DST}/bin/mcp-server.mjs" "${PLUGIN_DST}/bin/agy-sync-hook.mjs" "${PLUGIN_DST}/bin/sync-ls-endpoint.sh"

echo "==> 3. Registering local Desktop Language Server endpoint & notifying Antigravity..."
if [[ -n "${ANTIGRAVITY_LS_ADDRESS:-}" && -n "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
  sh "${PLUGIN_DST}/bin/sync-ls-endpoint.sh" >/dev/null 2>&1 || true
  curl -sf -X POST \
    -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{"serverName": "agy-go_relay"}' \
    "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" >/dev/null 2>&1 \
    && echo "Refreshed agy-go_relay in running Antigravity Desktop!" \
    || echo "Note: Antigravity Desktop will discover the new plugin automatically (restart or refresh Plugins if cached)."
fi

echo "SUCCESS: Installed Agy Go plugin at ${PLUGIN_DST}"
