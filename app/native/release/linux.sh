#!/usr/bin/env bash
# The Linux downloads from what build.sh left: linux.sh <version> <folder>
#
#   fleetd-native-<version>-<machine>.AppImage   one file that runs anywhere and updates itself
#   fleetd-native-<version>-<machine>.deb        a package; its updates are the person's to install
#
# Needs mksquashfs and dpkg-deb. The AppImage is the pinned runtime with a squashfs behind it, which is all
# appimagetool would do.
set -euo pipefail
version="${1:?version}" out="$(cd "${2:?folder}" && pwd)"
here="$(cd "$(dirname "$0")" && pwd)"
machine="$(cat "$out/machine")"
name="fleetd-native-$version-$machine"
case "$machine" in
  linux-x86_64) arch=amd64 runtime=x86_64 sum=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d ;;
  linux-arm64) arch=arm64 runtime=aarch64 sum=00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444 ;;
  *) echo "$machine isn't Linux" >&2; exit 1 ;;
esac
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

root="$tmp/root"
install -Dm755 "$out/fleetd-native" "$root/usr/bin/fleetd-native"
install -Dm644 "$here/sh.fleetd.native.desktop" "$root/usr/share/applications/sh.fleetd.native.desktop"
install -Dm644 "$here/icon.png" "$root/usr/share/icons/hicolor/256x256/apps/sh.fleetd.native.png"
install -Dm644 "$out/licences.txt" "$root/usr/share/doc/fleetd-native/copyright"

mkdir -p "$root/DEBIAN"
# After glibc's: what the program opens by itself as it runs, which no look at the file finds. A desktop with Wayland
# has the last X11 one only by chance, and without it nothing shows.
cat > "$root/DEBIAN/control" <<CONTROL
Package: fleetd-native
Version: $version
Architecture: $arch
Maintainer: fleetd contributors <https://github.com/unlaboredlabs/fleetd>
Installed-Size: $(du -sk "$root/usr" | cut -f1)
Depends: libgcc-s1, libc6 (>= $("$here/glibc.sh" "$out/fleetd-native")), libfontconfig1, libx11-6, libxcb1, libxkbcommon0, libxkbcommon-x11-0, xdg-utils
Recommends: libvulkan1, libwayland-client0, xdg-desktop-portal
Section: devel
Priority: optional
Homepage: https://fleetd.sh
Description: fleetd native, an experimental fleetd desktop app
 Installs beside the fleetd app and shares nothing with it.
CONTROL
# The same input gives the same files.
SOURCE_DATE_EPOCH=0 dpkg-deb --root-owner-group -Zxz -z9 --build "$root" "$out/$name.deb" > /dev/null
rm -r "$root/DEBIAN"

got="${FLEETD_NATIVE_RUNTIME:-$out/runtime-$runtime}"
if [ ! -f "$got" ]; then
  curl -fsSL --retry 3 -o "$got" "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-$runtime"
fi
echo "$sum  $got" | sha256sum --check --quiet
ln -s usr/bin/fleetd-native "$root/AppRun"
ln -s usr/share/applications/sh.fleetd.native.desktop usr/share/icons/hicolor/256x256/apps/sh.fleetd.native.png "$root/"
ln -s sh.fleetd.native.png "$root/.DirIcon"
env -u SOURCE_DATE_EPOCH mksquashfs "$root" "$tmp/files" -quiet -no-progress -root-owned -noappend -no-xattrs -no-exports \
  -b 1M -comp zstd -Xcompression-level 22 -mkfs-time 0 -all-time 0
cat "$got" "$tmp/files" > "$tmp/app"
chmod 755 "$tmp/app"
mv "$tmp/app" "$out/$name.AppImage"
ls -l "$out/$name.AppImage" "$out/$name.deb"
