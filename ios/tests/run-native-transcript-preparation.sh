#!/bin/bash
set -euo pipefail

ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
source_dir="${HARNESS_HUB_NATIVE_SOURCE_DIR:-$ios_dir/Sources}"
work_dir="$(mktemp -d -t harness-hub-transcript-preparation)"
trap 'rm -rf "$work_dir"' EXIT
source="$source_dir/HarnessHubApp/NativeSessionConsoleView.swift"

# Compile the production async view method against deterministic state and plan inputs.
{
    printf 'extension TranscriptPreparationFixture {\n'
    awk '/^    private func prepareTranscript\(for key: TranscriptRevisionKey\) async/ { copying=1; sub(/private /, "") }
         copying { print }
         copying && /^    }/ { found=1; exit }
         END { if (!found) exit 1 }' "$source"
    printf '}\n'
} > "$work_dir/PrepareTranscript.swift"

sdk="$(xcrun --sdk macosx --show-sdk-path)"
xcrun swiftc -sdk "$sdk" -target "$(uname -m)-apple-ios17.0-macabi" \
    -L "$sdk/System/iOSSupport/usr/lib/swift" -parse-as-library \
    "$work_dir/PrepareTranscript.swift" "$ios_dir/tests/test-native-transcript-preparation.swift" \
    -o "$work_dir/NativeTranscriptPreparationQA"
"$work_dir/NativeTranscriptPreparationQA"
