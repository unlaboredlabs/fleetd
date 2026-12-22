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


# The laptop's screen on the plate: a 14-inch MacBook Pro's 3024x1964 and its menu bar's strip. SCREEN is the app's film:
# the strip's last row, the app and two rows of the bezel, so that its first row and its size are even. On a screen of one
# pixel to a point it then lies on whole pixels, and smoothing its last row never draws the app onto the bezel.
LEFT, TOP, WIDTH, BAR, APP = 156, 97, 1554, 38, 971
SCREEN = (slice(TOP + BAR - 1, TOP + BAR + APP + 2), slice(LEFT, LEFT + WIDTH))


def halved(file, height, mode="RGB"):
    """A capture at twice the plate's pixels, averaged down to them."""
    a = np.array(Image.open(file).convert(mode))[: 2 * height]
    if a.shape[:2] != (2 * height, 2 * WIDTH):
        raise ValueError(f"{file} is {a.shape[1]}x{a.shape[0]}, not {2 * WIDTH} wide and {2 * height} tall")
    return sharpen(cv.resize(a, (WIDTH, height), interpolation=cv.INTER_AREA), 0.16)


def smooth(x, y, x0, y0, x1, y1, r):
    """`rounded` with Apple's corners, which ease into the straight rather than meet it."""
    u = (np.maximum(x0 - x, x - x1) + r).clip(0)
    v = (np.maximum(y0 - y, y - y1) + r).clip(0)
    out = np.maximum(np.maximum(x0 - x, x - x1), np.maximum(y0 - y, y - y1))
    return np.where((u > 0) & (v > 0), r - (u**2.35 + v**2.35) ** (1 / 2.35), -out)


def display(buf, app):
    """Put the app's window on the screen, its corners as macOS rounds them."""
    y, x = np.ogrid[:APP, :WIDTH]
    window = smooth(x + 0.5, y + 0.5, 0, 0, WIDTH, APP, 13) + 0.5
    apply(buf[TOP + BAR : TOP + BAR + APP, LEFT : LEFT + WIDTH], app, window)


def desktop():
    """What shows of the desktop around the window: a pale sky, the menu bar's ink on it (menu.swift), and the window's
    own shade under its top edge."""
    y, x = np.mgrid[: BAR + APP, :WIDTH].astype("f")
    t = x / WIDTH
    sky = np.float32([221, 228, 236]) + (np.float32([233, 233, 236]) - np.float32([221, 228, 236])) * t[..., None]
    sky += (5 * bell((t - 0.32) / 0.2) - 4 * bell((t - 0.66) / 0.16))[..., None]
    sky *= (1 - 0.085 * np.exp(-(BAR - y - 0.5).clip(0) / 3.2))[..., None]
    menu = halved(HERE / "menu.png", BAR, "RGBA").astype("f")
    apply(sky[:BAR], np.float32([26, 27, 31]), menu[..., 3] / 255)
    return sky


