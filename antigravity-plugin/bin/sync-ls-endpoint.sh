#!/usr/bin/env sh
# Agy Go Local Desktop Language Server Endpoint Registrar
# Persists the official ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN into
# ~/.agy-go-bridge/ls-endpoint.json (mode 0600) strictly locally — secrets are NEVER printed.
set -eu

if [ -z "${ANTIGRAVITY_LS_ADDRESS:-}" ] || [ -z "${ANTIGRAVITY_CSRF_TOKEN:-}" ]; then
  echo "skipped"
  exit 0
fi

BRIDGE_DIR="${AGY_BRIDGE_DATA_DIR:-$HOME/.agy-go-bridge}"
TARGET="${BRIDGE_DIR}/ls-endpoint.json"
TMP="${TARGET}.$$.tmp"

umask 077
mkdir -p "$BRIDGE_DIR"
chmod 700 "$BRIDGE_DIR" 2>/dev/null || true

NODE_BIN="/opt/homebrew/bin/node"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi

if [ -n "$NODE_BIN" ]; then
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const tmp = process.argv[1];
    const target = process.argv[2];
    const payload = {
      address: process.env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN,
      updatedAtMs: Date.now()
    };
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, target);
  ' "$TMP" "$TARGET"
else
  NOW_MS="$(date +%s)000"
  printf '{"address":"%s","csrfToken":"%s","updatedAtMs":%s}\n' \
    "$ANTIGRAVITY_LS_ADDRESS" "$ANTIGRAVITY_CSRF_TOKEN" "$NOW_MS" > "$TMP"
  chmod 600 "$TMP" 2>/dev/null || true
  mv "$TMP" "$TARGET"
fi

echo "ok"
