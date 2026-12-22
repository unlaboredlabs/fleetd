"""Render the landing page's devices, the phone's two 60 fps films per theme and the laptop's one (site/README.md).

The site serves the finished files directly; no renderer is needed on Cloudflare.
"""

import argparse
import ctypes
import math
import os
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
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


# The laptop's screen on the plate: a 14-inch MacBook Pro's 3024x1964 and its menu bar's strip. SCREEN is the app's film
# under that strip, one row past the app so that it is even both ways, as H.264 wants.
LEFT, TOP, WIDTH, BAR, APP = 156, 94, 1554, 50, 971
SCREEN = (slice(TOP + BAR, TOP + BAR + APP + 1), slice(LEFT, LEFT + WIDTH))


def halved(file, height):
    """A capture at twice the plate's pixels, averaged down to them."""
    a = rgb(file)[: 2 * height]
    if a.shape != (2 * height, 2 * WIDTH, 3):
        raise ValueError(f"{file} is {a.shape[1]}x{a.shape[0]}, not {2 * WIDTH} wide and {2 * height} tall")
    return sharpen(cv.resize(a, (WIDTH, height), interpolation=cv.INTER_AREA), 0.16)


def display(buf, app):
    """Light the app's part of the screen, inside its two round bottom corners."""
    y, x = np.ogrid[:APP, :WIDTH]
    inside = rounded(x + 0.5, y + 0.5, 0, -99, WIDTH, APP, 22) + 0.5
    apply(buf[TOP + BAR : TOP + BAR + APP, LEFT : LEFT + WIDTH], app, inside)


def laptop(floor, light, app):
    """The machine on its floor, and how much of each pixel it covers."""
    y, x = np.ogrid[:1312, :2304]
    x = x.astype("f") + 0.5
    y = y.astype("f") + 0.5
    buf = np.full((1312, 2304, 3), floor, dtype="f")
    mid = LEFT + WIDTH / 2
    # The lid reaches 23 px past the screen at the sides; the base is wider, being nearer.
    lid0, lid1, lid = LEFT - 23, LEFT + WIDTH + 23, TOP - 24
    deck0, deck1, deck, foot = mid - 909, mid + 909, 1149, 1209
    shadow = span(x, deck0 + 116, deck1 - 60, 62) * bell((y - foot - 6) / 34) * (0.105 if light else 0.46)
    shadow += span(x, deck0 + 84, deck1 - 60, 40) * bell((y - foot - 5) / 9) * 0.39
    shadow += span(x, deck0 + 118, deck1 - 100, 52) * bell((y - foot - 4) / 4.3) * 0.51
    apply(buf, 0, shadow)
    cover = np.zeros((1312, 2304), "f")
    d = rounded(x, y, lid0, lid, lid1, 1164, np.where(y < 664, np.float32(49), np.float32(14)))
    lightfield = 15 * bell((x - 211) / 172) + 9 * bell((y - 120) / 133) + 13 * bell((x - 1588) / 90) - 2
    rim = 175 + lightfield + 28 * bell((y - lid) / 15) - 40 * bell((x - lid1) / 66)
    rim = gray(rim - 104 * bell((d - 0.1) / 0.7) + 41 * bell((d - 1.6) / 0.7) - 69 * bell((d - 3.1) / 0.68))
    apply(buf, rim, d + 0.5)
    black = 5 + lightfield * 0.45 + 8 * bell((d - 4.9) / 0.75) + 1.2 * bell((x + 0.2 * y - 283) / 286)
    apply(buf, gray(black), d - 3.15)
    cover = np.maximum(cover, sat(d + 0.5) * (y < deck))
    # The Mac's menu bar (menu.swift) in the screen's round top corners, over the app's own window.
    bar = halved(HERE / "menu.png", BAR)
    sy, sx = np.ogrid[:BAR, :WIDTH]
    apply(buf[TOP : TOP + BAR, LEFT : LEFT + WIDTH], bar, rounded(sx + 0.5, sy + 0.5, 0, 0, WIDTH, 999, 22) + 0.5)
    display(buf, app)
    # The Dynamic Island: a black pill in the bar, its camera towards the right end, seen only by its glint.
    pill = rounded(x, y, mid - 30.5, TOP + 5, mid + 30.5, TOP + 38, 16.5)
    apply(buf, [3, 3, 4], pill + 0.5)
    lens = np.hypot(x - mid - 14, y - TOP - 21.5)
    apply(buf, [10, 11, 14], 6.6 - lens)
    apply(buf, [6, 7, 10], 5.4 - lens)
    apply(buf, [17, 24, 37], 3.4 - lens)
    apply(buf, [58, 72, 86], 1.5 - np.hypot(x - mid - 15, y - TOP - 20.3))
    # The base seen edge-on: straight sides into round lower corners, over two shallow feet.
    for at in [deck0 + 150, deck1 - 150]:
        d = rounded(x, y, at - 62, foot - 20, at + 62, foot + 6, 6)
        apply(buf, gray(11 + 17 * bell((np.abs(x - at) - 55) / 5)), d + 0.5)
        cover = np.maximum(cover, sat(d + 0.5))
    v = y - deck
    end = np.minimum(x - deck0, deck1 - x)
    mask = sat(rounded(x, y, deck0, deck - 60, deck1, foot, 32) + 0.5) * sat(v + 0.5)
    # Milled aluminium under a wide overhead light: a bright top edge, an even face, the shade where it turns under and
    # the floor's light on its last few pixels.
    face = 171 + 9 * bell((x - mid + 420) / 420) + 6 * bell((x - mid - 500) / 380) - 7 * sat(v / 40)
    turn = 1 / (1 + np.exp(-np.clip((v - 40) / 2.9, -30, 30)))
    lit = face * (1 - turn) + turn * (92 + 25 * sat((v - 43) / 14))
    lit = lit + 58 * bell((v - 0.6) / 1.2) - 12 * bell((v - 3.4) / 1.6)
    # Each end is a round corner of the base: dark at its very edge, then the light's reflection down it.
    fall = 1 - sat((v - 34) / 20)
    lit = lit * (1 - 0.46 * bell(end / 6.5)) + 52 * bell((end - 19) / 8) * (0.25 + 0.75 * fall) - 9 * bell((end - 46) / 16) * fall
    apply(buf, gray(lit), mask)
    cover = np.maximum(cover, mask)
    # The opening for a finger: a shallow cut in the top edge, its floor catching the light, dark where its ends turn in.
    side = np.abs(x - mid) + 0.55 * v.clip(0)
    cut = sat(rounded(side, v, -9, -40, 137, 19, 9) + 0.5) * sat(v + 0.5)
    apply(buf, gray(203 + 9 * bell((x - mid) / 90) + 30 * bell((v - 0.6) / 1.2) - 16 * sat(v / 19)), cut)
    apply(buf, gray(np.float32(38)), sat(v + 0.5) * sat((17 - v) / 7) * bell((side - 137.8) / 1.3) * 0.85)
    return uint(buf), cover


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


