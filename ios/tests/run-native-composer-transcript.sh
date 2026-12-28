#!/bin/bash
set -euo pipefail

# Runs the production composer and scroll viewport through desktop UIKit.
ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
source_dir="${HARNESS_HUB_NATIVE_SOURCE_DIR:-$ios_dir/Sources}"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
work_dir="$(mktemp -d -t harness-hub-composer-transcript)"
trap 'rm -rf "$work_dir"' EXIT
app="$work_dir/ComposerTranscriptQA.app"
mkdir -p "$app/Contents/MacOS"

{
    printf 'import Combine\nimport Foundation\nimport Observation\n'
    awk '/^public final class HubComposerState/ { print "@MainActor"; copying=1 }
         copying { print }
         copying && /^}/ { found=1; exit }
         END { if (!found) exit 1 }' "$source_dir/HarnessHubApp/AppCoordinator.swift"
} > "$work_dir/HubComposerState.swift"

{
    printf 'import SwiftUI\nimport UIKit\n'
    awk '/^\/\/ MARK: - IME-Safe Native Multiline Composer/ { copying=1 }
         copying { print }
         copying && /^#endif/ { found=1; exit }
         END { if (!found) exit 1 }' "$source_dir/HarnessHubApp/SelectableQuoteTextView.swift" \
        | sed -e '$d' -e 's/@State /@SwiftUICatalystState /'
} > "$work_dir/NativeComposer.swift"

{
    printf 'import Foundation\n'
    awk '/^(public )?enum HubJSON / { copying=1; json=1 }
         json && /^}/ { print; copying=0; json=0; foundJSON=1; next }
         /^public struct HubComposerTrigger/ { copying=1 }
         /^\/\/ MARK: - 6\. Unified Assistant/ { found=1; exit }
         copying { print }
         END { if (!found || !foundJSON) exit 1 }' "$source_dir/HarnessHubCore/HubSecondaryModels.swift"
} > "$work_dir/ComposerModels.swift"

awk '/^\/\/ MARK: - Shared Internal Helpers/ { print "#endif"; found=1; exit }
     !/^public typealias NativeSessionConsoleView/ { print }
     END { if (!found) exit 1 }' \
    "$source_dir/HarnessHubApp/NativeSessionConsoleView.swift" > "$work_dir/NativeTranscriptViewport.swift"

cat > "$app/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>io.harnesshub.native-composer-transcript-qa</string>
    <key>CFBundleExecutable</key><string>ComposerTranscriptQA</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
    <key>UIApplicationSceneManifest</key><dict>
        <key>UIApplicationSupportsMultipleScenes</key><false/>
    </dict>
</dict></plist>
EOF

compiler_flags=()
if grep -q '^public final class HubComposerState: ObservableObject' "$work_dir/HubComposerState.swift"; then
    compiler_flags+=(-D BUILD16_COMPOSER)
elif grep -q '^    let draft: Draft$' "$work_dir/NativeComposer.swift"; then
    compiler_flags+=(-D ASSISTED_COMPOSER_DRAFT)
fi
xcrun swiftc -sdk "$sdk" -target "$(uname -m)-apple-ios17.0-macabi" \
    -F "$sdk/System/iOSSupport/System/Library/Frameworks" \
    -L "$sdk/System/iOSSupport/usr/lib/swift" -parse-as-library \
    ${compiler_flags[@]+"${compiler_flags[@]}"} \
    "$source_dir/HarnessHubApp/AppTheme.swift" \
    "$work_dir/HubComposerState.swift" "$work_dir/NativeComposer.swift" \
    "$work_dir/ComposerModels.swift" "$work_dir/NativeTranscriptViewport.swift" \
    "$ios_dir/tests/test-native-composer-transcript.swift" \
    -o "$app/Contents/MacOS/ComposerTranscriptQA"
codesign -f -s - "$app"
"$app/Contents/MacOS/ComposerTranscriptQA"
