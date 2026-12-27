#!/usr/bin/env bash
# Builds the Postgres that self-hosted fleetd brings along, from its source and for the computer this runs on:
# `build-postgres.sh <folder>` leaves postgres-<version>-<platform>.tar.gz there, with bin/, lib/, share/ and
# PostgreSQL's licence (COPYRIGHT), which has to go with every copy. .github/workflows/postgres.yml runs it for each
# platform, tries what it made and publishes it.
#
# It runs from whatever folder it is unpacked in and needs nothing of the computer but the system's own C library: its
# only connections are fleetd's, on the same computer, so it is built without OpenSSL, and it sorts by the C library's
# rules or its own, so without ICU. On Linux it is built in AlmaLinux 8, which makes glibc 2.28 the oldest it runs on.
# On a Mac it needs Apple's command line tools, and the result runs on macOS 13 or newer.
#
# For a new version: change these two lines (the checksum is in <the source's address>.sha256), have the workflow
# publish it, then pin what it published in ../src/self_hosted/postgres_program.ts.
VERSION=18.7
SHA256=441dfae4280cae3e0425e5f876f80559fb0731c140f1aae22b3e5a54d0411bfd
set -euo pipefail

mkdir -p "${1:?the folder to put it in}"
out=$(cd "$1" && pwd)
source=https://ftp.postgresql.org/pub/source/v$VERSION/postgresql-$VERSION.tar.bz2
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
# On a failure the end of what the step said is worth reading; else none of it is.
quietly() { "$@" > "$work/log" 2>&1 || { tail -n 40 "$work/log"; exit 1; }; }

curl -fsSL --retry 3 -o source.tar.bz2 "$source"
echo "$SHA256  source.tar.bz2" | shasum -a 256 -c -
mkdir source made
tar -xjf source.tar.bz2 -C source --strip-components 1

# The paths in it are of no folder that exists: Postgres finds its own files from where its program is.
options=(--prefix=/pg --without-icu --without-readline --without-zlib)
case $(uname -s)-$(uname -m) in
  Linux-x86_64) platform=linux-x64 ;;
  Linux-aarch64) platform=linux-arm64 ;;
  Darwin-x86_64) platform=darwin-x64 ;;
  Darwin-arm64) platform=darwin-arm64 ;;
  *) echo "no build for $(uname -sm)"; exit 1 ;;
esac
if [ "$(uname -s)" = Linux ]; then
  # Its programs and its modules find its libraries beside them (make turns $$ into $).
  options+=(--disable-rpath LDFLAGS="-Wl,-rpath,'\$\$ORIGIN/../lib:\$\$ORIGIN/..'")
else
  export MACOSX_DEPLOYMENT_TARGET=13.0
fi
cd source
quietly ./configure "${options[@]}"
quietly make -j"$(getconf _NPROCESSORS_ONLN)"
quietly make install DESTDIR="$work/made"
cp COPYRIGHT "$work/made/pg/"
cd "$work/made/pg"
# What only compiling against it needs.
rm -rf include lib/pkgconfig lib/postgresql/pgxs lib/*.a

find bin lib -type f | while read -r file; do
  if [ "$(uname -s)" = Linux ]; then
    [ "$(head -c 4 "$file" | tail -c 3)" = ELF ] || continue
    strip --strip-unneeded "$file"
    needs=$(ldd "$file" | awk '/not found/ || $1 !~ /^(linux-vdso|\/lib.*\/ld-linux|lib(c|m|dl|rt|pthread|pq|ecpg|pgtypes)\.)/')
  else
    [[ $(file -b "$file") == Mach-O* ]] || continue
    # The same for a Mac, whose programs name a library by its path. A changed one has to be signed again to run at all;
    # `-` signs it with nobody's key.
    up=$(dirname "${file#*/}")
    [ "$up" = . ] && up=.. || up=../..
    otool -L "$file" | awk '/\/pg\/lib\// { print $1 }' | while read -r library; do
      install_name_tool -change "$library" "@loader_path/$up/lib/${library##*/}" "$file"
    done
    install_name_tool -id "@loader_path/${file##*/}" "$file"
    quietly codesign --force --sign - "$file"
    needs=$(otool -L "$file" | awk 'NR > 1 && $1 !~ /^(\/usr\/lib\/|\/System\/|@loader_path\/)/')
  fi
  [ -z "$needs" ] || { echo "$file needs what a computer may not have: $needs"; exit 1; }
done

cd "$work"
tar -czf "$out/postgres-$VERSION-$platform.tar.gz" -C made/pg .
ls -l "$out/postgres-$VERSION-$platform.tar.gz"
