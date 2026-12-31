#!/usr/bin/env bash
set -euo pipefail

ios_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo '==> iOS release: Swift core and malformed transcript regression'
swift run --package-path "$ios_dir" harness-hub-ios-verify

echo '==> iOS release: coordinator reopen, SSE updates, and interaction responses'
bash "$ios_dir/tests/run-native-refresh.sh"

echo '==> iOS release: transcript preparation and native viewport'
bash "$ios_dir/tests/run-native-transcript-preparation.sh"
bash "$ios_dir/tests/run-native-transcript-viewport.sh"

echo '==> iOS release: input and IME while the transcript updates'
bash "$ios_dir/tests/run-native-composer-transcript.sh"

echo '==> iOS release: native tab switching with slow requests'
bash "$ios_dir/tests/run-native-tab-switching.sh"
