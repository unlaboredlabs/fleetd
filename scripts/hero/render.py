"""Render the landing page devices and the two 60 fps films per theme (site/README.md).

The site serves the finished files directly; no renderer is needed on Cloudflare.
"""

import argparse
import ctypes
import math
import os
import subprocess
import tempfile
from pathlib import Path

import cv2 as cv
import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
hero = HERE.parents[1] / "site/hero"
cv.setNumThreads(2)


def rgb(file):
    return np.array(Image.open(file).convert("RGB"))


def sharpen(a, strength=0.19):
    return cv.addWeighted(a, 1 + strength, cv.GaussianBlur(a, (5, 5), 0.85), -strength, 0)


def sat(x):
    return np.clip(x, 0, 1)


def bell(t):
    return np.exp(-t * t)


def span(x, start, end, soft):
    return bell(np.maximum(0, np.maximum(start - x, x - end)) / soft)


def rounded(x, y, x0, y0, x1, y1, r):
    u = np.maximum(x0 - x, x - x1) + r
    v = np.maximum(y0 - y, y - y1) + r
    return r - np.hypot(u.clip(0), v.clip(0)) - np.minimum(np.maximum(u, v), 0)


def apply(buf, colour, alpha=1):
    a = sat(alpha)[..., None]
    buf[:] = buf * (1 - a) + colour * a


def gray(a):
    return a[..., None] * np.float32([0.984, 0.992, 1])


def uint(a):
    return np.clip(np.round(a), 0, 255).astype("uint8")


def laptop(floor, light):
    # The bezel starts just outside the image's native 1440 pixels. Squarer at the hinge than at the lid.
    y, x = np.ogrid[:1248, :2304]
    x = x.astype("f") + 0.5
    y = y.astype("f") + 0.5
    buf = np.full((1248, 2304, 3), floor, dtype="f")
    shadow = span(x, 206, 1673, 141) * bell((y - 1128) / 40) * (0.105 if light else 0.46)
    shadow += span(x, 160, 1692, 66) * bell((y - 1127) / 10) * 0.39
    shadow += span(x, 226, 1611, 98) * bell((y - 1127) / 4.3) * 0.51
    apply(buf, 0, shadow)
    d = rounded(x, y, 166, 76, 1656, 1090, np.where(y < 600, np.float32(48), np.float32(14)))
    lightfield = 15 * bell((x - 211) / 172) + 9 * bell((y - 126) / 133) + 13 * bell((x - 1511) / 90) - 2
    rim = 175 + lightfield + 28 * bell((y - 76) / 15) - 40 * bell((x - 1656) / 66)
    rim = gray(rim - 104 * bell((d - 0.1) / 0.7) + 41 * bell((d - 1.6) / 0.7) - 69 * bell((d - 3.1) / 0.68))
    apply(buf, rim, d + 0.5)
    black = 5 + lightfield * 0.45 + 8 * bell((d - 4.9) / 0.75) + 1.2 * bell((x + 0.2 * y - 270) / 286)
    apply(buf, gray(black), d - 3.15)
    # This is the Mac menu from the original page above the actual showcase capture, under a fine lens reflection.
    pix = np.vstack([rgb(HERE / "menu.png"), sharpen(rgb(hero / "desk-1440.webp"), 0.16)])
    sy, sx = np.ogrid[:946, :1440]
    sx = sx + 0.5
    sy = sy + 0.5
    mask = rounded(sx, sy, 0, 0, 1440, 970, 22)
    apply(buf[101:1047, 191:1631], pix, mask + 0.5)
    lens = np.hypot(x - 911, y - 117)
    apply(buf, [20, 22, 25], 9 - lens)
    apply(buf, [5, 6, 9], 7.8 - lens)
    apply(buf, [21, 31, 43], 4.6 - lens)
    apply(buf, [100, 121, 135], 2.2 - np.hypot(x - 913, y - 115))
    # Recessed black hinge, then the short deck seen edge-on. A milled finger scoop and two inset feet.
    apply(buf, [3, 4, 5], rounded(x, y, 205, 1076, 1617, 1094, 5) + 0.5)
    for mid in [241, 1581]:
        d = rounded(x, y, mid - 53, 1110, mid + 53, 1128, 5)
        apply(buf, gray(9 + 20 * bell((x - mid + 46) / 4) + 10 * bell((x - mid - 46) / 5)), d + 0.5)
    # Front return is flatter in the middle, an elliptical undercut at either end.
    v = y - 1085
    end = np.minimum(x - 66, 1756 - x)
    shape = np.hypot(np.minimum(end - 69, 0) / 69, np.maximum(v - 8, 0) / 29)
    mask = sat(v + 0.5) * sat(end + 0.5) * sat((1 - shape) * 37 + 0.5)
    lightness = 185 + 24 * bell((x - 278) / 353) - 24 * bell((x - 1324) / 310) + 18 * bell((x - 1623) / 88)
    lightness = (
        lightness
        + 32 * bell((end - 11) / 8)
        - 52 * bell(end / 6)
        - 19 * bell((end - 34) / 10)
        + 12 * bell((end - 50) / 14)
    )
    lightness = (
        lightness
        + 55 * bell((v - 1) / 1.5)
        - 32 * bell((v - 3) / 1)
        - 5 * bell((v - 6) / 1.3)
        - 113 * sat((v - 10) / 28) ** 1.55
        - 31 * shape**7
    )
    apply(buf, gray(lightness), mask)
    scoop = rounded(x, y, 750, 1050, 1072, 1099, 14)
    apply(
        buf,
        gray(
            88
            + 42 * bell((x - 907) / 136)
            + 37 * bell((x - 762) / 5)
            + 50 * bell((x - 1063) / 6)
            + 36 * bell(scoop / 0.84)
            - 42 * bell((y - 1086) / 2.2)
        ),
        (scoop + 0.5) * sat(v + 0.5),
    )
    return uint(buf)