def laptop(floor, light, app):
    """The machine on its floor, and how much of each pixel it covers. Drawn after Apple's own pictures of the 14-inch
    MacBook Pro, in silver: every proportion is that machine's at this screen's width."""
    y, x = np.ogrid[:1312, :2304]
    x = x.astype("f") + 0.5
    y = y.astype("f") + 0.5
    buf = np.full((1312, 2304, 3), floor, dtype="f")
    mid = LEFT + WIDTH / 2
    # The lid reaches 27 px past the screen; the base is wider, being nearer.
    lid0, lid1, lid = LEFT - 27, LEFT + WIDTH + 27, TOP - 27
    deck0, deck1, deck, foot = mid - 909, mid + 909, 1148, 1210
    shadow = span(x, deck0 + 116, deck1 - 60, 62) * bell((y - foot - 9) / 34) * (0.105 if light else 0.46)
    shadow += span(x, deck0 + 90, deck1 - 66, 40) * bell((y - foot - 8) / 9) * 0.39
    shadow += span(x, deck0 + 118, deck1 - 100, 52) * span(y, foot - 2, foot + 6, 5) * 0.6
    apply(buf, 0, shadow)
    cover = np.zeros((1312, 2304), "f")

    # The lid, from its edge in: the aluminium shell seen edge-on, the dark seal the glass sits in, the glass.
    d = np.where(y < deck, smooth(x, y, lid0, lid, lid1, 1300, 51), -9)
    down = sat((y - lid) / (deck - lid))
    # How far each point of the edge looks up at the light, which hangs over the left: full along the top, brightest
    # round the left corner, dying away down the sides.
    ny, nx = np.gradient(smooth(x, y, lid0, lid, lid1, 1300, 51))
    lit = sat(0.92 * ny + 0.42 * nx)
    along = 0.86 + 0.14 * bell((x - 520) / 520) - 0.1 * sat((x - 1050) / 700)
    side = (0.5 + 0.16 * (x < mid)) * (1 - 0.42 * down)
    rim = 44 + 122 * np.maximum(lit * along, side)
    # Across its four pixels: a finer bright line where the edge turns, then the lip before the seal.
    rim = rim * (1 + 0.2 * bell((d - 1.3) / 0.8) - 0.16 * bell((d - 3.1) / 0.8))
    apply(buf, gray(rim), d + 0.5)
    seal = 17 + 13 * lit * along + 9 * bell((d - 7.4) / 0.8) * (0.35 + 0.65 * lit)
    apply(buf, gray(seal), d - 3.2)
    glass = 3.2 + 1.5 * bell((x + 0.35 * y - 420) / 420)
    # Under the glass, the hinge's cover: a hair of light on its top edge, then dark towards the base.
    chin = y - (TOP + BAR + APP + 13)
    hinge = 5 + 15 * np.exp(-chin.clip(0) / 13) + 13 * bell((chin - 0.7) / 0.7)
    hinge = hinge * (0.75 + 0.25 * bell((x - 560) / 620))
    glass = np.where(chin > 0, hinge, glass)
    pane = np.minimum(d - 8.1, smooth(x, y, lid0 + 7.6, lid, lid1 - 7.6, deck + 0.6, 19))
    apply(buf, gray(glass), pane)
    cover = np.maximum(cover, sat(d + 0.5))

    # The screen, round at the top as the lid is, square at the bottom, and the notch: the bezel itself reaching down
    # round the camera, 185x32 of the screen's 1512 points, flowing out of the edge and round at its foot.
    sy, sx = np.ogrid[: BAR + APP, :WIDTH]
    screen = desktop()
    area = (slice(TOP, TOP + BAR + APP), slice(LEFT, LEFT + WIDTH))
    around = buf[area].copy()
    off = np.abs(sx + 0.5 - WIDTH / 2)
    notch = smooth(off, sy + 0.5, -99, -99, 95, 33, 10.5) + 0.5
    notch = np.maximum(notch, np.where((off < 100.5) & (sy < 6), np.hypot(off - 100.5, sy + 0.5 - 5.5) - 5, -9))
    shown = sat(smooth(sx + 0.5, sy + 0.5, 0, 0, WIDTH, 9999, 24) + 0.5) * (1 - sat(notch))
    buf[area] = around + (screen - around) * shown[..., None]
    display(buf, app)
    # The camera, seen only by a trace of the light in its glass.
    lens = np.hypot(x - mid, y - TOP - 14.5)
    apply(buf, gray(np.float32(12)), sat(5.9 - lens) * 0.9)
    apply(buf, gray(np.float32(6)), sat(4.6 - lens))
    apply(buf, [17, 22, 34], sat(2.6 - lens))
    apply(buf, [42, 52, 70], 0.8 * bell(np.hypot(x - mid + 0.8, y - TOP - 13.6) / 0.9))

    # The base, edge-on. Its feet: a short collar of the same metal, then rubber.
    for at in [deck0 + 162, deck1 - 162]:
        z = (y - foot).clip(0)
        w = 60 - 0.32 * z - 0.11 * z * z
        d = np.minimum(w - np.abs(x - at), foot + 9 - y)
        # The collar catches the light on its two shoulders, and the floor's on its rim.
        turned = np.abs(x - at) / 60
        collar = 62 + 78 * bell((turned - 0.84) / 0.14) + 20 * bell((x - at + 14) / 30)
        collar = collar * (1 - 0.6 * np.exp(-z / 1.1)) + 26 * bell((z - 3.4) / 0.8)
        rubber = 24 + 12 * bell((turned - 0.8) / 0.12)
        tone = collar + (rubber - collar) * sat((z - 4.2) / 1.2)
        apply(buf, gray(tone), sat(d + 0.5) * (y > foot - 4))
        cover = np.maximum(cover, sat(d + 0.5) * (y > foot - 4))
    v = y - deck
    tall = foot - deck
    end = np.minimum(x - deck0, deck1 - x)
    mask = sat(smooth(x, y, deck0, deck - 90, deck1, foot, 36) + 0.5) * sat(v + 0.5)
    # Milled aluminium under one wide light overhead: brightest left of the middle, less towards the ends; the face even
    # to two thirds down, then turning under into shade, with the floor's own light on the last of it.
    q = v / tall
    face = 158 + 26 * bell((x - mid + 210) / 560) + 7 * bell((x - mid - 560) / 300) - 9 * sat(q / 0.6)
    turn = sat((q - 0.52) / 0.3)
    turn = turn * turn * (3 - 2 * turn) * (0.42 + 0.58 * bell((x - mid) / 640))
    under = 96 + 30 * bell((q - 0.93) / 0.1)
    tone = face * (1 - turn) + turn * under
    tone += 34 * bell((v - 0.7) / 1.0) - 7 * bell((v - 3.4) / 1.8)
    tone *= 1 - 0.55 * sat((q - 0.955) / 0.045)
    # Round each end the light runs down the corner in a bright band that dies where the corner turns under, with a
    # darker one inside it.
    fall = 1 - sat((q - 0.5) / 0.42) ** 1.5
    band = end - 2.5 * sat(q) ** 2
    shine = np.where(band < 16, bell((band - 16) / 5.5), bell((band - 16) / 8.5))
    tone = tone * (1 - 0.15 * bell(end / 4)) + (58 * shine - 17 * bell((end - 40) / 13)) * fall
    # The blasted metal's own grain, too fine to see as such.
    grain = cv.GaussianBlur(np.random.default_rng(14).normal(size=(foot - deck + 1, 2304)).astype("f"), (0, 0), 0.7)
    tone[deck : foot + 1] += 3 * grain
    apply(buf, gray(tone), mask)
    cover = np.maximum(cover, mask)
    # The opening for a finger: a scoop out of the top edge, its floor full in the light, its two ends curving down
    # into it from the dark.
    into = 158 - 20 * (1 - np.sqrt(1 - sat(v / 24.5) ** 2)) - np.abs(x - mid)
    scoop = sat(smooth(np.abs(x - mid), v, -99, -60, 158, 23, 20) + 0.5) * sat(v + 0.5)
    bowl = 206 + 14 * bell((x - mid + 60) / 110) - 10 * sat(v / 23)
    bowl = bowl * (1 - 0.86 * np.exp(-((into.clip(0) / 7.5) ** 1.4))) + 12 * bell((v - 21.8) / 0.9) * sat((into - 6) / 10)
    apply(buf, gray(bowl), scoop)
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
    # The laptop's small text is seen beside the film's, which is finer than the phone's screens need.
    quality = 94 if name == "back" else 88
    Image.fromarray(rgba).save(output / f"{name}.webp", method=6, quality=quality, alpha_quality=100)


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


