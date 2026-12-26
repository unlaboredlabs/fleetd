#!/usr/bin/env bash
# The app's icon, once more after app/icon changed: today's mark on its night ground, so the two apps can be told apart
# in a Dock. Writes icon.png (Linux) and icon.icns (macOS) beside this script. Needs rsvg-convert and python3.
set -euo pipefail
cd "$(dirname "$0")"
svgs=../../icon
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
for name in mac mac-small; do
  # The colours of app/icon/ios-dark.svg.
  sed -e 's/#f7f3ec/#252a32/g; s/#e3dbd0/#101419/g; s/#576d8e/#748bac/g; s/#3f587c/#5b7499/g' "$svgs/$name.svg" > "$tmp/$name.svg"
done
rsvg-convert -w 32 -h 32 "$tmp/mac-small.svg" -o "$tmp/32.png"
for size in 64 128 256 512; do rsvg-convert -w $size -h $size "$tmp/mac.svg" -o "$tmp/$size.png"; done
cp "$tmp/256.png" icon.png
# An .icns is its pictures one after the other, each behind its kind and its length. 1024 px is left out: it alone is
# bigger than all the others. The smallest two are those of a sharp screen, 16 and 32 points twice as large: macOS shows
# the kinds for a plain one (icp4, icp5) as coloured noise when they hold a PNG.
python3 - "$tmp" <<'PY'
import pathlib, struct, sys
kinds = {32: b"ic11", 64: b"ic12", 128: b"ic07", 256: b"ic08", 512: b"ic09"}
parts = b""
for size, kind in kinds.items():
    png = (pathlib.Path(sys.argv[1]) / f"{size}.png").read_bytes()
    parts += kind + struct.pack(">I", len(png) + 8) + png
pathlib.Path("icon.icns").write_bytes(b"icns" + struct.pack(">I", len(parts) + 8) + parts)
PY
ls -l icon.png icon.icns
