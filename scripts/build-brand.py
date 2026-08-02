#!/usr/bin/env python3

"""Generate the DR.CPS Clinic & Labs favicon / touch-icon / PWA icon set
from a single high-resolution source PNG.

Usage:
    python3 scripts/build-brand.py

Input:
    public/brand/logo-source.png   (>=1024x1024 recommended, any bg)

Outputs (all placed under public/):
    favicon.ico                    16 + 32 + 48 multi-res
    favicon-16.png / favicon-32.png
    apple-touch-icon.png           180x180
    icon-192.png / icon-512.png    PWA / Android
    logo.png                       256x256 transparent-bg (site use)
    logo-256.png / logo-512.png    2x variants for retina

The script auto-knocks-out near-white backgrounds, crops to content, and
pads to a square with a small margin so the mark sits well in a circular
or rounded browser tab.
"""

from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = ROOT / 'public' / 'brand'
OUT = ROOT / 'public'

SRC_CANDIDATES = [
    SRC_DIR / 'logo-source.png',
    SRC_DIR / 'logo-source.jpeg',
    SRC_DIR / 'logo-source.jpg',
    SRC_DIR / 'logo-source.webp',
]


def find_source() -> Path | None:
    for p in SRC_CANDIDATES:
        if p.exists():
            return p
    return None


def knock_out_white(img: Image.Image, hard: int = 245, soft: int = 215) -> Image.Image:
    """Return an RGBA copy where near-white pixels fade to transparent.

    Pixels with all RGB >= hard become fully transparent. Pixels with all
    RGB in [soft, hard) fade proportionally so JPEG halos don't leave a
    visible white fringe around the mark.
    """
    img = img.convert('RGBA')
    px = img.load()
    w, h = img.size
    span = max(1, hard - soft)
    for y in range(h):
        for x in range(w):
            r, g, b, _ = px[x, y]
            mn = min(r, g, b)
            if mn >= hard:
                px[x, y] = (r, g, b, 0)
            elif mn >= soft:
                alpha = int(255 * (hard - mn) / span)
                px[x, y] = (r, g, b, alpha)
    return img


