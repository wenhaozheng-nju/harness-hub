#!/usr/bin/env python3
"""Zero-dependency 1024x1024 PNG icon generator for HarnessHubIOS."""
from __future__ import annotations

import math
from pathlib import Path
import struct
import zlib

OUT_DIR = Path(__file__).resolve().parents[1] / "Resources"
OUT_PATH = OUT_DIR / "Assets.xcassets" / "AppIcon.appiconset" / "AppIcon-1024.png"
BUNDLE_ICONS_DIR = OUT_DIR / "Icons"
SPRINGBOARD_SPECS = [
    ("AppIcon60x60@2x.png", 120),
    ("AppIcon60x60@3x.png", 180),
    ("AppIcon76x76@2x~ipad.png", 152),
    ("AppIcon83.5x83.5@2x~ipad.png", 167),
]


def make_png(width: int, height: int, rgb_rows: list[bytes]) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + row for row in rgb_rows)
    idat = zlib.compress(raw, level=6)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def render_icon(size: int = 1024) -> bytes:
    # 6 signature Harness Hub orbital dots around a central hub core on #090B10
    cx = cy = size / 2.0
    ring_r = size * 0.27
    dots = [
        (0, (56, 189, 248)),    # Cyan (Codex)
        (60, (52, 211, 153)),   # Emerald (OpenClaw)
        (120, (167, 139, 250)), # Violet (Copilot)
        (180, (251, 146, 60)),  # Orange (Antigravity)
        (240, (244, 114, 182)), # Pink (Muse)
        (300, (96, 165, 250)),  # Blue (Gemini / Claude)
    ]
    centers = []
    for deg, color in dots:
        rad = math.radians(deg - 90)
        centers.append((cx + ring_r * math.cos(rad), cy + ring_r * math.sin(rad), color))

    rows: list[bytes] = []
    dot_r2 = (size * 0.072) ** 2
    glow_r2 = (size * 0.145) ** 2
    core_r2 = (size * 0.095) ** 2
    ring_band = (ring_r - 3.5, ring_r + 3.5)

    for y in range(size):
        row = bytearray(size * 3)
        dy_c = y - cy
        for x in range(size):
            dx_c = x - cx
            dist_c2 = dx_c * dx_c + dy_c * dy_c
            dist_c = math.sqrt(dist_c2)

            # Deep cosmic radial background (#090B10 -> #111827)
            vignette = max(0.0, 1.0 - dist_c / (size * 0.72))
            r = 9.0 + 14.0 * vignette
            g = 11.0 + 20.0 * vignette
            b = 16.0 + 34.0 * vignette

            # Subtle orbital connector ring
            if ring_band[0] <= dist_c <= ring_band[1]:
                r += 26
                g += 52
                b += 78

            # Center hub node
            if dist_c2 <= core_r2:
                t = 1.0 - (dist_c2 / core_r2) * 0.25
                r = 225 * t
                g = 242 * t
                b = 255 * t
            elif dist_c2 <= core_r2 * 2.4:
                glow = math.exp(-dist_c2 / (core_r2 * 1.4)) * 0.45
                r += 56 * glow
                g += 189 * glow
                b += 248 * glow

            # Six Harness satellite dots
            for px, py, (cr, cg, cb) in centers:
                ddx = x - px
                ddy = y - py
                d2 = ddx * ddx + ddy * ddy
                if d2 <= dot_r2:
                    r, g, b = cr, cg, cb
                    break
                elif d2 <= glow_r2:
                    w = ((glow_r2 - d2) / (glow_r2 - dot_r2)) ** 2 * 0.42
                    r += cr * w
                    g += cg * w
                    b += cb * w

            idx = x * 3
            row[idx] = min(255, max(0, int(r)))
            row[idx + 1] = min(255, max(0, int(g)))
            row[idx + 2] = min(255, max(0, int(b)))
        rows.append(bytes(row))
    return make_png(size, size, rows)


def main() -> None:
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_bytes(render_icon(1024))
    print(f"Generated {OUT_PATH} ({OUT_PATH.stat().st_size} bytes)")
    BUNDLE_ICONS_DIR.mkdir(parents=True, exist_ok=True)
    for filename, px in SPRINGBOARD_SPECS:
        target = BUNDLE_ICONS_DIR / filename
        target.write_bytes(render_icon(px))
        print(f"Generated {target} ({px}x{px}, {target.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