def encode(frames, output, work, crf, preset, *options):
    """Write 60 fps `frames` as H.264; returns the first and the last."""
    temp = Path(work) / "clip.mp4"
    first = last = film = None
    for last in frames:
        if film is None:
            first = last
            # Convert the sRGB samples to limited-range BT.709 YUV. Stream one frame at a time.
            codec = ["-c:v", "libx264", "-preset", preset, "-crf", crf, "-threads", 2, *options]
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


def rests(files, first):
    """What still moves at the film's end, and from which frame each such place can hold how `first` shows it.

    The recording runs one frame into the next round, which must look as the first did: the loop is the app's own. All
    that may differ is what never quite stands still: the bots, come to rest a fraction of a pixel off, and a working
    mark. Each takes its first look as soon as it is closest to it.
    """
    after = halved(files[-1], APP)
    moved = cv.dilate((cv.absdiff(first, after).max(2) > 0).astype("uint8"), np.ones((17, 17), "uint8"))
    boxes = [tuple(b[:4]) for b in cv.connectedComponentsWithStats(moved)[2][1:]]
    if any(w > 90 or h > 90 for _, _, w, h in boxes):
        raise ValueError(f"The app's round doesn't end as it began: {boxes}")
    # The bots' last second, in which they come to rest.
    at = range(len(files) - 61, len(files) - 1)
    with ThreadPoolExecutor(4) as pool:
        late = pool.map(lambda i: [halved(files[i], APP)[y : y + h, x : x + w] for x, y, w, h in boxes], at)
        off = [[cv.absdiff(a, first[y : y + h, x : x + w]).mean() for a, (x, y, w, h) in zip(f, boxes)] for f in late]
    held = []
    for (x, y, w, h), far in zip(boxes, np.array(off).reshape(len(at), len(boxes)).T):
        near = int(np.flatnonzero(far <= far.min() + 0.02)[-1])
        if far[near] > 1.6:
            raise ValueError(f"Nothing at {x},{y} comes back to how it began: {far[near]:.2f}")
        print(f"at rest from frame {at[near]}: {w}x{h} at {x},{y}, off by {far[near]:.2f}")
        held.append((at[near], (slice(y, y + h), slice(x, x + w))))
    return held


