#!/bin/bash
set -euo pipefail

# Compiles and runs the iOS coordinator against deterministic URLSession responses on macOS.
ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
sdk="$(xcrun --sdk macosx --show-sdk-path)"
work_dir="$(mktemp -d -t harness-hub-native-refresh)"
trap 'rm -rf "$work_dir"' EXIT

xcrun swiftc -sdk "$sdk" -target "$(uname -m)-apple-ios17.0-macabi" \
    -F "$sdk/System/iOSSupport/System/Library/Frameworks" \
    -L "$sdk/System/iOSSupport/usr/lib/swift" -parse-as-library \
    "$ios_dir"/Sources/HarnessHubCore/*.swift \
    "$ios_dir/Sources/HarnessHubApp/AppTheme.swift" \
    "$ios_dir/Sources/HarnessHubApp/AppCoordinator.swift" \
    "$ios_dir/tests/test-native-refresh.swift" \
    -o "$work_dir/NativeRefreshQA"
"$work_dir/NativeRefreshQA"
