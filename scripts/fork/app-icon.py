#!/usr/bin/env python3
"""Write the fork's macOS app icon from one full-bleed square artwork.

Usage (from repo root, with a Hermes runtime interpreter: Pillow + resvg-py):
    "$HERMES_PYTHON" scripts/fork/app-icon.py [assets/fork-app-icon.png]

The upstream generator (scripts/generate_icons.py) renders every icon from the
vector Nous girl. The fork's icon is raster art, so this script writes only
the macOS targets, on the same geometry, from `assets/fork-app-icon.png`:

  apps/desktop/assets/icon-mac.png        dev-run Dock icon (824 plate on 1024)
  apps/desktop/assets/icon.icns           packaged icon, macOS <= 15 + fallback
  apps/desktop/assets/icon.icon/          Icon Composer package (macOS 26+):
      icon.json, Assets/art-light.png, Assets/art-dark.png, Assets/mono.png

The artwork fills its whole square; anything outside Apple's mask (its
corners) is never shown. Rerun this after scripts/generate_icons.py, which
writes the upstream girl back into these files.
"""

from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import generate_icons as upstream  # sibling script, not a package

DESKTOP_ASSETS = ROOT / "apps/desktop/assets"
CANVAS = upstream.ICON_CANVAS
PLATE = 824
ICNS_SIZES = (16, 32, 64, 128, 256, 512, 1024)
# Halftone art barely deflates as truecolor (~1.2 MB a frame, over the repo's
# 500 KiB blob limit); a 128-colour palette with per-index alpha looks the same.
PALETTE_COLORS = 128


def mask(side: int) -> Image.Image:
    """Apple's macOS 26 squircle as an alpha mask of `side` px."""
    path = upstream.closed_path(upstream.mac_mask_outline(float(side)))
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {side} {side}"><path d="{path}"/></svg>'
    return upstream.render_svg(svg, side).getchannel("A")


def mac_tile(art: Image.Image) -> Image.Image:
    """The art masked to the squircle on Apple's 824-on-1024 icon grid."""
    plate = art.resize((PLATE, PLATE), Image.LANCZOS).convert("RGBA")
    plate.putalpha(mask(PLATE))
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    offset = (CANVAS - PLATE) // 2
    canvas.alpha_composite(plate, (offset, offset))
    return canvas


def edge_color(art: Image.Image) -> str:
    """The art's colour at its left edge: the Icon Composer fill behind it."""
    strip = art.crop((0, CANVAS * 3 // 8, CANVAS // 16, CANVAS * 5 // 8))
    r, g, b = strip.resize((1, 1), Image.BOX).getpixel((0, 0))[:3]
    return f"#{r:02x}{g:02x}{b:02x}"


def manifest(fill: str) -> str:
    """Upstream's icon.json shape with the fork's fill in both appearances."""
    return upstream.icon_manifest(upstream.IconArt(ROOT, colors=(fill, fill)))


def compact(img: Image.Image) -> Image.Image:
    return img.quantize(colors=PALETTE_COLORS, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)


def write_png(img: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    compact(img).save(path, "PNG", optimize=True)


def main() -> None:
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "assets/fork-app-icon.png"
    art = Image.open(source).convert("RGB")
    if art.size[0] != art.size[1]:
        sys.exit(f"{source}: artwork must be square, got {art.size}")
    art = art.resize((CANVAS, CANVAS), Image.LANCZOS)

    tile = mac_tile(art)
    write_png(tile, DESKTOP_ASSETS / "icon-mac.png")
    frames = [compact(tile.resize((s, s), Image.LANCZOS)) for s in ICNS_SIZES]
    frames[-1].save(DESKTOP_ASSETS / "icon.icns", format="ICNS", append_images=frames[:-1])

    package = DESKTOP_ASSETS / "icon.icon"
    full = art.convert("RGBA")
    write_png(full, package / "Assets/art-light.png")
    write_png(full, package / "Assets/art-dark.png")
    write_png(ImageOps.grayscale(art).convert("RGBA"), package / "Assets/mono.png")
    (package / "icon.json").write_text(manifest(edge_color(art)), encoding="utf-8")
    print(f"wrote macOS icon from {source.relative_to(ROOT) if source.is_relative_to(ROOT) else source}")


if __name__ == "__main__":
    main()
