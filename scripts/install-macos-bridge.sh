#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Agy Go Bridge"
APP_BUNDLE="/Applications/${APP_NAME}.app"
MENUBAR_DIR="${REPO_ROOT}/macos-menubar"
ICON_SRC="${REPO_ROOT}/ios-app/AgyGo/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
LOG_FILE="${HOME}/Library/Logs/agy-go-bridge.log"
NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"
USER_UID="$(id -u)"

echo "==> 1. Building macOS Menu Bar app (release)..."
cd "${MENUBAR_DIR}"
swift build -c release
BIN_PATH="$(swift build -c release --show-bin-path)/AgyBridgeMenuBar"

echo "==> 2. Generating AppIcon.icns..."
TMP_ICONSET="$(mktemp -d)/AppIcon.iconset"
mkdir -p "${TMP_ICONSET}"
if [[ -f "${ICON_SRC}" ]]; then
  for sz in 16 32 128 256 512; do
    sips -z "${sz}" "${sz}" "${ICON_SRC}" --out "${TMP_ICONSET}/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z "${sz2}" "${sz2}" "${ICON_SRC}" --out "${TMP_ICONSET}/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  ICNS_TMP="$(mktemp -d)/AppIcon.icns"
  iconutil -c icns "${TMP_ICONSET}" -o "${ICNS_TMP}"
fi

echo "==> 3. Packaging ${APP_BUNDLE}..."
rm -rf "${APP_BUNDLE}"
mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${APP_BUNDLE}/Contents/Resources"
cp "${BIN_PATH}" "${APP_BUNDLE}/Contents/MacOS/AgyBridgeMenuBar"
chmod +x "${APP_BUNDLE}/Contents/MacOS/AgyBridgeMenuBar"
if [[ -n "${ICNS_TMP:-}" && -f "${ICNS_TMP}" ]]; then
  cp "${ICNS_TMP}" "${APP_BUNDLE}/Contents/Resources/AppIcon.icns"
  rm -rf "$(dirname "${ICNS_TMP}")"
fi
rm -rf "$(dirname "${TMP_ICONSET}")"

cat > "${APP_BUNDLE}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>Agy Go Bridge</string>
  <key>CFBundleExecutable</key>
  <string>AgyBridgeMenuBar</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.agygo.bridge.menubar</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Agy Go Bridge</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>AgyRepoPath</key>
  <string>${REPO_ROOT}</string>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "${APP_BUNDLE}"

echo "==> 4. Ensuring shared Antigravity CLI server & installing LaunchAgents..."
AGY_BIN="$(command -v agy || echo "${HOME}/.local/bin/agy")"
if [[ -x "${AGY_BIN}" ]]; then
  "${AGY_BIN}" server start >/dev/null 2>&1 || true
fi
mkdir -p "${LAUNCH_AGENTS_DIR}" "$(dirname "${LOG_FILE}")"

# Clean up any legacy manual node bridge / orphan dns-sd holding our service
pkill -f "bridge-node/src/index.ts" 2>/dev/null || true
pkill -f "src/index.ts start --port 47831" 2>/dev/null || true
pkill -f "dns-sd -R .* _agy-remote._tcp" 2>/dev/null || true
sleep 0.4

BRIDGE_PLIST="${LAUNCH_AGENTS_DIR}/com.agygo.bridge.plist"
cat > "${BRIDGE_PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agygo.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>--experimental-strip-types</string>
    <string>${REPO_ROOT}/bridge-node/src/index.ts</string>
    <string>start</string>
    <string>--port</string>
    <string>47831</string>
    <string>--no-tls</string>
    <string>--workspace</string>
    <string>${REPO_ROOT}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${REPO_ROOT}/bridge-node</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:${HOME}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key>
    <string>${HOME}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
PLIST

MENUBAR_PLIST="${LAUNCH_AGENTS_DIR}/com.agygo.menubar.plist"
cat > "${MENUBAR_PLIST}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agygo.menubar</string>
  <key>ProgramArguments</key>
  <array>
    <string>${APP_BUNDLE}/Contents/MacOS/AgyBridgeMenuBar</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/${USER_UID}/com.agygo.bridge" 2>/dev/null || true
launchctl bootout "gui/${USER_UID}/com.agygo.menubar" 2>/dev/null || true
sleep 0.8
for attempt in 1 2 3; do
  if launchctl bootstrap "gui/${USER_UID}" "${BRIDGE_PLIST}" 2>/dev/null; then
    break
  fi
  sleep 0.6
done
launchctl kickstart -k "gui/${USER_UID}/com.agygo.bridge"
for attempt in 1 2 3; do
  if launchctl bootstrap "gui/${USER_UID}" "${MENUBAR_PLIST}" 2>/dev/null; then
    break
  fi
  sleep 0.6
done
launchctl kickstart -k "gui/${USER_UID}/com.agygo.menubar"

echo "==> Waiting for Agy Go Bridge health check..."
for i in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:47831/v1/admin/status" >/dev/null 2>&1; then
    echo "SUCCESS: Agy Go Bridge daemon + Menu Bar app installed and running!"
    curl -fsS "http://127.0.0.1:47831/v1/admin/status" | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("  Host     :", d.hostName, "("+d.hostId+")"); console.log("  LAN      :", d.lanIp+":"+d.httpPort); console.log("  Tailscale:", d.tailscaleIp || "N/A"); console.log("  PIN      :", d.pairingCode); console.log("  DeepLink :", d.pairingDeepLink);'
    exit 0
  fi
  sleep 0.4
done

echo "WARNING: Bridge did not respond in time. Check ${LOG_FILE}"
tail -n 30 "${LOG_FILE}" || true
exit 1
