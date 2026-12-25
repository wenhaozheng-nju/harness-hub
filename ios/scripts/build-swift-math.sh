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

build_key="$(printf '%s\n' "$revision" "$sdk" "$target" "$("$compiler" --version)")"
if [[ "$target" == *-apple-ios* && "$target" != *-macabi ]]; then
  build_key="$build_key:graphics-c-api"
fi
if [[ ! -s "$build_dir/libSwiftMath.a" || ! -s "$build_dir/SwiftMath.swiftmodule" ||
      ! -f "$build_dir/build-key" || "$(cat "$build_dir/build-key")" != "$build_key" ]]; then
  platform_args=()
  display_source="$source_dir/Sources/SwiftMath/MathRender/MTMathListDisplay.swift"
  if [[ "$target" == *-macabi ]]; then
    platform_args+=(-F "$sdk/System/iOSSupport/System/Library/Frameworks")
  elif [[ "$target" == *-apple-ios* ]]; then
    # Standalone SDKs may omit Swift CoreGraphics overlay symbols. Use their
    # equivalent public C entry points for the dependency's drawing calls.
    cat > "$build_dir/module.modulemap" <<'MAP'
module SwiftMathGraphicsCompat {
    header "GraphicsCompat.h"
    export *
}
MAP
    cat > "$build_dir/GraphicsCompat.h" <<'HEADER'
#include <CoreGraphics/CoreGraphics.h>

static inline void SwiftMathSetTextPosition(CGContextRef context, CGPoint point) {
    CGContextSetTextPosition(context, point.x, point.y);
}
static inline void SwiftMathFillPath(CGContextRef context) {
    CGContextFillPath(context);
}
static inline void SwiftMathSetLineDash(CGContextRef context, const CGFloat *lengths, size_t count) {
    CGContextSetLineDash(context, 0, lengths, count);
}
static inline void SwiftMathMoveTo(CGContextRef context, CGPoint point) {
    CGContextMoveToPoint(context, point.x, point.y);
}
static inline void SwiftMathLineTo(CGContextRef context, CGPoint point) {
    CGContextAddLineToPoint(context, point.x, point.y);
}
HEADER
    {
      printf 'import SwiftMathGraphicsCompat\n'
      printf 'private func _SwiftMathSetLineDash(_ context: CGContext, _ lengths: [CGFloat]) {\n'
      printf '    lengths.withUnsafeBufferPointer { SwiftMathSetLineDash(context, $0.baseAddress, $0.count) }\n'
      printf '}\n'
      sed -E \
        -e 's/context\.textPosition = (.*)/SwiftMathSetTextPosition(context, \1)/' \
        -e 's/context\.fillPath\(\)/SwiftMathFillPath(context)/' \
        -e 's/context\.setLineDash\(phase: 0, lengths: (\[[^]]+\])\)/_SwiftMathSetLineDash(context, \1)/' \
        -e 's/context\.move\(to: ([^)]+)\)/SwiftMathMoveTo(context, \1)/' \
        -e 's/context\.addLine\(to: ([^)]+)\)/SwiftMathLineTo(context, \1)/' \
        "$display_source"
    } > "$build_dir/MTMathListDisplay.swift"
    display_source="$build_dir/MTMathListDisplay.swift"
    platform_args+=(-I "$build_dir")
  fi
  sources=("$display_source")
  while IFS= read -r -d '' source; do
    sources+=("$source")
  done < <(find "$source_dir/Sources/SwiftMath" -name '*.swift' ! -name 'MTMathListDisplay.swift' -print0)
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
