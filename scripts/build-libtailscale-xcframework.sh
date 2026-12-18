#!/usr/bin/env bash
set -euo pipefail

# Builds TailscaleKit.xcframework (ios-arm64 + ios-arm64_x86_64-simulator) from tailscale/libtailscale
# using a space-free temporary directory so Go/Makefile CC flags never split on spaces.

export PATH="/opt/homebrew/bin:/usr/local/go/bin:$HOME/go/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC_DIR="$ROOT_DIR/third_party/libtailscale"
OUT_DIR="$ROOT_DIR/ios-app/Frameworks"
BUILD_TMP="/tmp/agy-libtailscale-build"

if ! command -v go >/dev/null 2>&1; then
  echo "Error: Go toolchain not found in PATH. Install via 'brew install go'." >&2
  exit 1
fi

if [ ! -d "$SRC_DIR" ]; then
  mkdir -p "$(dirname "$SRC_DIR")"
  git clone --depth 1 https://github.com/tailscale/libtailscale.git "$SRC_DIR"
fi

echo "==> Copying libtailscale into space-free build dir: $BUILD_TMP"
rm -rf "$BUILD_TMP"
cp -R "$SRC_DIR" "$BUILD_TMP"

echo "==> Building TailscaleKit.xcframework (iOS Device + iOS Simulator)..."
cd "$BUILD_TMP/swift"
make ios-fat

mkdir -p "$OUT_DIR"
rm -rf "$OUT_DIR/TailscaleKit.xcframework"
cp -R "$BUILD_TMP/swift/build/Build/Products/Release-iphonefat/TailscaleKit.xcframework" "$OUT_DIR/TailscaleKit.xcframework"

# Inject App Store PrivacyInfo.xcprivacy into each framework slice to avoid ITMS-91053
for slice in "$OUT_DIR/TailscaleKit.xcframework"/*/TailscaleKit.framework; do
  if [ -d "$slice" ] && [ ! -f "$slice/PrivacyInfo.xcprivacy" ]; then
    cat > "$slice/PrivacyInfo.xcprivacy" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSPrivacyTracking</key>
	<false/>
	<key>NSPrivacyTrackingDomains</key>
	<array/>
	<key>NSPrivacyCollectedDataTypes</key>
	<array/>
	<key>NSPrivacyAccessedAPITypes</key>
	<array>
		<dict>
			<key>NSPrivacyAccessedAPIType</key>
			<string>NSPrivacyAccessedAPICategoryFileTimestamp</string>
			<key>NSPrivacyAccessedAPITypeReasons</key>
			<array>
				<string>C617.1</string>
			</array>
		</dict>
		<dict>
			<key>NSPrivacyAccessedAPIType</key>
			<string>NSPrivacyAccessedAPICategorySystemBootTime</string>
			<key>NSPrivacyAccessedAPITypeReasons</key>
			<array>
				<string>35F9.1</string>
			</array>
		</dict>
	</array>
</dict>
</plist>
EOF
  fi
done

echo "==> Successfully installed $OUT_DIR/TailscaleKit.xcframework"
ls -la "$OUT_DIR/TailscaleKit.xcframework"
