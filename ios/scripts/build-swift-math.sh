#!/usr/bin/env bash
set -euo pipefail

# Standalone build for environments with the iOS SDK but without Xcode/SwiftPM
# integration. Keep this revision in sync with HarnessHubIOS.xcodeproj.
revision=404bdc709e43d0940e27969db0d98adc6ff39c4b
compiler="$1"
sdk="$2"
target="$3"
build_dir="$4"
resource_dir="$5"
source_dir="$build_dir/source"

mkdir -p "$build_dir" "$resource_dir"
if [[ ! -d "$source_dir/.git" ]]; then
  git init -q "$source_dir"
fi
if ! git -C "$source_dir" cat-file -e "$revision^{commit}" 2>/dev/null; then
  git -C "$source_dir" fetch -q --depth 1 https://github.com/mgriebling/SwiftMath.git "$revision"
fi
git -C "$source_dir" checkout -q --detach "$revision"

cat > "$build_dir/ResourceBundle.swift" <<'SWIFT'
import Foundation
extension Bundle {
    static let module = Bundle.main
}
SWIFT

sources=()
while IFS= read -r -d '' source; do
  sources+=("$source")
done < <(find "$source_dir/Sources/SwiftMath" -name '*.swift' -print0)

build_key="$(printf '%s\n' "$revision" "$sdk" "$target" "$("$compiler" --version)")"
if [[ ! -s "$build_dir/libSwiftMath.a" || ! -s "$build_dir/SwiftMath.swiftmodule" ||
      ! -f "$build_dir/build-key" || "$(cat "$build_dir/build-key")" != "$build_key" ]]; then
  platform_args=()
  if [[ "$target" == *-macabi ]]; then
    platform_args+=(-F "$sdk/System/iOSSupport/System/Library/Frameworks")
  fi
  rm -f "$build_dir/build-key"
  "$compiler" -sdk "$sdk" -target "$target" ${platform_args[@]+"${platform_args[@]}"} \
    -swift-version 5 -O -module-name SwiftMath -emit-module -emit-library -static \
    "${sources[@]}" "$build_dir/ResourceBundle.swift" -o "$build_dir/libSwiftMath.a"
  printf '%s\n' "$build_key" > "$build_dir/build-key"
fi

fonts="$resource_dir/mathFonts.bundle"
mkdir -p "$fonts"
upstream_fonts="$source_dir/Sources/SwiftMath/mathFonts.bundle"
cp "$upstream_fonts/latinmodern-math.otf" "$upstream_fonts/latinmodern-math.plist" \
  "$upstream_fonts/GUST-FONT-LICENSE.txt" "$fonts/"
cp "$source_dir/LICENSE" "$fonts/SwiftMath-LICENSE.txt"