# A quintic with an earlier push and longer approach to the stop. Exact zero velocity and acceleration at both ends.
def motion(i):
    t = min(1.0, (i + 8 * max(0, (i - 29) / 24) ** 2) / 61)
    t = t + 0.28 * t * (1 - t)
    return 180 * t**3 * (10 + t * (-15 + 6 * t))


def render(lib, inner, outer, i, phone):
    a = motion(i)
    r = math.radians(a)
    s, c = math.sin(r), math.cos(r)
    zoom = 1.25 if phone else 1
    offset = 0 if zoom > 1 else 16
    w, h = int(976 * zoom), int(752 * zoom)
    im = np.zeros((h, w, 4), "uint8")
    lib.phone(im.ctypes.data, inner.ctypes.data, outer.ctypes.data, a, 3 if phone else 4, w, h, zoom, offset)
    # Stationary contact patch beneath the right chassis. The left one follows the projected footprint, not its bounding box.
    y, x = np.ogrid[:h, :w]
    x = (x.astype("f") + 0.5 - w / 2) / zoom
    y = (y.astype("f") + 0.5 - h / 2 - offset) / zoom
    u = sat((0.45 - c) / 0.95)
    squeeze = 1 - s * (404 / 3520 + u * u * (3 - 2 * u) * 26 / 404)
    left = min(-10, squeeze * (404 * c - 26 * s) / (1 - 404 * s / 3520))
    q = sat(x / min(left, -1)) * s
    ground = 289 + q * 34
    pen = span(x, left + 40, 373, 40) * bell((y - ground - 2) / 18) * 0.185
    contact = span(x, left + 45, 363, 20) * bell((y - ground - 0.2) / 5.6) * 0.45
    tight = span(x, left + 56, 348, 12) * bell((y - ground) / 1.9) * 0.58
    shadow = 1 - (1 - pen) * (1 - contact) * (1 - tight)
    # Soft occlusion falls on the machine behind the leaf, not onto the wall. It broadens as the leaf comes forward.
    d = rounded(x, y, left + 5, -278, 408, 297, 58)
    ao = (0.28 - 0.18 * s) * bell(d.clip(max=0) / (24 + 32 * s)) + 0.075 * bell(d.clip(max=0) / (48 + 14 * s))
    ao *= sat((x + 467) / 35) * sat((344 - abs(y)) / 25)
    return im, uint(shadow * 255), uint(ao * 255)


def composite(background, frame, phone):
    im, shadow, ao = frame
    alpha = im[:, :, 3:] / 255.0
    floor = background.astype("f")
    if not phone:
        # Cast on only the adjacent machine, further back than the phone. Ambient foot stays independent.
        floor *= 1 - (ao[..., None] / 255.0) * sat(
            (np.abs(floor - ([25, 25, 25] if floor[0, -1, 0] < 128 else [235, 235, 231])).max(2, keepdims=True)) / 22.0
        )
    floor *= 1 - (shadow[:, :, None] / 255.0)
    return uint(floor * (1 - alpha) + im[:, :, :3] * alpha)


