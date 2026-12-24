# fleetd on X

The profile picture and banner of fleetd's X account, with the sources and scripts that build them.

## Files

| File | What |
| --- | --- |
| `avatar-1024.png` | Profile picture at 1024×1024 (upload this to X): flat blue Pebble tilted slightly on marigold. |
| `avatar-400.png` | The same at 400×400, X's display size. |
| `banner-3000.jpg` | Banner at 3000×1000 JPEG, under 2 MB (upload this to X): the dark desktop app window rising from a mountain lake. |
| `banner-1500.png` | The same at 1500×500 PNG (1× size). |
| `avatar.py` | Builds `avatar-1024.png` and `avatar-400.png` from Pebble's outline (`app/desktop/src/shared/bot.ts`) using headless Chrome and Pillow. |
| `banner.py` | Builds `banner-3000.jpg` and `banner-1500.png` from `sources/lake-althoff.jpg` and `sources/window-dark.png`. |
| `sources/lake-althoff.jpg` | Background photograph, 4501×3001 (source and licence below). |
| `sources/window-dark.png` | Real desktop app screenshot (dark theme, `acme/storefront` sample workspace, 125% zoom). |
| `sources/capture.patch` | Patch against commit `e3566779b` that adds the banner fixture and capture script for `sources/window-dark.png`. |

## What to upload to X

- **Profile picture:** `avatar-1024.png` (1024×1024 PNG; X downscales to 400×400, crops to a circle, zooms about 5%, and displays down to 32 px).
- **Banner:** `banner-3000.jpg` (3000×1000 JPEG, quality 95, ~830 KB — stays under X's 2 MB upload limit while keeping 2× resolution; X scales to 1500×500, places the profile picture over the lower left, and crops the sides on phones).

## Background photo and licence

- **Photograph:** "Lake Water" by Jannelle Althoff, via StockSnap (4501×3001): https://stocksnap.io/photo/lake-water-9QMQWBYESD
- **Licence:** CC0 (public domain) — free for commercial use, editing allowed, no attribution required.
- **Changes made:** Cropped and brightened; the dark desktop app window and its rippled reflection in the lake are composited onto it by `banner.py`.

The profile picture uses only Pebble's own outline (`app/desktop/src/shared/bot.ts` / `site/pebble.js`); nothing third-party is included.

## Rebuild

Create a Python environment with Pillow, NumPy and OpenCV (plus headless Chrome for `avatar.py` and ImageMagick `magick`/`convert` for `banner.py`):

```sh
python3 -m venv "${TMPDIR:-/tmp}/fleetd-x-venv"
"${TMPDIR:-/tmp}/fleetd-x-venv/bin/pip" install numpy opencv-python-headless pillow
"${TMPDIR:-/tmp}/fleetd-x-venv/bin/python" site/brand/x/avatar.py
"${TMPDIR:-/tmp}/fleetd-x-venv/bin/python" site/brand/x/banner.py
```

Set `CHROME` when Chrome is not `google-chrome`.

### Re-capturing the app screenshot

`sources/window-dark.png` is the real desktop app at commit `e3566779b` on a made-up `acme/storefront` workspace at 125% zoom (Mac window buttons drawn on, sample-data banner, start-of-conversation line and timestamp hidden). To capture it again, check out `e3566779b`, apply `site/brand/x/sources/capture.patch`, and in `app/desktop`:

```sh
pnpm install && pnpm qa:build
node fixtures/build.ts showcase-banner
QA_SCALE=4 node qa/bannerShot.ts banner125 dark window-dark.png
```

Nothing on fleetd.sh uses these files, and no check or build of the site reads them. Like the rest of `site/`, they are served as they are under `/brand/x/`.