# Where the open phone's film sits on the plate: the page's crop of it, 976x752.
PHONE = (slice(560, 1312), slice(1328, 2304))


def composite(background, frame, cover=None):
    im, shadow, ao = frame
    alpha = im[:, :, 3:] / 255.0
    floor = background.astype("f")
    if cover is not None:
        # Cast on only the adjacent machine, further back than the phone. Ambient foot stays independent.
        floor *= 1 - (ao / 255.0 * cover)[..., None]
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
        y = np.arange(1312)[:, None]
        shadow = (y >= 1159) & (x >= 1328) & (rgba[:, :, 3] < 254)
        rgba[shadow, 3] = uint(rgba[:, :, 3] * sat(1 - (x - 1328) / 48))[shadow]
    # The laptop is flat colour and small text, which lossless holds in fewer bytes. The phone's screens are not.
    options = {"lossless": True} if name == "back" else {"quality": 88, "alpha_quality": 100}
    Image.fromarray(rgba).save(output / f"{name}.webp", method=6, **options)


CONVERT = "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p"


def ffmpeg(*args):
    return [os.environ.get("FFMPEG", "ffmpeg"), "-loglevel", "error", "-y", *map(str, args)]


def raw(width, height):
    return ["-f", "rawvideo", "-pixel_format", "rgb24", "-s", f"{width}x{height}", "-r", "60"]


def filmed(a):
    """A picture with the colours a film can hold (4:2:0), so that nothing shifts as the film takes the still's place."""
    h, w = a.shape[:2]
    back = "scale=in_color_matrix=bt709:in_range=tv,format=rgb24"
    command = ffmpeg(*raw(w, h), "-i", "-", "-vf", f"{CONVERT},{back}", "-f", "rawvideo", "-")
    out = subprocess.run(command, input=a.tobytes(), stdout=subprocess.PIPE, check=True).stdout
    return np.frombuffer(out, "uint8").reshape(h, w, 3)