def matte(dark, light):
    d = dark.astype("f")
    lit = light.astype("f")
    bg = np.float32([210, 210, 206])
    x = np.clip(((lit - d) / bg).mean(2, keepdims=True), 0, 1)
    a = 1 - x
    # A studio still is an ordinary alpha webp. The same highlights remain in both themes.
    return uint(np.concatenate(((d - 25 * x) / (a + 1.0e-6), a * 255), axis=2))


def still(output, name, pair):
    # Recover the alpha from two known backgrounds. Theme changes then need no new still.
    rgba = matte(*pair)
    if name == "back":
        # The moving crop carries this end of the laptop's contact shadow; don't darken it twice.
        x = np.arange(2304)[None, :]
        y = np.arange(1248)[:, None]
        shadow = (y >= 1095) & (x >= 1328) & (rgba[:, :, 3] < 254)
        rgba[shadow, 3] = uint(rgba[:, :, 3] * sat(1 - (x - 1328) / 48))[shadow]
    Image.fromarray(rgba).save(output / f"{name}.webp", lossless=True, method=4)


def encode(lib, inner, outer, phone, background, output, work):
    height, width = background.shape[:2]
    exe = os.environ.get("FFMPEG", "ffmpeg")
    temp = Path(work) / "clip.mp4"
    # Convert the sRGB samples to limited-range BT.709 YUV. Stream one frame at a time.
    inputs = ["-f", "rawvideo", "-pixel_format", "rgb24", "-s", f"{width}x{height}", "-r", "60", "-i", "-"]
    convert = ["-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-colorspace", "bt709"]
    codec = ["-c:v", "libx264", "-preset", "medium", "-crf", "12", "-threads", "2", "-movflags", "+faststart"]
    command = [exe, "-loglevel", "error", "-y", *inputs, *convert, *codec, "-an", temp]
    with subprocess.Popen(command, stdin=subprocess.PIPE) as film:
        for i in range(58):
            tile = composite(background, render(lib, inner, outer, i, phone), phone)
            if i == 0:
                closed = tile
            film.stdin.write(tile.tobytes())
    if film.returncode:
        raise RuntimeError(f"ffmpeg failed for {output}")
    # Tag the transfer function as sRGB in the H.264 stream as well as the MP4 container.
    # Don't apply a second gamma conversion or re-encode the text.
    metadata = (
        "h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=13:matrix_coefficients=1"
    )
    color = ["-color_primaries", "bt709", "-color_trc", "iec61966-2-1", "-colorspace", "bt709", "-color_range", "tv"]
    subprocess.run(
        [
            exe,
            "-loglevel",
            "error",
            "-y",
            "-i",
            temp,
            "-codec:v",
            "copy",
            "-bsf:v",
            metadata,
            *color,
            "-movflags",
            "+faststart+write_colr",
            output,
        ],
        check=True,
    )
    return closed, tile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="directory for the nine rendered files")
    output = parser.parse_args().output
    output.mkdir(exist_ok=True, parents=True)
    inner = sharpen(rgb(hero / "duo-open-1376.webp"), 0.38)
    outer = sharpen(rgb(hero / "duo-closed-672.webp"), 0.33)
    if inner.shape != (968, 1376, 3) or outer.shape != (978, 672, 3):
        raise ValueError("Unexpected Duo display size")
    themes = ("dark", "light")
    plates = [laptop([25, 25, 25], False), laptop([235, 235, 231], True)]
    still(output, "back", plates)
    with tempfile.TemporaryDirectory() as work:
        shader = Path(work) / "phone.so"
        subprocess.run(
            [
                os.environ.get("CXX", "g++"),
                "-std=c++17",
                "-fopenmp",
                "-O3",
                "-march=native",
                "-ffast-math",
                "-shared",
                "-fPIC",
                HERE / "phone.cpp",
                "-o",
                shader,
            ],
            check=True,
        )
        lib = ctypes.CDLL(str(shader))
        ptr = ctypes.c_void_p
        lib.phone.argtypes = [
            ptr,
            ptr,
            ptr,
            ctypes.c_float,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_float,
            ctypes.c_int,
        ]
        lib.phone.restype = None
        for mode in ("wide", "phone"):
            phone = mode == "phone"
            backgrounds = [np.full((940, 1220, 3), p[0, 0], "uint8") if phone else p[496:, 1328:] for p in plates]
            ends = [
                encode(lib, inner, outer, phone, bg, output / f"fold-{mode}-{theme}.mp4", work)
                for theme, bg in zip(themes, backgrounds)
            ]
            for pose, pair in zip(("closed", "open"), zip(*ends)):
                still(output, f"fold-{mode}-{pose}", pair)


if __name__ == "__main__":
    main()
