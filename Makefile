.PHONY: bridge bridge-demo relay test-backend macos-build plugin-install desktop-install tailscale-xcframework ios-gen ios-build ios-test

tailscale-xcframework:
	bash scripts/build-libtailscale-xcframework.sh

bridge:
	cd bridge-node && node src/index.ts start --workspace "$(PWD)"

bridge-demo:
	cd bridge-node && node src/index.ts start --workspace "$(PWD)" --demo

relay:
	cd relay-edge && node src/server.ts

test-backend:
	cd bridge-node && node --test test/bridge.test.ts
	cd relay-edge && node --test test/relay.test.ts

macos-build:
	cd macos-menubar && swift build -c release

plugin-install:
	bash scripts/install-antigravity-plugin.sh

desktop-install: plugin-install
	bash scripts/install-macos-bridge.sh

ios-gen:
	cd ios-app && xcodegen generate

ios-build: ios-gen
	xcodebuild -project ios-app/AgyGo.xcodeproj -scheme AgyGo -destination 'platform=iOS Simulator,name=iPhone 17' CODE_SIGNING_ALLOWED=NO build

ios-test: ios-gen
	xcodebuild -project ios-app/AgyGo.xcodeproj -scheme AgyGo -destination 'platform=iOS Simulator,name=iPhone 17' CODE_SIGNING_ALLOWED=NO test