def encode(frames, output, work, crf, preset):
    """Write 60 fps `frames` as H.264; returns the first and the last."""
    temp = Path(work) / "clip.mp4"
    first = last = film = None
    for last in frames:
        if film is None:
            first = last
            # Convert the sRGB samples to limited-range BT.709 YUV. Stream one frame at a time.
            codec = ["-c:v", "libx264", "-preset", preset, "-crf", crf, "-threads", 2]
            inputs = raw(last.shape[1], last.shape[0])
            command = ffmpeg(*inputs, "-i", "-", "-vf", CONVERT, "-colorspace", "bt709", *codec, "-an", temp)
            film = subprocess.Popen(command, stdin=subprocess.PIPE)
        film.stdin.write(last.tobytes())
    film.stdin.close()
    if film.wait():
        raise RuntimeError(f"ffmpeg failed for {output}")
    # Tag the transfer function as sRGB in the H.264 stream as well as the MP4 container.
    # Don't apply a second gamma conversion or re-encode the text.
    metadata = (
        "h264_metadata=video_full_range_flag=0:colour_primaries=1:transfer_characteristics=13:matrix_coefficients=1"
    )
    color = ["-color_primaries", "bt709", "-color_trc", "iec61966-2-1", "-colorspace", "bt709", "-color_range", "tv"]
    container = ["-movflags", "+faststart+write_colr"]
    subprocess.run(ffmpeg("-i", temp, "-codec:v", "copy", "-bsf:v", metadata, *color, *container, output), check=True)
    return first, last


def story(files, plate, cover, phone):
    """The app's film as the laptop shows it: inside the screen's round corners, behind the open phone and its shade."""
    # The phone's crop starts at PHONE on the plate. Where it covers the screen, its own film stays in view (home.html).
    shot = [np.zeros((*plate.shape[:2], *a.shape[2:]), "uint8") for a in phone]
    for whole, a in zip(shot, phone):
        whole[PHONE] = a
    shot = [a[SCREEN] for a in shot]

    def frame(file):
        behind = plate.astype("f")
        display(behind, halved(file, APP))
        return composite(behind[SCREEN], shot, cover[SCREEN])

    with ThreadPoolExecutor(4) as pool:
        for start in range(0, len(files), 16):
            yield from pool.map(frame, files[start : start + 16])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="directory for the ten rendered files")
    parser.add_argument("frames", type=Path, help="the PNGs of qa/showcase.spec.ts's \"showcase hero\"")
    args = parser.parse_args()
    output = args.output
    output.mkdir(exist_ok=True, parents=True)
    frames = sorted(args.frames.glob("*.png"))
    inner = sharpen(rgb(hero / "duo-open-1376.webp"), 0.38)
    outer = sharpen(rgb(hero / "duo-closed-672.webp"), 0.33)
    if inner.shape != (968, 1376, 3) or outer.shape != (978, 672, 3):
        raise ValueError("Unexpected Duo display size")
    themes = ("dark", "light")
    first = np.zeros((APP + 1, WIDTH, 3), "uint8")
    first[:APP] = halved(frames[0], APP)
    first = filmed(first)[:APP]
    (dark, cover), (light, _) = laptop([25, 25, 25], False, first), laptop([235, 235, 231], True, first)
    plates = [dark, light]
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
            backgrounds = [np.full((940, 1220, 3), p[0, 0], "uint8") if phone else p[PHONE] for p in plates]
            shade = None if phone else cover[PHONE]
            ends = [
                encode(
                    (composite(bg, render(lib, inner, outer, i, phone), shade) for i in range(58)),
                    output / f"fold-{mode}-{theme}.mp4",
                    work,
                    24,
                    "veryslow",
                )
                for theme, bg in zip(themes, backgrounds)
            ]
            for pose, pair in zip(("closed", "open"), zip(*ends)):
                still(output, f"fold-{mode}-{pose}", pair)
        settled = render(lib, inner, outer, 57, False)
        encode(story(frames, dark, cover, settled), output / "showcase-hero.mp4", work, 15, "slow")


if __name__ == "__main__":
    main()
