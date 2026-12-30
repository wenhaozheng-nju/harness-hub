#!/bin/bash
set -euo pipefail

# Requires a macOS GUI session to host the production voice control in Catalyst.
ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
source_dir="${HARNESS_HUB_NATIVE_SOURCE_DIR:-$ios_dir/Sources}"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
work_dir="$(mktemp -d -t harness-hub-voice-lifecycle)"
trap 'rm -rf "$work_dir"' EXIT
app="$work_dir/VoiceLifecycleQA.app"
mkdir -p "$app/Contents/MacOS"

# Time the real deactivation call without changing when it is reached.
awk '/^    deinit \{/ { print; print "        VoiceLifecycleProbe.shared.discardedController()"; discarded=1; next }
     /try\? .*\.setActive\(false,/ {
         print "        let deactivationStart = DispatchTime.now().uptimeNanoseconds"
         print
         print "        VoiceLifecycleProbe.shared.deactivated(since: deactivationStart)"
         deactivated=1
         next
     }
     { print }
     END { if (!discarded || !deactivated) exit 1 }' \
    "$source_dir/HarnessHubApp/NativeVoiceInput.swift" > "$work_dir/NativeVoiceInput.swift"

awk '/^private struct HubOpenArtifactEnvironmentKey/ { print "#endif"; exit } { print }' \
    "$source_dir/HarnessHubApp/AppTheme.swift" > "$work_dir/AppTheme.swift"
awk '1; /^}/ { exit }' "$source_dir/HarnessHubCore/HubSecondaryModels.swift" > "$work_dir/HubJSON.swift"

cat > "$app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>io.harnesshub.native-voice-lifecycle-qa</string>
    <key>CFBundleExecutable</key><string>VoiceLifecycleQA</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
    <key>UIApplicationSceneManifest</key><dict>
        <key>UIApplicationSupportsMultipleScenes</key><false/>
    </dict>
</dict></plist>
EOF

xcrun swiftc -sdk "$sdk" -target "$(uname -m)-apple-ios17.0-macabi" -swift-version 6 \
    -F "$sdk/System/iOSSupport/System/Library/Frameworks" \
    -L "$sdk/System/iOSSupport/usr/lib/swift" -parse-as-library \
    "$source_dir/HarnessHubCore/VoiceInputModels.swift" \
    "$work_dir/AppTheme.swift" "$work_dir/HubJSON.swift" "$work_dir/NativeVoiceInput.swift" \
    "$ios_dir/tests/test-native-voice-lifecycle.swift" -o "$app/Contents/MacOS/VoiceLifecycleQA"
codesign -f -s - "$app"
"$app/Contents/MacOS/VoiceLifecycleQA"
