#!/usr/bin/env python3
"""Render fleetd's X profile picture (flat blue Pebble on marigold) at 1024x1024 and 400x400.

Usage:
    python3 site/brand/x/avatar.py

Needs Pillow and headless Chrome (set CHROME when it is not `google-chrome`).
"""
import math
import os
import subprocess
import tempfile
from pathlib import Path
from PIL import Image

HERE = Path(__file__).resolve().parent
CHROME = os.environ.get("CHROME", "google-chrome")

# Pebble's body outline from app/desktop/src/shared/bot.ts (also site/pebble.js).
BODY = (
    "M50 22C66.2 22 79.6 33.2 83.2 50.6C85.9 63.6 84.2 75.6 72.4 81.4"
    "C66.2 84.4 58.6 85 50 85C41.4 85 33.8 84.4 27.6 81.4"
    "C15.8 75.6 14.1 63.6 16.8 50.6C20.4 33.2 33.8 22 50 22Z"
)


def eye_path(cx: float, cy: float, rx: float, ry: float, tilt_deg: float, n: float = 2.3) -> str:
    r = math.radians(tilt_deg)
    cos_r, sin_r = math.cos(r), math.sin(r)
    pts = []
    for i in range(720):
        a = (i / 720) * 2 * math.pi
        c, s = math.cos(a), math.sin(a)
        x = rx * math.copysign(abs(c) ** (2 / n), c)
        y = ry * math.copysign(abs(s) ** (2 / n), s)
        pts.append(f"{cx + x * cos_r - y * sin_r:.3f} {cy + x * sin_r + y * cos_r:.3f}")
    return "M" + "L".join(pts) + "Z"


def eyes_path(k: float = 1.3, gx: float = 0.55, gy: float = -0.45, y: float = 58.5, n: float = 2.12) -> str:
    gap = 1 + (k - 1) / 4
    return "".join(
        eye_path(
            50 + side * 12.8 * gap + gx * 4.4,
            y + gy * 3.4,
            5 * k * (1 - 0.14 * max(0.0, gx * side)),
            7.6 * k,
            -side * 6,
            n,
        )
        for side in (-1, 1)
    )


def build_svg(ground: str = "#ffc02e", body: str = "#2050dc", scale: float = 10.7, x: float = 510, y: float = 518) -> str:
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">'
        f'<rect width="1024" height="1024" fill="{ground}"/>'
        f'<g transform="translate({x} {y}) rotate(-7) scale({scale}) translate(-50 -54.6)">'
        f'<path d="{BODY}" fill="{body}"/>'
        f'<path d="{eyes_path()}" fill="#fff"/>'
        "</g></svg>"
    )


def main() -> None:
    html = (
        "<!doctype html><style>html,body{margin:0;height:100%;overflow:hidden}"
        "svg{display:block;width:100%;height:100%}</style>" + build_svg()
    )
    with tempfile.TemporaryDirectory(prefix="fleetd-x-avatar-") as tmp:
        tmp_dir = Path(tmp)
        page = tmp_dir / "avatar.html"
        raw = tmp_dir / "avatar-4096.png"
        page.write_text(html, encoding="utf-8")
        subprocess.run(
            [
                CHROME,
                "--headless=new",
                f"--user-data-dir={tmp_dir / 'chrome'}",
                "--no-sandbox",
                "--hide-scrollbars",
                "--window-size=4096,4096",
                "--virtual-time-budget=6000",
                f"--screenshot={raw}",
                page.as_uri(),
            ],
            check=True,
        )
        im = Image.open(raw).convert("RGB")
        for size in (1024, 400):
            out = HERE / f"avatar-{size}.png"
            im.resize((size, size), Image.LANCZOS).save(out, optimize=True)
            print(out.name)


if __name__ == "__main__":
    main()
