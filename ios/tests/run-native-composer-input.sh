#!/bin/bash
set -euo pipefail

# Runs the production composer in desktop UIKit. Requires a macOS GUI session.
ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
work_dir="$(mktemp -d -t harness-hub-composer)"
trap 'rm -rf "$work_dir"' EXIT
app="$work_dir/ComposerQA.app"
mkdir -p "$app/Contents/MacOS"

composer_source="${HARNESS_HUB_COMPOSER_SOURCE:-$ios_dir/Sources/HarnessHubApp/SelectableQuoteTextView.swift}"
{
    printf 'import SwiftUI\nimport UIKit\n'
    awk '/^\/\/ MARK: - IME-Safe Native Multiline Composer/ { copying=1 }
         /^struct NativeAssistedComposer: View/ { found=1; exit }
         copying { print }
         END { if (!found) exit 1 }' "$composer_source"
} > "$work_dir/NativeComposer.swift"

cat > "$app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>io.harnesshub.native-composer-qa</string>
    <key>CFBundleExecutable</key><string>ComposerQA</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
    <key>UIApplicationSceneManifest</key><dict>
        <key>UIApplicationSupportsMultipleScenes</key><false/>
    </dict>
</dict></plist>
EOF

xcrun swiftc -sdk "$sdk" -target "$(uname -m)-apple-ios17.0-macabi" \
    -F "$sdk/System/iOSSupport/System/Library/Frameworks" \
    -L "$sdk/System/iOSSupport/usr/lib/swift" -parse-as-library \
    "$ios_dir/Sources/HarnessHubApp/AppTheme.swift" \
    "$work_dir/NativeComposer.swift" \
    "$ios_dir/tests/test-native-composer-input.swift" \
    -o "$app/Contents/MacOS/ComposerQA"
codesign -f -s - "$app"
"$app/Contents/MacOS/ComposerQA"
