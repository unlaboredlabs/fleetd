#!/usr/bin/env python3
"""Render fleetd's X banner (lake with the dark desktop app window) at 3000x1000 (JPEG) and 1500x500 (PNG).

Usage:
    python3 site/brand/x/banner.py

Needs numpy, opencv-python-headless and ImageMagick (`magick` or `convert`).
"""
import shutil
import subprocess
import tempfile
from pathlib import Path
import cv2
import numpy as np

cv2.setNumThreads(4)

HERE = Path(__file__).resolve().parent
SOURCES = HERE / "sources"
W, H = 3000, 1000
REF = 0.42


def lin(a: np.ndarray) -> np.ndarray:
    a = a.astype(np.float32) / 255
    return np.where(a <= 0.04045, a / 12.92, ((a + 0.055) / 1.055) ** 2.4).astype(np.float32)


def enc(a: np.ndarray) -> np.ndarray:
    a = np.clip(a, 0, 1)
    return np.where(a <= 0.0031308, a * 12.92, 1.055 * a ** (1 / 2.4) - 0.055)


def blur(m: np.ndarray, s: float) -> np.ndarray:
    return cv2.GaussianBlur(m, (0, 0), s)


def over(b: np.ndarray, c: np.ndarray, m: np.ndarray) -> np.ndarray:
    m = m[..., None]
    return b * (1 - m) + c * m


def bg(path: Path, cx: float, y: float, w: float = 1.0) -> np.ndarray:
    img = cv2.imread(str(path))
    if img is None:
        raise FileNotFoundError(path)
    iw = img.shape[1]
    a = iw * w
    h = a / 3
    x = iw * cx - a / 2
    y0 = img.shape[0] * y
    m = np.float32([[a / W, 0, x], [0, h / H, y0]])
    if a > W * 1.02:
        img = cv2.GaussianBlur(img, (0, 0), 0.45 * a / W)
    warped = cv2.warpAffine(
        img,
        m,
        (W, H),
        flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
        borderMode=cv2.BORDER_REPLICATE,
    )
    return lin(warped)


def win(path: Path, width: int, radius: int = 13) -> tuple[np.ndarray, np.ndarray]:
    k = cv2.imread(str(path))
    if k is None:
        raise FileNotFoundError(path)
    k = cv2.resize(k, (width, round(k.shape[0] * width / k.shape[1])), interpolation=cv2.INTER_AREA)
    h, w = k.shape[:2]
    m = np.zeros((h * 4, w * 4), np.uint8)
    r = int(radius * width / 720 * 4)
    cv2.rectangle(m, (r, 0), (w * 4 - r, h * 4), 255, -1)
    cv2.rectangle(m, (0, r), (w * 4, h * 4 - r), 255, -1)
    for center in ((r, r), (w * 4 - r - 1, r), (r, h * 4 - r - 1), (w * 4 - r - 1, h * 4 - r - 1)):
        cv2.circle(m, center, r, 255, -1)
    mask = cv2.resize(m, (w, h), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    return lin(k), mask


def place(im: np.ndarray, alpha: np.ndarray, x: int, y: int) -> tuple[np.ndarray, np.ndarray]:
    c = np.zeros((H, W, 3), np.float32)
    m = np.zeros((H, W), np.float32)
    h = min(im.shape[0], H - y)
    c[y : y + h, x : x + im.shape[1]] = im[:h]
    m[y : y + h, x : x + im.shape[1]] = alpha[:h]
    return c, m


def grain(shape: tuple[int, int], strength: float, seed: int = 1, size: float = 0.7) -> np.ndarray:
    n = np.random.default_rng(seed).normal(0, 1, shape).astype(np.float32)
    n = blur(n, size)
    n /= n.std()
    return n * strength


def render_lake() -> np.ndarray:
    b = bg(SOURCES / "lake-althoff.jpg", cx=0.43, y=0.35, w=0.86) * 1.25
    wl, ww, top = 892, 1240, 322
    k, a = win(SOURCES / "window-dark.png", ww)
    x = (W - ww) // 2

    # Warm scene lift on the dark window.
    k = k + np.float32((0.0085, 0.0045, 0.0020))
    # Top edge catches the sky.
    e = np.clip(a - np.roll(a, 3, 0) * a, 0, 1)
    k = k * (1 - 0.35 * e[..., None]) + b[:200].mean((0, 1)) * 1.2 * 0.35 * e[..., None]
    # Hairline border of a dark Mac window.
    er = cv2.erode(a, np.ones((5, 5), np.uint8), borderType=cv2.BORDER_CONSTANT, borderValue=0)
    k = k + np.float32([0.085, 0.060, 0.045]) * blur(np.clip(a - er, 0, 1), 0.6)[..., None]

    c, m = place(k, a, x, top)
    m[wl:] = 0

    # Reflection: mirrored about the waterline with ripples growing towards the viewer.
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    d = np.clip(yy - wl, 0, None)
    rng = np.random.default_rng(4)
    n = cv2.GaussianBlur(rng.normal(0, 1, (H, W)).astype(np.float32), (0, 0), sigmaX=70, sigmaY=2.2)
    n /= n.std()
    n2 = cv2.GaussianBlur(rng.normal(0, 1, (H, W)).astype(np.float32), (0, 0), sigmaX=25, sigmaY=1.2)
    n2 /= n2.std()
    amp = np.clip(d / 60, 0, 1) * 2.2 + d * 0.012
    c0, m0 = place(k, a, x, top)
    my = wl - d + n * amp * 1.6 + n2 * amp * 0.5
    mx = xx + n * amp * 1.0
    rc = cv2.remap(c0, mx, my, cv2.INTER_LINEAR)
    rm = cv2.remap(m0, mx, my, cv2.INTER_LINEAR) * (yy >= wl)
    bl = cv2.GaussianBlur(np.dstack([rc, rm]), (0, 0), sigmaX=2.5, sigmaY=11)
    f = np.clip(d / 45, 0, 1)[..., None]
    mix = np.dstack([rc, rm]) * (1 - f) + bl * f
    rc, rm = mix[..., :3], mix[..., 3] * (yy >= wl)
    fres = 0.80 - 0.25 * np.clip(d / 300, 0, 1)
    water = np.float32([0.018, 0.010, 0.006])
    out = over(b, rc * REF + water * 0.5, rm * fres)

    # Window above the waterline, plus a thin dark meniscus at the contact line.
    out = over(out, c, m)
    band = np.exp(-((yy - wl) / 2.2) ** 2) * blur(((xx > x) & (xx < x + ww)).astype(np.float32), 3)
    out = out * (1 - 0.55 * band[..., None])

    encoded = enc(out) + grain(out.shape[:2], 0.003)[..., None]
    return (np.clip(encoded, 0, 1) * 255 + 0.5).astype(np.uint8)


def main() -> None:
    im_cmd = shutil.which("magick") or shutil.which("convert")
    if im_cmd is None:
        raise RuntimeError("ImageMagick (`magick` or `convert`) is required to export the banner")
    img = render_lake()
    with tempfile.TemporaryDirectory(prefix="fleetd-x-banner-") as tmp:
        raw = Path(tmp) / "banner-3000.png"
        cv2.imwrite(str(raw), img)
        out_jpg = HERE / "banner-3000.jpg"
        out_png = HERE / "banner-1500.png"
        subprocess.run([im_cmd, str(raw), "-quality", "95", str(out_jpg)], check=True)
        subprocess.run([im_cmd, str(raw), "-resize", "1500x500", "-strip", str(out_png)], check=True)
        print(out_jpg.name)
        print(out_png.name)


if __name__ == "__main__":
    main()
