#!/bin/bash
set -euo pipefail

# Exercise the production UIKit view using the desktop UIKit runtime. Requires
# a signed-in macOS GUI session. Hardware iPad events are tested on device.
ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
if [[ ! -d "$sdk/System/iOSSupport/System/Library/Frameworks/UIKit.framework" ]]; then
    echo "The macOS SDK does not contain the UIKit Catalyst framework" >&2
    exit 1
fi

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/harness-hub-selection.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT
app="$work_dir/SelectionQA.app"
mkdir -p "$app/Contents/MacOS"

# Compile the rendering and selection views. The test replaces the unrelated authenticated image loader.
awk '/^\/\/ MARK: - User Quote Card View/ { print "#endif"; found=1; exit }
     { sub(/@State /, "@SwiftUICatalystState "); print }
     END { if (!found) exit 1 }' \
    "$ios_dir/Sources/HarnessHubApp/SelectableQuoteTextView.swift" > "$work_dir/SelectableQuoteTextView.swift"

cat > "$app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>io.harnesshub.native-selection-qa</string>
    <key>CFBundleExecutable</key><string>SelectionQA</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleName</key><string>Harness Hub Selection QA</string>
    <key>LSUIElement</key><true/>
    <key>UIApplicationSceneManifest</key><dict>
        <key>UIApplicationSupportsMultipleScenes</key><false/>
    </dict>
</dict></plist>
EOF

target="$(uname -m)-apple-ios17.0-macabi"
math_cache="${HARNESS_HUB_MATH_TEST_CACHE:-$work_dir/SwiftMath}"
bash "$ios_dir/scripts/build-swift-math.sh" "$(xcrun --find swiftc)" "$sdk" "$target" \
    "$math_cache" "$app/Contents/Resources"

xcrun swiftc -sdk "$sdk" -target "$target" \
    -F "$sdk/System/iOSSupport/System/Library/Frameworks" \
    -L "$sdk/System/iOSSupport/usr/lib/swift" -parse-as-library \
    -I "$math_cache" -L "$math_cache" -lSwiftMath \
    "$ios_dir/Sources/HarnessHubCore/MarkdownAndDiffModels.swift" \
    "$ios_dir/Sources/HarnessHubCore/QuoteReplyModels.swift" \
    "$ios_dir/Sources/HarnessHubApp/MarkdownMath.swift" \
    "$ios_dir/Sources/HarnessHubApp/MarkdownTableView.swift" \
    "$ios_dir/Sources/HarnessHubApp/AppTheme.swift" \
    "$work_dir/SelectableQuoteTextView.swift" \
    "$ios_dir/tests/test-native-text-selection.swift" \
    -o "$app/Contents/MacOS/SelectionQA"
codesign -f -s - "$app"
"$app/Contents/MacOS/SelectionQA"
