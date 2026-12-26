#!/bin/bash
set -euo pipefail

# Hosts the production SwiftUI shell and its native tab controller in Catalyst.
ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
source_dir="${HARNESS_HUB_NATIVE_SOURCE_DIR:-$ios_dir/Sources}"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
target="$(uname -m)-apple-ios17.0-macabi"
work_dir="$(mktemp -d -t harness-hub-native-tabs)"
trap 'rm -rf "$work_dir"' EXIT
app="$work_dir/NativeTabQA.app"
app_sources="$work_dir/HarnessHubApp"
mkdir -p "$app/Contents/MacOS" "$app_sources"
cp "$ios_dir/tests/test-native-tab-switching.swift" "$work_dir/NativeTabQA.swift"

for source in "$source_dir"/HarnessHubApp/*.swift; do
    # The test owns UIApplication's entry point. The CLT SDK ships SwiftUI.State as
    # a property wrapper but omits the optional SwiftUIMacros plugin.
    sed -e '/^@main$/d' -e 's/@State /@SwiftUICatalystState /g' \
        "$source" > "$app_sources/$(basename "$source")"
done

cat > "$app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>io.harnesshub.native-tab-switching-qa</string>
    <key>CFBundleExecutable</key><string>NativeTabQA</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
    <key>UIApplicationSceneManifest</key><dict>
        <key>UIApplicationSupportsMultipleScenes</key><false/>
    </dict>
</dict></plist>
EOF

math_cache="${HARNESS_HUB_MATH_TEST_CACHE:-$work_dir/SwiftMath}"
bash "$ios_dir/scripts/build-swift-math.sh" "$(xcrun --find swiftc)" "$sdk" "$target" \
    "$math_cache" "$app/Contents/Resources"

xcrun swiftc -sdk "$sdk" -target "$target" \
    -F "$sdk/System/iOSSupport/System/Library/Frameworks" \
    -L "$sdk/System/iOSSupport/usr/lib/swift" -parse-as-library \
    -I "$math_cache" -L "$math_cache" -lSwiftMath \
    "$source_dir"/HarnessHubCore/*.swift "$app_sources"/*.swift \
    "$work_dir/NativeTabQA.swift" \
    -o "$app/Contents/MacOS/NativeTabQA"
codesign -f -s - "$app"
"$app/Contents/MacOS/NativeTabQA"
