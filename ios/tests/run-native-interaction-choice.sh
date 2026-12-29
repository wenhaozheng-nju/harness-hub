#!/bin/bash
set -euo pipefail

# Hosts the production question sheet in Mac Catalyst and activates its actual accessible buttons.
ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
work_dir="$(mktemp -d -t harness-hub-choice)"
app_pid=""
cleanup() {
    if [[ -n "$app_pid" ]]; then kill "$app_pid" 2>/dev/null || true; fi
    rm -rf "$work_dir"
}
trap cleanup EXIT
app="$work_dir/NativeInteractionChoiceQA.app"
mkdir -p "$app/Contents/MacOS"

{
    printf 'import SwiftUI\nimport UIKit\n'
    awk '/^\/\/ MARK: - Full 4-Kind Pending Interaction Dock/ { copying=1 }
         /^\/\/ MARK: - Isolated Copy Button/ { found=1; exit }
         copying {
             sub(/^private struct PendingInteractionsSheet/, "struct PendingInteractionsSheet")
             gsub(/@State /, "@SwiftUICatalystState ")
             print
         }
         END { if (!found) exit 1 }' \
        "${HARNESS_HUB_INTERACTION_SOURCE:-$ios_dir/Sources/HarnessHubApp/NativeSessionConsoleView.swift}"
} > "$work_dir/PendingInteractions.swift"

cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>io.harnesshub.native-choice-qa</string>
    <key>CFBundleExecutable</key><string>NativeInteractionChoiceQA</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
    <key>UIApplicationSceneManifest</key><dict>
        <key>UIApplicationSupportsMultipleScenes</key><false/>
    </dict>
</dict></plist>
PLIST

xcrun swiftc -sdk "$sdk" -target "$(uname -m)-apple-ios17.0-macabi" \
    -F "$sdk/System/iOSSupport/System/Library/Frameworks" \
    -L "$sdk/System/iOSSupport/usr/lib/swift" -parse-as-library \
    "$ios_dir"/Sources/HarnessHubCore/*.swift \
    "$ios_dir/Sources/HarnessHubApp/AppCoordinator.swift" \
    "$ios_dir/Sources/HarnessHubApp/AppTheme.swift" \
    "$work_dir/PendingInteractions.swift" "$ios_dir/tests/test-native-interaction-choice.swift" \
    -o "$app/Contents/MacOS/NativeInteractionChoiceQA"
xcrun swiftc -sdk "$sdk" "$ios_dir/tests/drive-native-interaction-choice.swift" -o "$work_dir/ChoiceDriver"
codesign -f -s - "$app"

for mode in question form; do
    receipt="$work_dir/$mode.json"
    HUB_CHOICE_QA_MODE="$mode" HUB_CHOICE_QA_RECEIPT="$receipt" "$app/Contents/MacOS/NativeInteractionChoiceQA" &
    app_pid=$!
    "$work_dir/ChoiceDriver" "$app_pid" "$mode" "$receipt"
    kill "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
    app_pid=""
done