def extract_red(img: Image.Image) -> Image.Image:
    """Keep only red-dominant pixels — isolates the CPS monogram and its circle.

    Used for favicon / touch / PWA icons where the full mark would be
    unreadable at small sizes. Everything blue (stethoscope, ECG) drops out.
    Small stray red regions (e.g. the stethoscope Y-junction) are removed
    via a dilate → largest-component → spatial-mask pipeline so the
    thin gaps between the C/P/S glyphs don't split them apart.
    """
    img = img.convert('RGBA')
    px = img.load()
    w, h = img.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            if r > 130 and r > g + 40 and r > b + 40:
                continue
            px[x, y] = (r, g, b, 0)
    # Dilate the alpha channel so C, P, S and the circle merge into one blob
    # for component analysis, then use that blob to spatially mask the
    # original crisp red pixels — glyph edges stay sharp, stray blobs go.
    alpha = img.split()[-1]
    dilate_px = max(9, min(w, h) // 40) | 1  # odd kernel, scales with image size
    dilated = alpha.filter(ImageFilter.MaxFilter(dilate_px))
    keep_mask = largest_component_mask(dilated)
    keep_px = keep_mask.load()
    for y in range(h):
        for x in range(w):
            if not keep_px[x, y]:
                r, g, b, _ = px[x, y]
                px[x, y] = (r, g, b, 0)
    return img


def largest_component_mask(mask: Image.Image) -> Image.Image:
    """Return a 1-bit image where only the largest opaque component is set."""
    mask = mask.convert('L')
    w, h = mask.size
    src = mask.load()
    comp = [[0] * w for _ in range(h)]
    counts: dict[int, int] = {}
    next_id = 0
    for y in range(h):
        for x in range(w):
            if src[x, y] == 0 or comp[y][x] != 0:
                continue
            next_id += 1
            stack = [(x, y)]
            size = 0
            while stack:
                cx, cy = stack.pop()
                if cx < 0 or cy < 0 or cx >= w or cy >= h:
                    continue
                if comp[cy][cx] != 0 or src[cx, cy] == 0:
                    continue
                comp[cy][cx] = next_id
                size += 1
                stack.extend(((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)))
            counts[next_id] = size
    out = Image.new('1', (w, h), 0)
    if not counts:
        return out
    keep = max(counts, key=counts.get)
    op = out.load()
    for y in range(h):
        for x in range(w):
            if comp[y][x] == keep:
                op[x, y] = 1
    return out

def trim_to_content(img: Image.Image, pad_ratio: float = 0.06) -> Image.Image:
    """Crop transparent margins, then pad to a square with a small breathing room."""
    bbox = img.getbbox()
    if bbox is None:
        return img
    cropped = img.crop(bbox)
    w, h = cropped.size
    side = max(w, h)
    pad = int(side * pad_ratio)
    canvas = Image.new('RGBA', (side + pad * 2, side + pad * 2), (0, 0, 0, 0))
    canvas.paste(cropped, ((side - w) // 2 + pad, (side - h) // 2 + pad), cropped)
    return canvas

def resize(img: Image.Image, size: int) -> Image.Image:
    return img.resize((size, size), Image.LANCZOS)


def trace_mono_svg(clean: Image.Image, out_path: Path) -> bool:
    """Trace the alpha channel to a monochrome SVG via potrace.

    Returns True on success. Uses fill='currentColor' so the SVG picks up
    the CSS color of its container — one asset, any tint.
    """
    import shutil
    import subprocess
    import tempfile

    potrace = shutil.which('potrace')
    if not potrace:
        print('note: potrace not installed — skipping SVG output')
        print('      install with: brew install potrace')
        return False

    # High-res binary mask from the alpha channel; larger = smoother curves.
    # Invert so opaque mark → black (which potrace fills), bg → white (ignored).
    mask_size = 1024
    src = clean.resize((mask_size, mask_size), Image.LANCZOS)
    alpha = src.split()[-1]
    bw = alpha.point(lambda v: 255 if v < 128 else 0, mode='1')

    with tempfile.TemporaryDirectory() as tmp:
        pbm = Path(tmp) / 'mask.pbm'
        svg = Path(tmp) / 'mask.svg'
        bw.save(pbm)
        subprocess.run(
            [
                potrace, str(pbm),
                '--svg',
                '--output', str(svg),
                '--turdsize', '2',
                '--alphamax', '1.0',
                '--opttolerance', '0.2',
            ],
            check=True,
        )
        text = svg.read_text()

    text = text.replace('fill="#000000"', 'fill="currentColor"')
    out_path.write_text(text)
    print(f'  wrote {out_path.relative_to(ROOT)}  (monochrome, currentColor)')
    return True


def main() -> int:
    src = find_source()
    if src is None:
        expected = ', '.join(p.name for p in SRC_CANDIDATES)
        print(f'ERROR: no source logo found in {SRC_DIR.relative_to(ROOT)}', file=sys.stderr)
        print(f'Expected one of: {expected}', file=sys.stderr)
        return 1

    print(f'reading {src.relative_to(ROOT)}')
    raw = Image.open(src)
    clean = trim_to_content(knock_out_white(raw))
    cps_only = trim_to_content(extract_red(clean), pad_ratio=0.08)

    # Full-mark outputs — used in header/footer/boot/OG
    full_outputs = {
        'logo.png':      256,
        'logo-512.png':  512,
    }
    for name, size in full_outputs.items():
        path = OUT / name
        resize(clean, size).save(path, 'PNG', optimize=True)
        print(f'  wrote {path.relative_to(ROOT)}  ({size}x{size})')

    # CPS-monogram-only outputs — used for favicon / touch / PWA icons.
    # The full mark is unreadable at small sizes; the monogram stays crisp.
    icon_outputs = {
        'favicon-16.png':        16,
        'favicon-32.png':        32,
        'apple-touch-icon.png':  180,
        'icon-192.png':          192,
        'icon-512.png':          512,
    }
    for name, size in icon_outputs.items():
        path = OUT / name
        resize(cps_only, size).save(path, 'PNG', optimize=True)
        print(f'  wrote {path.relative_to(ROOT)}  ({size}x{size}, CPS only)')

    # Multi-res .ico for legacy browsers — also CPS-only
    ico_path = OUT / 'favicon.ico'
    resize(cps_only, 48).save(
        ico_path,
        format='ICO',
        sizes=[(16, 16), (32, 32), (48, 48)],
    )
    print(f'  wrote {ico_path.relative_to(ROOT)}  (16/32/48 multi-res, CPS only)')

    trace_mono_svg(clean, OUT / 'logo-mono.svg')

    print('done.')
    return 0

if __name__ == '__main__':
    sys.exit(main())