def story(files, plate, cover, phone):
    """The app's film as the laptop shows it: inside the screen's round corners, behind the open phone and its shade."""
    # The phone's crop starts at PHONE on the plate. Where it covers the screen, its own film stays in view (home.html).
    shot = [np.zeros((*plate.shape[:2], *a.shape[2:]), "uint8") for a in phone]
    for whole, a in zip(shot, phone):
        whole[PHONE] = a
    shot = [a[SCREEN] for a in shot]
    first = halved(files[0], APP)
    held = rests(files, first)

    def frame(i):
        app = halved(files[i], APP)
        for start, box in held:
            if i >= start:
                app[box] = first[box]
        behind = plate.astype("f")
        display(behind, app)
        return composite(behind[SCREEN], shot, cover[SCREEN])

    with ThreadPoolExecutor(4) as pool:
        for start in range(0, len(files) - 1, 16):
            yield from pool.map(frame, range(start, min(start + 16, len(files) - 1)))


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
    first = halved(frames[0], APP)
    (dark, cover), (light, _) = laptop([25, 25, 25], False, first), laptop([235, 235, 231], True, first)
    plates = [dark, light]
    for plate in plates:
        plate[SCREEN] = filmed(plate[SCREEN])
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
        # One key frame, as a second would show as a pulse. The round's two ends are finer than the rest, so that the still
        # and the film, and the last frame and the first, differ by nothing one can see.
        end = len(frames) - 2
        zones = f"zones=0,1,q=13/{end - 25},{end},q=13"
        options = ["-tune", "animation", "-g", "9999", "-refs", "5", "-x264-params", zones]
        encode(story(frames, dark, cover, settled), output / "showcase-hero.mp4", work, 21, "veryslow", *options)


if __name__ == "__main__":
    main()
