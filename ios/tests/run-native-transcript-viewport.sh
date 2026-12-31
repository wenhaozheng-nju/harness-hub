#!/bin/bash
set -euo pipefail

# Runs the production SwiftUI viewport in UIKit through Mac Catalyst.
ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
work_dir="$(mktemp -d -t harness-hub-viewport)"
trap 'rm -rf "$work_dir"' EXIT
app="$work_dir/TranscriptViewportQA.app"
mkdir -p "$app/Contents/MacOS"

awk '/^\/\/ MARK: - Shared Internal Helpers/ { print "#endif"; found=1; exit }
     !/^public typealias NativeSessionConsoleView/ { print }
     END { if (!found) exit 1 }' \
    "$ios_dir/Sources/HarnessHubApp/NativeSessionConsoleView.swift" > "$work_dir/NativeTranscriptViewport.swift"

cat > "$app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>io.harnesshub.native-transcript-qa</string>
    <key>CFBundleExecutable</key><string>TranscriptViewportQA</string>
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
    "$ios_dir"/Sources/HarnessHubCore/*.swift \
    "$work_dir/NativeTranscriptViewport.swift" \
    "$ios_dir/tests/test-native-transcript-viewport.swift" \
    -o "$app/Contents/MacOS/TranscriptViewportQA"
codesign -f -s - "$app"
"$app/Contents/MacOS/TranscriptViewportQA"
