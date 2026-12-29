#!/bin/sh
# fleetd installer: curl -fsSL https://fleetd.sh | sh
#
#   sh -s -- [--no-app] [--app] [--no-init] [--uninstall]
#   FLEETD_JOIN_CODE=<code> sh -s -- --join <workspace url> [--machine-id <id>] [--git-identity "Name <email>"] [--rejoin]
#            [--mac] [--version <workspace's version>]
#
# Installs the fleetd CLI to ~/.fleetd/bin/fleetd (symlinked from ~/.local/bin/fleetd) and the desktop app to
# /Applications/fleetd.app on macOS (where a copy already is, or ~/Applications when this user can't write
# /Applications: mac_apps), or an AppImage in ~/.local/share/fleetd/app on Linux (only with a display, or
# --app); the app then updates itself. The CLI needs macOS 13 (Bun's floor): on an older Mac the installer stops before
# changing anything. It replaces the earlier GPUI app in the same place; the new app takes over its
# workspace key when it first opens. Every download is checked against the release's checksums, which come out of its
# release.signed, a file fleetd's release key signed (signed). Safe to run again; it replaces what it installed.
# With a terminal it then runs `fleetd init` (the setup wizard) on it; --no-init, or no terminal, only installs.
# With --join and a code (the command `fleetd pair --worker` prints) it runs `fleetd init --join` instead, which
# makes this machine a worker of that workspace without asking for its address or code, with or without a terminal.
# The one-time code comes in FLEETD_JOIN_CODE and goes on to fleetd in its environment, which only this user reads:
# never in a command's arguments, which any user on the machine can list (ps). --code still works, for older lines.
# --mac joins the agents' Mac (docs: agents-mac.md): run in Terminal logged in at the Mac's screen (an admin's account
# is fine), which it checks before it downloads anything; it installs no app there.
# --version (in the agents' Mac's join line) installs the workspace's own build and channel: a tagged version (1.2.3)
# from its own release, an edge one (0.9.819+20261224.0123abc) from its build's release when edge's signed rollout lists
# it; one edge no longer offers gives the newest build that has reached everyone, and the workspace's Update then brings
# the workspace level with it. FLEETD_CHANNEL is then not read.
#
# FLEETD_CHANNEL=edge|stable picks the release (default edge, the newest build of main; nightly, its name until
# D203, is edge too). Every build goes out on edge (D701); stable, a tagged release, has none yet, and says so.
# FLEETD_BASE_URL points at another directory of release assets: its release.signed is checked the same way, and a
# directory without one (someone's own build) is read by its release.json or SHA256SUMS.
#
# Everything runs from main at the end, so a partly downloaded script does nothing.
set -eu

REPO="unlaboredlabs/fleetd"

# The oldest build this script installs (at_least): a release or a rollout that offers an older one is not installed.
# Raise it only to a build everyone has had for 3 hours or more, never halted or pulled (docs: releases, Rings): while
# the build a release offers is older than this, the script installs nothing.
min_build=0.9.819

# Who signs fleetd's releases (signed): fleetd/src/update/release-certs.pem, line for line, one or more certificates
# or public keys. A file signed by any of them is taken, so a new key is listed here before it starts to sign. Only a
# certificate's key is read, never its dates.
release_certs() {
  cat <<'CERTS'
-----BEGIN CERTIFICATE-----
MIICzzCCAbegAwIBAgIJUCiNhBB6+n6pMA0GCSqGSIb3DQEBCwUAMBExDzANBgNV
BAMTBmZsZWV0ZDAeFw0yNjEwMjkwOTU2NDFaFw0zNjEwMjkwOTU2NDFaMBExDzAN
BgNVBAMTBmZsZWV0ZDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBANN+
TCCfD15QEOpJ5uLx+hLHCH7wOOWcr+6Um6UAnxRJdMAU1AcsL8864zgf73rzGeDt
IpAqKzFXPJuYg+ggerW4SQJiFfTPctT65u0Og+eek38QNEDARID/dXLFzin66Fv7
eKCbtv2rCHyW4sIF5lu9mqguFQ33dp3Ph9KEThmBj8wi066+9zzO0PWo5PYDkUrL
FYIN/2V7XvnnFTmODrahLMo3BPm4zzzPMgX9teqaRYdUUgKOFf9632DxIRuzDfiy
ft4YOUguLBspEzHDv/9ZSVqOSITrFKb89t1MDgQTKpKWURM4Zg6ZXqpG6hS+N8xW
3/KXQv8+rjvWre5znhcCAwEAAaMqMCgwDgYDVR0PAQH/BAQDAgeAMBYGA1UdJQEB
/wQMMAoGCCsGAQUFBwMDMA0GCSqGSIb3DQEBCwUAA4IBAQCYMGn6PDVMPyLA/ff8
LzHqcf12jS8Z4cW7mBx3BzRQQ7+Q4EOjUICXks3EcYMoluBM6+1Mt1XrfxlWVE7l
3T59icRGOC+mEjljEDZ/eH1zV4RgpL+kRIYxylBYeGTYkVLqTG5iGOT5RGPifBxY
P7xeTVYLKmoO1HMD0D1gbJJTKm7Cn6KM9Tb0BJOhfJsc7CcwPIdfyJGQFBBp/hUP
z5OYj2SvBSmrnHKosL5H7jtYqgPs4labTTIQqzYZQFg1lbPRvyy3dGiTAL7/do4c
G7W+XG+dmb/lxLWnYwiUlQ5JwaefpgeL/O13V4R4w0lmrI9ynAeP3aot5cBa1pqE
uQsG
-----END CERTIFICATE-----
CERTS
}

# signs: the script lists a certificate. One that lists none (a fork that signs nothing) reads a release's plain files.
signs() { release_certs | grep -q '^-----BEGIN '; }

# Output. On a terminal (stdout and stderr both one, and no NO_COLOR, TERM=dumb or CI) each step shows as it runs, with
# a spinner, or a progress bar while it downloads, and turns into a ✓ line when done, as `fleetd init`'s checklist
# does; green is the one accent, details are dim. Anywhere else each step is one plain line, with no escape codes.
ui_init() {
  rich=0
  if [ -t 1 ] && [ -t 2 ] && [ -z "${NO_COLOR:-}" ] && [ -z "${CI:-}" ]; then
    case "${TERM:-dumb}" in dumb) ;; *) rich=1 ;; esac
  fi
  # live: a step's line is on the screen without its newline. job: the background command it shows. dc_pids and
  # app_bg_pid: active unwaited download/prefetch PIDs cleaned up on exit (cleared as soon as waited). why: stderr.
  live=0
  job=""
  dc_pids=""
  app_bg_pid=""
  app_bg_asset=""
  app_bg_dest=""
  why=""
  tick=0.1
  barw=24
  [ "$rich" = 1 ] || return 0
  sleep 0.1 2>/dev/null || tick=1
  cols="$( (stty size </dev/tty) 2>/dev/null | cut -d' ' -f2)"
  case "$cols" in "" | *[!0-9]*) cols=80 ;; esac
  # The bar's line is 56 columns beside it; a narrower terminal gets a shorter bar, or none, rather than a wrapped line.
  barw=$((cols - 58))
  [ "$barw" -le 24 ] || barw=24
  [ "$barw" -ge 8 ] || barw=0
}

paint() { if [ "$rich" = 1 ]; then printf '\033[%sm%s\033[0m' "$1" "$2"; else printf '%s' "$2"; fi; }
dim() { paint 2 "$1"; }

# unlive: clear a step's line still being drawn, so what comes next starts on an empty line.
unlive() {
  [ "$live" = 1 ] || return 0
  printf '\r\033[2K'
  live=0
}

# row <mark> <title> <detail>: a step's line. The titles line up, as a column.
row() { printf '%s  %s%s' "$1" "$(paint 1 "$(printf '%-10s' "$2")")" "$(dim "$3")"; }

# draw <mark> <title> <detail>: a step while it runs, redrawn in place.
draw() {
  printf '\r\033[2K%s' "$(row "$@")"
  live=1
}

# done_step <title> <detail>: a step that's done.
done_step() {
  unlive
  printf '%s\n' "$(row "$(paint 32 ✓)" "$1" "$2")"
}

# say: a note. warn and die: on stderr, die's first line the error, then why (what a step that just failed said), then
# what to do about it.
say() {
  unlive
  if [ "$rich" = 1 ]; then printf '%s  %s\n' "$(dim │)" "$*"; else printf '%s\n' "fleetd: $*"; fi
}
warn() {
  unlive
  if [ "$rich" = 1 ]; then
    printf '%s\n' "$*" | {
      IFS= read -r first
      printf '%s  %s\n' "$(paint 33 !)" "$first"
      while IFS= read -r l; do printf '   %s\n' "$(dim "$l")"; done
    } >&2
  else
    printf '%s\n' "fleetd: $*" >&2
  fi
}
die() {
  unlive
  if [ "$rich" = 1 ]; then
    printf '%s\n' "$*" | {
      IFS= read -r first
      printf '%s  %s\n' "$(paint 31 ✗)" "$(paint 1 "$first")"
      [ -z "$why" ] || printf '%s\n' "$why" | while IFS= read -r l; do printf '   %s\n' "$(dim "$l")"; done
      while IFS= read -r l; do printf '   %s\n' "$l"; done
    } >&2
  else
    printf '%s\n' "fleetd: $*" >&2
  fi
  exit 1
}

# header <title>: the frame's top, as `fleetd init` opens its own.
header() {
  [ "$rich" = 1 ] || return 0
  printf '%s  \033[7m %s \033[0m\n%s\n' "$(dim ┌)" "$1" "$(dim │)"
}

# footer <line> [<line>]: the frame's bottom, under the steps.
footer() {
  if [ "$rich" = 1 ]; then
    printf '%s\n%s  %s\n' "$(dim │)" "$(dim └)" "$1"
    [ -z "${2:-}" ] || printf '   %s\n' "$2"
    printf '\n'
  else
    printf '\n%s\n' "$1"
    [ -z "${2:-}" ] || printf '%s\n' "$2"
  fi
}

# tilde <path>: <path> as ~/… under $HOME.
# shellcheck disable=SC2088 # the tilde is printed for the user to read
tilde() {
  case "$1" in
    "$HOME"/*) printf '~/%s' "${1#"$HOME"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# size <bytes>: 113.0 MB, 512 KB.
size() {
  if [ "$1" -ge 1000000 ]; then
    printf '%d.%d MB' $(($1 / 1000000)) $(($1 / 100000 % 10))
  elif [ "$1" -ge 1000 ]; then
    printf '%d KB' $(($1 / 1000))
  else
    printf '%d B' "$1"
  fi
}

# run_live <draw> <command>...: <command> in the background, with <draw> <spinner frame> on its line ten times a
# second until it ends; its status. Its stderr, which would draw across that line, is kept in $why when it fails, for
# die to show under the error. The cursor hides meanwhile (and comes back on exit, see main's trap).
run_live() {
  ui_draw="$1"
  shift
  printf '\033[?25l'
  "$@" 2>"$tmp/live.err" &
  job=$!
  n=0
  while kill -0 "$job" 2>/dev/null; do
    case $((n % 4)) in 0) f=◒ ;; 1) f=◐ ;; 2) f=◓ ;; *) f=◑ ;; esac
    n=$((n + 1))
    "$ui_draw" "$(paint 32 "$f")"
    sleep "$tick"
  done
  rc=0
  wait "$job" || rc=$?
  job=""
  unlive
  printf '\033[?25h'
  why=""
  [ "$rc" = 0 ] || why="$(cat "$tmp/live.err")"
  return "$rc"
}

# spin <title> <detail> <command>...: <command> as a step with a spinner on a terminal; elsewhere just <command>.
spin() {
  if [ "$rich" = 0 ]; then
    shift 2
    "$@"
    return
  fi
  spin_title="$1"
  spin_detail="$2"
  shift 2
  run_live spin_draw "$@"
}
spin_draw() { draw "$1" "$spin_title" "$spin_detail"; }

# kill_pids <pid list>: stop every running background PID in the space-separated list.
kill_pids() {
  for kp in $1; do
    kill "$kp" 2>/dev/null || true
  done
}

# get <curl arguments>: curl, which gives up on a connection not open within 20 s or a transfer under 1 KB/s for 30 s,
# and then tries 3 times more (curl retries a timeout), rather than wait forever on a network that dropped.
get() { curl -fsSL --connect-timeout 20 --speed-limit 1024 --speed-time 30 --retry 3 "$@"; }

# probe_range <url>: resolves redirects once and checks whether <url> is HTTP(S), supports byte ranges, and is large
# enough (>= 16 MiB) for parallel chunked download. Sets probe_eff and probe_len on success.
probe_range() {
  probe_eff=""
  probe_len=0
  case "$1" in http://* | https://*) ;; *) return 1 ;; esac
  probe_out="$(get -I -w '\nFLEETD_URL:%{url_effective}\n' "$1" 2>/dev/null)" || return 1
  probe_eff="$(printf '%s\n' "$probe_out" | sed -n 's/^FLEETD_URL://p' | tail -n 1)"
  probe_ar="$(printf '%s\n' "$probe_out" | awk 'tolower($1) == "accept-ranges:" { v = tolower($2) } END { gsub(/\r/, "", v); print v }')"
  probe_len="$(printf '%s\n' "$probe_out" | awk 'tolower($1) == "content-length:" { n = $2 + 0 } END { print n + 0 }')"
  case "$probe_eff" in http://* | https://*) ;; *) return 1 ;; esac
  [ "$probe_ar" = bytes ] && [ "$probe_len" -ge 16777216 ]
}

# sum_bytes <dir> <parts>: total bytes written across <dir>/p0 .. p<parts-1>.
sum_bytes() {
  sb_total=0
  sb_i=0
  while [ "$sb_i" -lt "$2" ]; do
    if [ -f "$1/p${sb_i}" ]; then
      sb_n=$(($(wc -c <"$1/p${sb_i}")))
      sb_total=$((sb_total + sb_n))
    fi
    sb_i=$((sb_i + 1))
  done
  printf '%s' "$sb_total"
}

# download_chunks <url> <dest> <what> <parts> <quiet>: downloads <url> in <parts> parallel byte-range streams when the
# server supports Range and the file is >= 16 MiB, assembling into <dest> (bytes in dl_got). Returns 100 when Range
# is unavailable so the caller uses single-stream.
download_chunks() {
  dc_url="$1"
  dc_dest="$2"
  dc_what="$3"
  dc_parts="$4"
  dc_quiet="$5"
  dl_got=0
  probe_range "$dc_url" || return 100
  dc_dir="$tmp/dl.$$.$(printf '%s' "$dc_what" | tr -c 'A-Za-z0-9' '_')"
  rm -rf "$dc_dir"
  mkdir -p "$dc_dir"
  dc_chunk=$((probe_len / dc_parts))
  dc_pids=""
  dc_i=0
  while [ "$dc_i" -lt "$dc_parts" ]; do
    dc_s=$((dc_i * dc_chunk))
    if [ "$dc_i" -eq $((dc_parts - 1)) ]; then
      dc_e=$((probe_len - 1))
    else
      dc_e=$(((dc_i + 1) * dc_chunk - 1))
    fi
    dc_len=$((dc_e - dc_s + 1))
    # --max-filesize aborts immediately at headers (exit 63) if a server ignores Range and sends a 200 full body.
    get -r "${dc_s}-${dc_e}" --max-filesize "$dc_len" -o "$dc_dir/p${dc_i}" -w '%{http_code}' "$probe_eff" \
      >"$dc_dir/s${dc_i}" 2>"$dc_dir/e${dc_i}" &
    dc_pids="${dc_pids}${dc_pids:+ }$!"
    dc_i=$((dc_i + 1))
  done
  if [ "$rich" = 1 ] && [ "$dc_quiet" = 0 ]; then
    dl_what="$dc_what"
    dl_total="$probe_len"
    printf '\033[?25l'
    dc_n=0
    while :; do
      dc_alive=0
      for dc_p in $dc_pids; do
        if kill -0 "$dc_p" 2>/dev/null; then dc_alive=1; break; fi
      done
      [ "$dc_alive" = 1 ] || break
      dl_got="$(sum_bytes "$dc_dir" "$dc_parts")"
      case $((dc_n % 4)) in 0) dc_f=◒ ;; 1) dc_f=◐ ;; 2) dc_f=◓ ;; *) dc_f=◑ ;; esac
      dc_n=$((dc_n + 1))
      download_draw_bar "$(paint 32 "$dc_f")"
      sleep "$tick"
    done
    unlive
    printf '\033[?25h'
  fi
  dc_rc=0
  dc_idx=0
  dc_wait="$dc_pids"
  for dc_p in $dc_wait; do
    dc_one=0
    wait "$dc_p" || dc_one=$?
    dc_pids="${dc_pids#"$dc_p"}"
    dc_pids="${dc_pids# }"
    if [ "$dc_one" != 0 ] && [ "$dc_rc" = 0 ]; then
      dc_rc="$dc_one"
      [ ! -f "$dc_dir/e${dc_idx}" ] || why="$(cat "$dc_dir/e${dc_idx}")"
    fi
    dc_idx=$((dc_idx + 1))
  done
  dc_pids=""
  if [ "$dc_rc" != 0 ]; then
    rm -rf "$dc_dir"
    if [ "$dc_rc" = 23 ] || offline "$dc_rc"; then return "$dc_rc"; fi
    return 100
  fi
  # Collect the checked parts in byte order. Write them directly and hash the finished file like any other download.
  set --
  dc_i=0
  while [ "$dc_i" -lt "$dc_parts" ]; do
    dc_s=$((dc_i * dc_chunk))
    if [ "$dc_i" -eq $((dc_parts - 1)) ]; then
      dc_e=$((probe_len - 1))
    else
      dc_e=$(((dc_i + 1) * dc_chunk - 1))
    fi
    dc_len=$((dc_e - dc_s + 1))
    dc_code=""
    [ ! -f "$dc_dir/s${dc_i}" ] || dc_code="$(cat "$dc_dir/s${dc_i}")"
    dc_part_got=0
    [ ! -f "$dc_dir/p${dc_i}" ] || dc_part_got=$(($(wc -c <"$dc_dir/p${dc_i}")))
    if [ "$dc_code" != 206 ] || [ "$dc_part_got" -ne "$dc_len" ]; then
      rm -rf "$dc_dir"
      return 100
    fi
    set -- "$@" "$dc_dir/p${dc_i}"
    dc_i=$((dc_i + 1))
  done
  rm -f "$dc_dest"
  cat "$@" >"$dc_dest" || dc_rc=23
  rm -rf "$dc_dir"
  [ ! -f "$dc_dest" ] || dl_got=$(($(wc -c <"$dc_dest")))
  if [ "$dc_rc" != 0 ] || [ "$dl_got" -ne "$probe_len" ]; then
    rm -f "$dc_dest"
    return 23
  fi
  [ "$dc_quiet" = 1 ] || done_step Download "$dc_what · $(size "$dl_got")"
  return 0
}

# download <url> <dest> <what>: curl <url> to <dest>; uses parallel byte-range chunks for large HTTP(S) downloads when
# supported, else single-stream curl with progress bar on a TTY.
download() {
  dl_dest="$2"
  dl_what="$3"
  dl_total=0
  dl_got=0
  dl_rc=0
  download_chunks "$1" "$2" "$3" 4 0 || dl_rc=$?
  if [ "$dl_rc" = 0 ]; then
    return 0
  elif [ "$dl_rc" != 100 ]; then
    return "$dl_rc"
  fi
  if [ "$rich" = 0 ]; then
    get -o "$2" "$1" || return
  else
    rm -f "$tmp/headers" "$2"
    run_live download_draw get -D "$tmp/headers" -o "$2" "$1" || return
  fi
  [ ! -f "$2" ] || dl_got=$(($(wc -c <"$2")))
  done_step Download "$dl_what · $(size "$dl_got")"
}
download_draw() {
  [ ! -f "$dl_dest" ] || dl_got=$(($(wc -c <"$dl_dest")))
  # Until the body flows the headers can still change: a redirect's Content-Length is the redirect's own.
  if [ "$dl_got" = 0 ] || [ "$dl_total" = 0 ]; then
    dl_total="$(awk 'tolower($1) == "content-length:" { n = $2 + 0 } END { print n + 0 }' "$tmp/headers" 2>/dev/null || echo 0)"
  fi
  download_draw_bar "$1"
}
download_draw_bar() {
  if [ "$dl_total" -gt 0 ] && [ "$dl_got" -le "$dl_total" ]; then
    pct=$((dl_got * 100 / dl_total))
    bar=""
    if [ "$barw" -gt 0 ]; then
      fill=$((dl_got * barw / dl_total))
      on=""
      off=""
      i=0
      # ${on}, not $on, before a non-ASCII character: macOS's sh, in a UTF-8 locale, reads ━'s first byte as part of a
      # bare name ("on?: unbound variable"). The installer test refuses a bare one.
      while [ "$i" -lt "$fill" ]; do
        on="${on}━"
        i=$((i + 1))
      done
      while [ "$i" -lt "$barw" ]; do
        off="${off}━"
        i=$((i + 1))
      done
      bar="$(paint 32 "$on")$(paint 90 "$off")  "
    fi
    printf '\r\033[2K%s  %s%s  %s%s%s' "$1" "$(paint 1 "$(printf '%-10s' Download)")" "$(dim "$dl_what")" "$bar" \
      "$(printf '%3d%%' "$pct")" "$(dim "  $(size "$dl_got") / $(size "$dl_total")")"
    live=1
  else
    draw "$1" Download "$dl_what · $(size "$dl_got")"
  fi
}

usage() {
  cat <<'EOF'
Usage: curl -fsSL https://fleetd.sh | sh -s -- [options]

  --no-app      install only the CLI
  --app         install the desktop app on Linux even without a display
  --no-init     don't start the setup wizard (fleetd init) after installing
  --join <url> [--machine-id <id>] [--git-identity "Name <email>"] [--rejoin] [--mac]
         [--version <version>]
                join that workspace as a worker (fleetd init --join) after installing,
                its one-time code in FLEETD_JOIN_CODE (or --code <code>):
                the command fleetd pair --worker prints on the workspace's machine;
                --mac joins the agents' Mac, from Terminal logged in at its screen;
                --version installs the workspace's own build
  --uninstall   stop and remove fleetd's services on this machine, then the CLI and
                the app (fleetd's data in ~/.fleetd stays)

Environment: FLEETD_CHANNEL=edge|stable (default edge), FLEETD_BASE_URL=<asset directory>
EOF
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    hash_line="$(sha256sum <"$1")" || return 1
  elif command -v shasum >/dev/null 2>&1; then
    hash_line="$(shasum -a 256 <"$1")" || return 1
  else
    die "need sha256sum or shasum to verify downloads
Install coreutils with this machine's package manager, then run the installer again."
  fi
  printf '%s' "${hash_line%% *}"
}

# pinned <asset> <sha256>: the name the release keeps <asset>'s build under for good (publish.sh): the first 16 hex
# digits of its SHA-256 before its extension (.zip, .AppImage), else at its end.
pinned() {
  hex="$(printf '%s' "$2" | cut -c1-16)"
  case "$1" in
    *.zip | *.AppImage) printf '%s-%s.%s\n' "${1%.*}" "$hex" "${1##*.}" ;;
    *) printf '%s-%s\n' "$1" "$hex" ;;
  esac
}

# pin <asset>: release.json's SHA-256 for <asset> (its sha256 map), or nothing.
pin() {
  [ -f "$tmp/release.json" ] || return 0
  name="$(printf '%s' "$1" | sed 's/[.]/\\./g')"
  tr -d ' \t\r\n' < "$tmp/release.json" | sed -n "s/.*\"sha256\":{[^}]*\"$name\":\"\([0-9a-f]\{64\}\)\".*/\1/p"
}

# signed <kind> <file> <json>: <file> is a release's signed file of <kind> (release or rollout: release.signed,
# rollout.signed), and one of release_certs signed it: the JSON it holds goes to <json>, byte for byte. Else 1, with
# $why saying what is wrong with it, and no <json>. The file is its kind's first line, the signature (RSA with
# SHA-256 over that line and the JSON) in base64 on the second, then the JSON to the end:
# .github/release/sign.sh writes it, and fleetd's programs read it the same way (fleetd/src/update/signed.ts).
signed() {
  command -v openssl >/dev/null 2>&1 || die "need openssl to check fleetd's release
Install it with this machine's package manager (sudo apt install openssl, say), then run the installer again."
  why=""
  sig_dir="$tmp/signed"
  rm -rf "$sig_dir" "$3"
  mkdir -p "$sig_dir"
  if [ "$(head -n 1 "$2" 2>/dev/null)" != "fleetd $1 v1" ]; then
    why="${2##*/} isn't a signed $1 file (its first line isn't \`fleetd $1 v1\`)"
    return 1
  fi
  sed -n 2p "$2" | openssl base64 -d -A >"$sig_dir/signature" 2>/dev/null || :
  { printf 'fleetd %s v1\n' "$1" && tail -n +3 "$2"; } >"$sig_dir/signed"
  release_certs | awk -v dir="$sig_dir" '
    /^-----BEGIN (CERTIFICATE|PUBLIC KEY)-----/ { n++; on = 1 }
    on { print > (dir "/cert-" n ".pem") }
    /^-----END / { on = 0 }'
  for sig_pem in "$sig_dir"/cert-*.pem; do
    [ -f "$sig_pem" ] || continue
    if grep -q 'BEGIN CERTIFICATE' "$sig_pem"; then
      openssl x509 -in "$sig_pem" -pubkey -noout >"$sig_pem.pub" 2>/dev/null || continue
    else
      cp "$sig_pem" "$sig_pem.pub"
    fi
    if openssl dgst -sha256 -verify "$sig_pem.pub" -signature "$sig_dir/signature" "$sig_dir/signed" >/dev/null 2>&1; then
      tail -n +3 "$2" >"$3"
      return 0
    fi
  done
  why="${2##*/} isn't signed by fleetd's release key"
  return 1
}

# at_least <build>: <build> is min_build or a newer one: three numbers (0.9.805), compared one by one. A build numbered
# any other way (the day-numbered ones from before 0.9, as 2026.11.23.11) is older than any of those.
at_least() {
  case "$1" in
    *[!0-9.]* | .* | *. | *..* | *.*.*.*) return 1 ;;
    *.*.*) ;;
    *) return 1 ;;
  esac
  al_build="$1"
  al_floor="$min_build"
  while [ -n "$al_build$al_floor" ]; do
    al_a="${al_build%%.*}"
    al_b="${al_floor%%.*}"
    case "$al_build" in *.*) al_build="${al_build#*.}" ;; *) al_build="" ;; esac
    case "$al_floor" in *.*) al_floor="${al_floor#*.}" ;; *) al_floor="" ;; esac
    case "${al_a:-0}" in *[!0-9]* | ??????????*) return 1 ;; esac
    [ "${al_a:-0}" -eq "${al_b:-0}" ] && continue
    [ "${al_a:-0}" -gt "${al_b:-0}" ] && return 0
    return 1
  done
  return 0
}

# too_old <build>: stop, a release that offers <build> is older than this script installs.
too_old() {
  die "the release offers fleetd $1, older than this installer installs ($min_build); nothing was changed
Run the installer again; if it keeps failing, report it at https://github.com/$REPO/issues."
}

# reached_everyone: the newest build in rollout.json (the signed file's, newest first) that passed its tests at least 3
# hours ago, when the staged rollout has it with everyone (fleetd/src/update/rollout.ts), and was neither halted nor
# pulled, as "<build> <version> <sha256 of this machine's CLI>"; nothing when there is none. Times compare as text.
# reached_everyone <version>: the build of that version instead, however far it has gone out (a workspace runs it),
# unless it was pulled.
reached_everyone() {
  re_until=$(($(date +%s) - 3 * 60 * 60))
  re_until="$(date -u -d "@$re_until" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$re_until" +%Y-%m-%dT%H:%M:%SZ)"
  tr -d ' \t\r\n' <"$tmp/rollout.json" | awk -v until="$re_until" -v asset="fleetd-bun-$os-$arch" -v named="${1:-}" '
    function text(entry, name) {
      if (!match(entry, "\"" name "\":\"[^\"]*\"")) return ""
      return substr(entry, RSTART + length(name) + 4, RLENGTH - length(name) - 5)
    }
    {
      n = split($0, entries, /[{]"build":/)
      for (i = 2; i <= n; i++) {
        entry = "\"build\":" entries[i]
        passed = text(entry, "passedAt")
        sha = text(entry, asset)
        if (named != "") {
          if (text(entry, "version") != named) continue
          if (text(entry, "pulledAt") != "" || length(sha) != 64) exit
        } else if (passed == "" || passed > until || text(entry, "haltedAt") text(entry, "pulledAt") != "" || length(sha) != 64) continue
        print text(entry, "build"), text(entry, "version"), sha
        exit
      }
    }'
}

# pick_build: edge's newest build is still going out in stages, so the CLI is the newest one that has reached everyone:
# cli_base, cli_sha and version name it. A machine whose fleetd is newer already keeps the release's newest, never an
# older one than it has. A worker (--version) gets its workspace's own build when the rollout lists it, unpulled, no
# older than min_build and no older than this machine has, and the newest that has reached everyone when it doesn't.
# A release directory of someone's own (FLEETD_BASE_URL) may have no rollout, just its build, and so may the release
# of a script that lists no certificate (signs), which reads the plain rollout.json.
pick_build() {
  pb_file=rollout.signed
  signs || pb_file=rollout.json
  pb_rc=0
  spin Release "looking for the newest build that has reached everyone" get -o "$tmp/$pb_file" "$base/$pb_file" 2>/dev/null || pb_rc=$?
  ! offline "$pb_rc" || fetch_failed "$pb_rc" "$base/$pb_file" "$tmp/$pb_file"
  if [ "$pb_rc" != 0 ]; then
    rm -f "$tmp/$pb_file"
    if [ -n "${FLEETD_BASE_URL:-}" ] || ! signs; then return 0; fi
    # A rollout's step replaces edge's rollout.signed, which isn't there for that moment: the second look is 10 s on.
    sleep 10
    get -o "$tmp/$pb_file" "$base/$pb_file" 2>/dev/null || fetch_failed "$?" "$base/$pb_file" "$tmp/$pb_file"
  fi
  ! signs || signed rollout "$tmp/rollout.signed" "$tmp/rollout.json" || die "$why; nothing was changed
Run the installer again; if it keeps failing, report it at https://github.com/$REPO/issues."
  pb_have=""
  [ ! -e "$bin_dir/fleetd" ] || pb_have="$("$bin_dir/fleetd" --version 2>/dev/null </dev/null | sed -n 's/^\(fleetd \)\{0,1\}\([0-9][0-9.]*\).*/\2/p' | head -n 1)" || pb_have=""
  pb_pick=""
  [ -z "$hub_version" ] || pb_pick="$(reached_everyone "$hub_version")"
  [ -z "$pb_pick" ] || at_least "${pb_pick%% *}" || pb_pick=""
  # The workspace's build is older than this machine has: the newest that has reached everyone, as without --version.
  # shellcheck disable=SC2030 # this one comparison's own floor
  [ -z "$pb_pick" ] || [ -z "$pb_have" ] || (min_build="$pb_have" && at_least "${pb_pick%% *}") || pb_pick=""
  [ -n "$pb_pick" ] || pb_pick="$(reached_everyone)"
  [ -n "$pb_pick" ] || die "no build of fleetd for $os $arch has reached everyone yet; nothing was changed
Check this machine's clock (it says $(date -u '+%Y-%m-%d %H:%M') UTC), then run the installer again in a few hours."
  IFS=' ' read -r pb_build pb_version pb_sha <<PICK
$pb_pick
PICK
  at_least "$pb_build" || too_old "$pb_build"
  if [ -e "$bin_dir/fleetd" ]; then
    # shellcheck disable=SC2030 # this one comparison's own floor
    [ -n "$pb_have" ] && (min_build="$pb_have" && at_least "$pb_build") || return 0
  fi
  if [ -n "${FLEETD_BASE_URL:-}" ]; then cli_base="$base/build-$pb_build"; else cli_base="${base%/*}/build-$pb_build"; fi
  cli_sha="$pb_sha"
  version="$pb_version"
}

# offline <curl's exit status>: curl got no answer at all (no DNS, no connection, a timeout, TLS cut off): this machine's
# network, which asking for another file or release doesn't get past.
offline() { case "$1" in 6 | 7 | 28 | 35 | 52 | 56) return 0 ;; *) return 1 ;; esac; }

# lists: the release's release.signed into $tmp: fleetd's releases all hold one, and nothing else of theirs says what a
# release is. A directory of someone's own (FLEETD_BASE_URL) without one, and a script that lists no certificate (a
# fork that signs nothing), give release.json, else (a release from before it) SHA256SUMS. With no network it stops at
# the first: each further try waited up to 90 s on one that never answers.
lists() {
  rc=0
  if signs; then
    get -o "$tmp/release.signed" "$base/release.signed" 2>/dev/null || rc=$?
    [ "${rc}" != 0 ] || return 0
    rm -f "$tmp/release.signed"
    ! offline "${rc}" || return "${rc}"
    [ -n "${FLEETD_BASE_URL:-}" ] || return "${rc}"
    rc=0
  fi
  get -o "$tmp/release.json" "$base/release.json" 2>/dev/null || rc=$?
  [ "${rc}" != 0 ] || return 0
  rm -f "$tmp/release.json"
  ! offline "${rc}" || return "${rc}"
  get -o "$tmp/SHA256SUMS" "$base/SHA256SUMS"
}

# fetch_failed <curl's exit status> <url> <dest>: die with what stopped <url>'s download into <dest>, and what to do.
fetch_failed() {
  host="$(printf '%s' "$2" | sed 's#^[a-z]*://##; s#/.*##')"
  case "$1" in
    23) die "could not write to $(tilde "$(dirname "$3")"): the disk is full, or that folder can't be written
Free some space (df -h $(tilde "$(dirname "$3")") shows how much is left), then run the installer again." ;;
    6) die "could not download fleetd: this machine can't look up ${host}
Check this machine's network and DNS, then run the installer again." ;;
    7 | 28 | 35 | 52 | 56) die "could not download fleetd: this machine can't reach ${host}
Check this machine's connection (and its proxy, if it uses one), then run the installer again." ;;
    *) die "download failed: $2
Check this machine's connection and run the installer again." ;;
  esac
}

# start_prefetch_app <asset> <dest>: downloads and hashes a pinned app asset in the background while the CLI downloads
# and installs, overlapping the two transfers. Cleans up its own child curls if cancelled.
start_prefetch_app() {
  pf_asset="$1"
  pf_dest="$2"
  pf_expected="$(pin "$pf_asset")"
  [ -n "$pf_expected" ] || return 0
  case "$base" in http://* | https://*) ;; *) return 0 ;; esac
  pf_file="$(pinned "$pf_asset" "$pf_expected")"
  pf_url="$base/$pf_file"
  app_bg_asset="$pf_asset"
  app_bg_dest="$pf_dest"
  (
    dc_pids=""
    app_bg_pid=""
    trap 'kill_pids "$dc_pids"' EXIT INT TERM
    pf_rc=0
    download_chunks "$pf_url" "$pf_dest" "the app" 4 1 || pf_rc=$?
    if [ "$pf_rc" = 100 ]; then
      pf_rc=0
      get -o "$pf_dest" "$pf_url" 2>"$tmp/app.err" || pf_rc=$?
      if [ "$pf_rc" = 0 ]; then
        dl_got=$(($(wc -c <"$pf_dest")))
      fi
    elif [ "$pf_rc" != 0 ] && [ -n "${why:-}" ]; then
      printf '%s' "$why" >"$tmp/app.err"
    fi
    if [ "$pf_rc" != 0 ]; then
      printf 'fail %s %s\n' "$pf_rc" "$pf_url" >"$tmp/app.status"
    elif ! pf_actual="$(sha256 "$pf_dest")" || [ "$pf_actual" != "$pf_expected" ]; then
      rm -f "$pf_dest"
      printf 'mismatch %s %s\n' "$pf_expected" "$pf_actual" >"$tmp/app.status"
    else
      printf 'ok %s %s\n' "$pf_actual" "$dl_got" >"$tmp/app.status"
    fi
  ) &
  app_bg_pid=$!
}

# consume_prefetch <asset> <dest> <what>: waits for start_prefetch_app if it matches <asset> and <dest>, reporting the
# same Download and Checksum steps (or failing identically on error/mismatch).
consume_prefetch() {
  [ -n "$app_bg_pid" ] && [ "$app_bg_asset" = "$1" ] && [ "$app_bg_dest" = "$2" ] || return 1
  if [ "$rich" = 1 ] && kill -0 "$app_bg_pid" 2>/dev/null; then
    printf '\033[?25l'
    pf_n=0
    while kill -0 "$app_bg_pid" 2>/dev/null; do
      case $((pf_n % 4)) in 0) pf_f=◒ ;; 1) pf_f=◐ ;; 2) pf_f=◓ ;; *) pf_f=◑ ;; esac
      pf_n=$((pf_n + 1))
      draw "$(paint 32 "$pf_f")" Download "$3"
      sleep "$tick"
    done
    unlive
    printf '\033[?25h'
  fi
  wait "$app_bg_pid" || true
  app_bg_pid=""
  app_bg_asset=""
  app_bg_dest=""
  [ -f "$tmp/app.status" ] || return 1
  IFS=' ' read -r pf_state pf_a pf_b <"$tmp/app.status"
  case "$pf_state" in
    ok)
      done_step Download "$3 · $(size "$pf_b")"
      checked "$pf_a"
      return 0
      ;;
    mismatch)
      die "checksum mismatch for $1 (expected $pf_a, got $pf_b); not installing
Run the installer again; if it keeps failing, report it at https://github.com/$REPO/issues."
      ;;
    fail)
      why=""
      [ ! -f "$tmp/app.err" ] || why="$(cat "$tmp/app.err")"
      fetch_failed "$pf_a" "$pf_b" "$2"
      ;;
    *) return 1 ;;
  esac
}

# fetch <asset> <dest> <what>: download one release asset and check it. Edge republishes its names in place, and a
# reader can get one build's checksums and another's bytes under them, so a release.json that pins <asset> names its
# build's own copy, which never changes: its checksum and bytes are always one build's. A signed release has no
# <asset> its release.signed doesn't pin. A release without pins is checked against SHA256SUMS: one going up replaces
# its assets first and SHA256SUMS last, so a mismatch reads both again, twice, 10 s apart, before it refuses.
fetch() {
  if consume_prefetch "$1" "$2" "$3"; then
    return 0
  fi
  expected="$(pin "$1")"
  from="$base"
  case "$1" in fleetd-bun-*) if [ -n "$cli_sha" ]; then expected="$cli_sha" from="$cli_base"; fi ;; esac
  if [ -n "$expected" ]; then
    file="$(pinned "$1" "$expected")"
    rc=0
    download "$from/$file" "$2" "$3" || rc=$?
    [ "${rc}" = 0 ] || fetch_failed "${rc}" "$from/$file" "$2"
    actual="$(sha256 "$2")"
    [ "$actual" = "$expected" ] || die "checksum mismatch for $1 (expected $expected, got $actual); not installing
Run the installer again; if it keeps failing, report it at https://github.com/$REPO/issues."
    checked "$actual"
    return 0
  fi
  [ ! -f "$tmp/release.signed" ] || return 1
  [ -f "$tmp/SHA256SUMS" ] || get -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" || die "could not download $base/SHA256SUMS
Check this machine's connection and run the installer again."
  tries=0
  while :; do
    expected="$(awk -v n="$1" '$2 == n || $2 == "*" n { print $1 }' "$tmp/SHA256SUMS")"
    [ -n "$expected" ] || return 1
    rc=0
    download "$base/$1" "$2" "$3" || rc=$?
    [ "${rc}" = 0 ] || fetch_failed "${rc}" "$base/$1" "$2"
    actual="$(sha256 "$2")"
    if [ "$actual" = "$expected" ]; then
      checked "$actual"
      return 0
    fi
    rm -f "$2"
    tries=$((tries + 1))
    [ "$tries" -le 2 ] || die "checksum mismatch for $1 (expected $expected, got $actual); not installing
Run the installer again; if it keeps failing, report it at https://github.com/$REPO/issues."
    warn "checksum mismatch for $1, perhaps a new release going up; checking again in 10 s"
    sleep 10
    get -o "$tmp/SHA256SUMS" "$base/SHA256SUMS" || die "could not download $base/SHA256SUMS
Check this machine's connection and run the installer again."
  done
}

# checked <sha256>: the download matched the release's checksum.
checked() { done_step Checksum "sha256 $(printf '%s' "$1" | cut -c1-12)… matches the release"; }

# swap <new> <dest>: put a new file or directory in place by renaming, never by writing into the old one. A running
# binary keeps its old inode; macOS kills a process whose signed binary is overwritten in place.
swap() {
  if [ -d "$2" ] && [ ! -L "$2" ]; then
    rm -rf "$2.old"
    mv "$2" "$2.old"
    mv "$1" "$2"
    rm -rf "$2.old"
  else
    mv -f "$1" "$2"
  fi
}

install_cli() {
  asset="fleetd-bun-$os-$arch"
  # A build with a built-in database lists its program beside the CLI. A copied
  # single-platform folder calls its CLI just "fleetd".
  archive=""
  if [ -f "$tmp/SHA256SUMS" ]; then
    names="$(awk '{sub(/^\*/, "", $2); print $2}' "$tmp/SHA256SUMS")"
    if printf '%s\n' "$names" | grep -qx fleetd; then asset=fleetd; fi
  else
    names="$(tr -d ' \t\r\n' < "$tmp/release.json" | tr ',' '\n' | sed -n 's/.*"\(postgres-[^"]*\)":"[^"]*".*/\1/p')"
  fi
  if [ "$asset" = fleetd ] || printf '%s\n' "$names" | grep -q '^postgres-'; then
    archive="$(printf '%s\n' "$names" | grep -E "^postgres-[0-9]+([.][0-9]+)*-$os-${arch}[.]tar[.]gz$" || true)"
    [ "$(printf '%s\n' "$archive" | grep -c .)" = 1 ] || die "expected one database program for $os-$arch in this build; nothing was changed"
    if [ -e "$HOME/.fleetd/hub/hub.sqlite" ] || { [ -e "$bin_dir/fleetd" ] && [ -z "$(find "$bin_dir" -name 'postgres-*.tar.gz' -print 2>/dev/null)" ]; }; then
      die "this build can't read the existing fleetd installation; nothing was changed"
    fi
    fetch "$archive" "$tmp/$archive" "Postgres" || die "no checksum for $archive"
  fi
  mkdir -p "$bin_dir"
  if ! fetch "$asset" "$bin_dir/.fleetd.new" "the CLI"; then
    rm -f "$bin_dir/.fleetd.new"
    warn "no CLI for $os-$arch on the $channel channel yet; skipping it"
    return 0
  fi
  chmod 755 "$bin_dir/.fleetd.new"
  if [ -n "$archive" ]; then
    mv -f "$tmp/$archive" "$bin_dir/$archive"
  fi
  swap "$bin_dir/.fleetd.new" "$bin_dir/fleetd"
  mkdir -p "$HOME/.local/bin"
  link="$HOME/.local/bin/fleetd"
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    done_step Install "$(tilde "$bin_dir/fleetd")"
    warn "$link exists and is not ours; leaving it (fleetd is at $bin_dir/fleetd)"
  else
    ln -sfn "$bin_dir/fleetd" "$link"
    done_step Install "$(tilde "$bin_dir/fleetd")"
    case ":$PATH:" in
      *":$HOME/.local/bin:"*) done_step PATH "$(tilde "$link")" ;;
      *) add_path ;;
    esac
  fi
  installed=1
}

# The line add_path puts in a shell's startup file, and uninstall takes out again. Single quotes: it is written as is.
# shellcheck disable=SC2016
PATH_LINE='export PATH="$HOME/.local/bin:$PATH" # added by fleetd'

# profile: the startup file of this user's shell, where ~/.local/bin goes on PATH; nothing for a shell that takes no
# sh line (fish). bash on macOS opens login shells, which read ~/.bash_profile.
profile() {
  case "${SHELL:-}" in
    */zsh) printf '%s' "${ZDOTDIR:-$HOME}/.zshrc" ;;
    */bash) if [ "$(uname -s)" = Darwin ]; then printf '%s' "$HOME/.bash_profile"; else printf '%s' "$HOME/.bashrc"; fi ;;
    */fish) ;;
    *) printf '%s' "$HOME/.profile" ;;
  esac
}

# add_path: ~/.local/bin isn't on PATH, so `fleetd` alone isn't found: it goes on it for every new shell, in the
# shell's startup file, unless that file has a line for it already; this shell gets the line to paste.
add_path() {
  file="$(profile)"
  # shellcheck disable=SC2016
  now='export PATH="$HOME/.local/bin:$PATH"'
  if [ -z "$file" ]; then
    done_step PATH "$(tilde "$link")"
    warn "$(tilde "$HOME/.local/bin") isn't on your PATH: fish_add_path ~/.local/bin puts it there"
  elif [ -f "$file" ] && grep -q '\.local/bin' "$file"; then
    done_step PATH "$(tilde "$link") · $(tilde "$file") adds $(tilde "$HOME/.local/bin") in new shells"
    say "in this one, run: ${now}"
  elif printf '\n%s\n' "$PATH_LINE" >>"$file" 2>/dev/null; then
    done_step PATH "$(tilde "$link") · added $(tilde "$HOME/.local/bin") to PATH in $(tilde "$file")"
    say "new shells find fleetd; in this one, run: ${now}"
  else
    done_step PATH "$(tilde "$link")"
    warn "$(tilde "$HOME/.local/bin") isn't on your PATH, and $(tilde "$file") can't be written: add this line to your shell's startup file
${now}"
  fi
}

# mac_apps: the one folder fleetd.app goes in on a Mac. The .dmg drags it to /Applications and the app updates itself
# where it is, so: /Applications when a copy is there already, else ~/Applications when one is there (an earlier
# install's), else /Applications when this user can write it (an admin can), else ~/Applications. A copy left in the
# other folder goes to the Trash when the app next opens, if it's older and not running (desktop's duplicateApp.ts).
# FLEETD_SYSTEM_APPS stands in for /Applications in tests.
mac_apps() {
  sys_apps="${FLEETD_SYSTEM_APPS:-/Applications}"
  if [ -d "${sys_apps}/fleetd.app" ] || { [ ! -d "${HOME}/Applications/fleetd.app" ] && [ -w "${sys_apps}" ]; }; then
    printf '%s' "${sys_apps}"
  else
    printf '%s' "${HOME}/Applications"
  fi
}

install_app_macos() {
  apps="$(mac_apps)"
  # A copy in /Applications another account put there: it stays, and updates itself; a second one would be a duplicate.
  if [ -d "${apps}/fleetd.app" ] && [ ! -w "${apps}" ]; then
    done_step App "$(tilde "${apps}/fleetd.app") is there already, and updates itself"
    warn "only an admin can replace it: to reinstall, run this as an admin, or drag fleetd from the .dmg to Applications"
    installed=1
    app_in=1
    return 0
  fi
  if ! fetch fleetd-desktop-macos-universal.zip "$tmp/app.zip" "the app"; then
    warn "no desktop app on the $channel channel yet; skipping it"
    return 0
  fi
  mkdir -p "$tmp/app" "${apps}"
  spin Unpack "the app" ditto -x -k "$tmp/app.zip" "$tmp/app"
  [ -d "$tmp/app/fleetd.app" ] || die "the app archive has no fleetd.app"
  rm -rf "${apps}/.fleetd.app.new"
  mv "$tmp/app/fleetd.app" "${apps}/.fleetd.app.new"
  gpui=0
  [ -e "${apps}/fleetd.app/Contents/MacOS/fleetd-app" ] && gpui=1
  swap "${apps}/.fleetd.app.new" "${apps}/fleetd.app"
  done_step Install "$(tilde "${apps}/fleetd.app")"
  [ "$gpui" = 0 ] || replaced_gpui
  installed=1
  app_in=1
}

# The GPUI app had the same bundle id and place; a copy of it still open keeps running until it quits.
replaced_gpui() {
  say "it replaces the previous fleetd app: quit that one if it is open. The new app keeps its pairing."
}

# fuse2: whether the AppImage can mount itself, which takes FUSE 2's libfuse.so.2. Ubuntu 24.04 and other newer
# distributions don't install it, and the AppImage then exits at once ("AppImages require FUSE to run"). Without it
# the menu entry runs the app unpacked instead (unpacked_launcher), asking nobody to install anything.
# With no ldconfig to ask, it is taken as there.
fuse2() {
  ldconfig="$(command -v ldconfig 2>/dev/null || true)"
  for c in /sbin/ldconfig /usr/sbin/ldconfig; do
    [ -n "$ldconfig" ] || { [ -x "$c" ] && ldconfig="$c"; }
  done
  [ -n "$ldconfig" ] || return 0
  "$ldconfig" -p 2>/dev/null | grep -q 'libfuse\.so\.2'
}

# unpacked_launcher <app dir>: the app's start where FUSE can't mount the AppImage. It runs the AppImage unpacked
# beside it, unpacked again only when the AppImage changed (the app updates it in place). APPIMAGE tells the app
# which file its updates replace, as the AppImage's own runtime would; APPIMAGE_EXTRACT_AND_RUN lets the new version
# start unpacked after an update. Unpacking needs no FUSE; if it fails, the AppImage unpacks itself at each start.
unpacked_launcher() {
  cat <<LAUNCHER
#!/bin/sh
dir='$1'
image="\$dir/fleetd-desktop.AppImage"
stamp=\$(stat -c '%s.%Y' "\$image" 2>/dev/null)
if [ "\$(cat "\$dir/unpacked/.stamp" 2>/dev/null)" != "\$stamp" ]; then
  rm -rf "\$dir/unpacked.new" && mkdir -p "\$dir/unpacked.new" &&
    (cd "\$dir/unpacked.new" && "\$image" --appimage-extract >/dev/null 2>&1) &&
    printf '%s\\n' "\$stamp" >"\$dir/unpacked.new/squashfs-root/.stamp" &&
    rm -rf "\$dir/unpacked" && mv "\$dir/unpacked.new/squashfs-root" "\$dir/unpacked" && rm -rf "\$dir/unpacked.new" ||
    exec env APPIMAGE_EXTRACT_AND_RUN=1 "\$image" "\$@"
fi
APPIMAGE="\$image" APPIMAGE_EXTRACT_AND_RUN=1 exec "\$dir/unpacked/AppRun" "\$@"
LAUNCHER
}

install_app_linux() {
  if ! fetch fleetd-desktop-linux-x86_64.AppImage "$tmp/fleetd-desktop.AppImage" "the app"; then
    warn "no desktop app for linux-$arch on the $channel channel yet; skipping it"
    return 0
  fi
  mkdir -p "$app_dir_parent" "$apps_dir"
  rm -rf "$app_dir.new"
  mkdir -p "$app_dir.new"
  gpui=0
  [ -e "$app_dir/fleetd-app" ] && gpui=1
  # The app updates this file in place, under the same name.
  mv "$tmp/fleetd-desktop.AppImage" "$app_dir.new/fleetd-desktop.AppImage"
  chmod 755 "$app_dir.new/fleetd-desktop.AppImage"
  launch="$app_dir/fleetd-desktop.AppImage"
  if ! fuse2; then
    unpacked_launcher "$app_dir" >"$app_dir.new/start"
    chmod 755 "$app_dir.new/start"
    launch="$app_dir/start"
    # Unpack once when FUSE 2 is absent: reuse the extracted icon instead of scanning the AppImage twice.
    if (cd "$app_dir.new" && ./fleetd-desktop.AppImage --appimage-extract >/dev/null 2>&1); then
      mv "$app_dir.new/squashfs-root" "$app_dir.new/unpacked"
      stat -c '%s.%Y' "$app_dir.new/fleetd-desktop.AppImage" >"$app_dir.new/unpacked/.stamp" 2>/dev/null || true
      cp -L "$app_dir.new/unpacked/fleetd-desktop.png" "$app_dir.new/fleetd.png" 2>/dev/null || true
    else
      rm -rf "$app_dir.new/squashfs-root"
    fi
  elif (cd "$tmp" && "$app_dir.new/fleetd-desktop.AppImage" --appimage-extract fleetd-desktop.png >/dev/null 2>&1); then
    cp -L "$tmp/squashfs-root/fleetd-desktop.png" "$app_dir.new/fleetd.png" 2>/dev/null ||
      mv "$tmp/squashfs-root/fleetd-desktop.png" "$app_dir.new/fleetd.png" 2>/dev/null || true
  fi
  swap "$app_dir.new" "$app_dir"
  # Named after the app's Wayland app_id / WM_CLASS (desktopName in app/desktop/package.json), so its windows get
  # this entry's name and icon. %u hands a fleetd:// pairing link to the app.
  cat >"$apps_dir/.fleetd-desktop.desktop.new" <<DESKTOP
[Desktop Entry]
Type=Application
Name=fleetd
Comment=Watch and steer your software factory
Exec=$launch %u
Icon=$app_dir/fleetd.png
Terminal=false
Categories=Development;
StartupWMClass=fleetd-desktop
MimeType=x-scheme-handler/fleetd;
DESKTOP
  mv "$apps_dir/.fleetd-desktop.desktop.new" "$apps_dir/fleetd-desktop.desktop"
  rm -f "$apps_dir/fleetd.desktop"
  if command -v xdg-mime >/dev/null 2>&1; then
    xdg-mime default fleetd-desktop.desktop x-scheme-handler/fleetd 2>/dev/null || true
  fi
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$apps_dir" 2>/dev/null || true
  fi
  done_step Install "$(tilde "$app_dir/fleetd-desktop.AppImage")"
  done_step Menu "$(tilde "$apps_dir/fleetd-desktop.desktop")"
  [ "$gpui" = 0 ] || replaced_gpui
  installed=1
  app_in=1
}

# units: fleetd's service files here, a path a line: what `fleetd init`, `machine add` and `init --join` write. One
# whose --home is outside ~/.fleetd runs another fleet (FLEETD_HOME), which `fleetd uninstall` leaves alone too.
units() {
  for u in "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/fleetd-hub.service" \
    "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/fleetd-node.service" \
    "$HOME/Library/LaunchAgents/sh.fleetd.hub.plist" "$HOME/Library/LaunchAgents/sh.fleetd.node.plist"; do
    [ -f "$u" ] || continue
    if grep -q -- '--home' "$u" && ! grep -qF "$HOME/.fleetd/" "$u"; then continue; fi
    printf '%s\n' "$u"
  done
}

# running [<what>]: the processes run from fleetd's CLI (<what> one of its commands, as session-host), "<pid> <command
# line>" a line. On Linux by what /proc says each runs, so one started as fleetd from PATH counts too, and so does a
# binary an earlier uninstall deleted under a running node; elsewhere (macOS) by ps's command line, which names the
# CLI as it was started. can_look: whether this machine lets it look at all.
running() {
  if [ -d /proc/self ]; then
    # Every process's binary in one ls, not a readlink each: a thousand processes took over ten seconds a look.
    # shellcheck disable=SC2012 # ls -l of /proc's links is the one-process way to read them all
    ls -l /proc/[0-9]*/exe 2>/dev/null | awk -v exe="$bin_dir/fleetd" '
      { at = index($0, " -> "); if (at == 0) next; to = substr($0, at + 4)
        if (to != exe && to != exe " (deleted)") next
        link = substr($0, 1, at - 1); sub(/\/exe$/, "", link); sub(/^.*\/proc\//, "", link); print link }' |
      while IFS= read -r pid; do
        printf '%s %s\n' "$pid" "$(tr '\000' ' ' 2>/dev/null <"/proc/$pid/cmdline")"
      done
  else
    { ps -eo pid=,args= 2>/dev/null || ps -o pid=,args= 2>/dev/null; } | awk -v exe="$bin_dir/fleetd" -v link="$HOME/.local/bin/fleetd" '
      { line = $0; sub(/^[ \t]*/, "", line); pid = line; sub(/[ \t].*$/, "", pid); sub(/^[0-9]+[ \t]+/, "", line) }
      $2 == exe || $2 == link { print pid " " line }'
  fi | awk -v what="${1:-}" '{ sub(/[ \t]+$/, "") } what == "" || $3 == what'
}
# app_running: the pids of the desktop app this installer put here, its main process only (its helpers have a --type and
# go with it). On Linux the AppImage runs from a mount, so it is known by the program's name and the APPIMAGE it was
# started from; a terminal the app opened has that variable too, and another name.
app_running() {
  if [ -d /proc/self ]; then
    # shellcheck disable=SC2012 # as in running
    ls -l $(grep -lF "APPIMAGE=${app_dir}/" /proc/[0-9]*/environ 2>/dev/null | sed 's/environ$/exe/') /dev/null 2>/dev/null |
      sed -n 's|^.* /proc/\([0-9]*\)/exe -> .*/fleetd-desktop\( (deleted)\)\{0,1\}$|\1|p' |
      while IFS= read -r pid; do
        ! tr '\000' ' ' 2>/dev/null <"/proc/$pid/cmdline" | grep -q -- ' --type=' || continue
        printf '%s\n' "$pid"
      done
  else
    ps -axo pid=,args= 2>/dev/null | awk -v own="$HOME/Applications/fleetd.app/Contents/MacOS/" -v sys="${sys_apps}/fleetd.app/Contents/MacOS/" -v can="$([ -w "${sys_apps}" ] && echo 1)" '
      index($2, own) == 1 || (can == 1 && index($2, sys) == 1) { print $1 }'
  fi
}

# close_app: the app asked to quit, as from its menu, before its files go. One that doesn't is the person's to quit.
close_app() {
  open="$(app_running)"
  [ -n "$open" ] || return 0
  # shellcheck disable=SC2086 # one pid a word
  kill $open 2>/dev/null || true
  i=0
  while [ -n "$(app_running)" ] && [ "$i" -lt 10 ]; do
    sleep 1
    i=$((i + 1))
  done
  if [ -z "$(app_running)" ]; then done_step Close "the fleetd app"; else warn "the fleetd app is still open: quit it yourself"; fi
}

can_look() { [ -d /proc/self ] || ps -o pid= >/dev/null 2>&1; }

user_ctl() { XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user "$@"; }

# stop_units: what `fleetd uninstall` does, without the CLI (an uninstall from before W890 deleted it under a running
# node): each service stopped and its file removed, then the agents' session hosts, which outlive the node on purpose,
# told to stop as the CLI's `session-host stop-all` would.
stop_units() {
  units | while IFS= read -r u; do
    case "$u" in
      *.service)
        # Only the unit the user's manager loaded from this very file: a unit of the same name from elsewhere is
        # another fleetd's.
        name="${u##*/}"
        from="$(user_ctl show -p FragmentPath --value "$name" 2>/dev/null || true)"
        if [ -z "$from" ] || [ "$from" = "$u" ]; then user_ctl disable --now "$name" 2>/dev/null || true; fi
        ;;
      *.plist)
        label="${u##*/}"
        target="gui/$(id -u)/${label%.plist}"
        launchctl bootout "$target" 2>/dev/null || true
        # As in the CLI, bootout can return while the old service still runs.
        waited=0
        while launchctl print "$target" >/dev/null 2>&1; do
          [ "$waited" -lt 100 ] || die "launchd still has $target loaded after 100 seconds"
          sleep 1
          waited=$((waited + 1))
        done
        ;;
    esac
    rm -f "$u"
    say "stopped and removed $(tilde "$u")"
  done
  ! command -v systemctl >/dev/null 2>&1 || user_ctl daemon-reload 2>/dev/null || true
  # Only root removes the drop-in setup wrote for the user's service manager (the CLI's uninstall does, with sudo).
  dropin="/etc/systemd/system/user@$(id -u).service.d/fleetd.conf"
  if [ -f "$dropin" ]; then
    off=""
    ! grep -qx '# fleetd turned linger on' "$dropin" 2>/dev/null || off="; loginctl disable-linger $(id -un)"
    say "left ${dropin}, which only root can remove: sudo sh -c \"rm -f ${dropin}${off}; systemctl daemon-reload\""
  fi
  hosts="$(running session-host | cut -d' ' -f1)"
  # shellcheck disable=SC2086 # one pid a word
  [ -z "$hosts" ] || kill $hosts 2>/dev/null || true
  i=0
  while [ -n "$(running session-host)" ] && [ "$i" -lt 10 ]; do
    sleep 1
    i=$((i + 1))
  done
}

# unpath: add_path's line out of each startup file it may be in, once nothing else is in ~/.local/bin, which other
# programs' installers use too.
unpath() {
  [ -z "$(ls -A "$HOME/.local/bin" 2>/dev/null)" ] || return 0
  for f in "${ZDOTDIR:-$HOME}/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do
    if [ ! -f "$f" ] || ! grep -qxF "$PATH_LINE" "$f"; then continue; fi
    grep -vxF "$PATH_LINE" "$f" >"$f.fleetd-tmp" || true
    cat "$f.fleetd-tmp" >"$f" && rm -f "$f.fleetd-tmp"
    say "took the PATH line out of $(tilde "$f")"
  done
}

# uninstall: fleetd's services stop and go first (`fleetd uninstall`), and only once none is left, and nothing runs from
# the CLI any more, do the CLI and the app go: a CLI deleted under a running node left it, and its agents, running
# from a deleted binary, and a service that crash-looped after the next reboot.
uninstall() {
  rc=127
  if [ -x "$bin_dir/fleetd" ]; then
    # Stops and removes this machine's services, the agents they left running and what setup arranged as root; keeps
    # their data.
    rc=0
    "$bin_dir/fleetd" uninstall || rc=$?
  fi
  # 126 and 127: no CLI that runs here (deleted, damaged, another machine's build). A CLI from before W890 removes only
  # the workspace's service and exits 0, so what it left goes the same way.
  case "$rc" in
    0) [ -z "$(units)" ] || stop_units ;;
    126 | 127) stop_units ;;
    *) die "fleetd uninstall stopped, so nothing else was removed
Fix what it said, then run the uninstall again." ;;
  esac
  # What runs from the CLI with no service left is a fleetd started by hand (fleetd workspace start, fleetd node run,
  # as init prints without systemd): it stops too, as its service would have.
  if [ -z "$(units)" ] && [ -n "$(running)" ]; then
    running | while IFS= read -r p; do say "stopping pid ${p%% *}, which you started yourself: ${p#* }"; done
    # shellcheck disable=SC2046 # one pid a word
    kill $(running | cut -d' ' -f1) 2>/dev/null || true
    i=0
    while [ -n "$(running)" ] && [ "$i" -lt 10 ]; do
      sleep 1
      i=$((i + 1))
    done
  fi
  left="$({
    units | sed 's/^/service: /'
    running | sed 's/^\([0-9]*\) \(.*\)$/running: pid \1, \2/'
  })"
  if [ -n "$left" ]; then
    die "fleetd still runs here, so its CLI stays for now
${left}
Stop what runs (kill -9 <pid> for one that didn't stop), then run the uninstall again."
  fi
  sys_apps="${FLEETD_SYSTEM_APPS:-/Applications}"
  close_app
  rm -rf "$bin_dir"
  link="$HOME/.local/bin/fleetd"
  if [ -L "$link" ] && [ "$(readlink "$link")" = "$bin_dir/fleetd" ]; then rm -f "$link"; fi
  unpath
  # fleetd.desktop is the GPUI app's menu entry.
  rm -rf "$HOME/Applications/fleetd.app" "$app_dir" "$apps_dir/fleetd.desktop" "$apps_dir/fleetd-desktop.desktop"
  # The app in /Applications (the .dmg's, or this installer's since it went there): this user can remove it when they
  # can write the folder; else it's an admin's to remove.
  if [ -d "${sys_apps}/fleetd.app" ]; then
    if [ -w "${sys_apps}" ]; then rm -rf "${sys_apps}/fleetd.app"; else warn "$(tilde "${sys_apps}/fleetd.app") stays: only an admin can remove it, by dragging it to the Trash"; fi
  fi
  rmdir "$app_dir_parent" "$HOME/.fleetd" 2>/dev/null || true
  if can_look; then
    done_step Remove "the fleetd CLI and app; no fleetd service or process is left"
  else
    done_step Remove "the fleetd CLI and app; no fleetd service is left"
    warn "this machine has neither ps nor /proc, so a fleetd you started yourself may still run: stop it yourself"
  fi
  kept=""
  [ ! -d "$HOME/.fleetd" ] || kept="$(tilde "$HOME/.fleetd")"
  for d in "${XDG_CONFIG_HOME:-$HOME/.config}/fleetd" "$HOME/Library/Application Support/fleetd"; do
    [ ! -d "$d" ] || kept="${kept:+${kept} and }$(tilde "$d")"
  done
  # The user a root install made (as_root) stays, with its home: repo clones, Claude Code, the gh login. Only root
  # removes it, and linger with it.
  user_line=""
  if [ "$(uname -s)" = Linux ] && [ "$(id -un)" = fleetd ]; then
    # Linger off first, or systemd starts the user's service manager again under userdel.
    off=""
    [ ! -f /var/lib/systemd/linger/fleetd ] || off="loginctl disable-linger fleetd; "
    user_line="The user fleetd stays, with its home (repo clones, Claude Code, its gh login). As root, to remove it too:
  ${off}pkill -u fleetd; sleep 2; userdel -r fleetd"
  fi
  if [ -n "$kept" ]; then
    footer "Your data stays in ${kept}: chats, settings, sign-ins and your agents' work. Delete it yourself if you want it gone." "$user_line"
  else
    footer "fleetd is gone from this machine." "$user_line"
  fi
}

# agents_mac_user: --mac joins the agents' Mac from the account logged in at its screen (an admin's is fine), where
# launchd runs its node. No app goes there.
agents_mac_user() {
  [ "$(uname -s)" = Darwin ] || die "--mac is for the agents' Mac: run the join line on a Mac, logged in at its screen"
  # launchd runs the node in the user's gui domain, which only a login at the Mac's screen makes (su and ssh don't).
  if ! launchctl print "gui/$(id -u)" >/dev/null 2>&1; then
    die "$(id -un) isn't logged in on this Mac's screen, and launchd runs fleetd's node only inside that login
su and ssh don't make one. Log in as $(id -un) at the Mac (Apple menu › Lock Screen, then pick $(id -un); or
over Screen Sharing), open Terminal there, and paste the join line again; nothing was changed."
  fi
  want_app=no
}

# join_hub: `fleetd init --join` with what `fleetd pair --worker` printed, so it doesn't ask for them. The terminal, when there
# is one, is its stdin, as when the command is typed there.
join_hub() {
  set -- init --join "$join"
  # The code in fleetd's environment; only a build from before it read it there gets it as --code.
  if "$bin_dir/fleetd" help 2>/dev/null | grep -q FLEETD_JOIN_CODE; then
    FLEETD_JOIN_CODE="$code"
    export FLEETD_JOIN_CODE
  else
    set -- "$@" --code "$code"
  fi
  [ -z "$machine_id" ] || set -- "$@" --machine-id "$machine_id"
  [ -z "$git_identity" ] || set -- "$@" --git-identity "$git_identity"
  [ "$rejoin" = 0 ] || set -- "$@" --rejoin
  [ "$mac" = 0 ] || set -- "$@" --mac
  if (: </dev/tty) 2>/dev/null; then
    "$bin_dir/fleetd" "$@" </dev/tty
  else
    "$bin_dir/fleetd" "$@" </dev/null
  fi
}

# shq <word>: <word> in single quotes, as sh reads it back.
shq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# gh_new: whether this machine's gh runs `gh pr update-branch --rebase`, which the merge train needs: gh 2.53 or newer.
# Ubuntu's and Debian's own gh packages (2.4 to 2.45) are older.
gh_new() {
  v="$(gh --version 2>/dev/null | sed -n '1s/^gh version \([0-9]*\)\.\([0-9]*\).*/\1 \2/p')"
  [ -n "$v" ] || return 1
  [ "${v% *}" -gt 2 ] || { [ "${v% *}" = 2 ] && [ "${v#* }" -ge 53 ]; }
}

# root_packages: what fleetd needs that this machine lacks and apt adds, a package a word: git, xz-utils (the node
# unpacks its tools with xz), iproute2 (pairing reads the address with ip) and, for a workspace, gh from GitHub's own
# apt repository, as the distribution's is too old for the merge train. Empty without apt-get.
root_packages() {
  command -v apt-get >/dev/null 2>&1 || return 0
  pkgs=""
  command -v git >/dev/null 2>&1 || pkgs="$pkgs git"
  command -v xz >/dev/null 2>&1 || pkgs="$pkgs xz-utils"
  command -v ip >/dev/null 2>&1 || pkgs="$pkgs iproute2"
  [ -n "$join" ] || gh_new || pkgs="$pkgs gh"
  printf '%s' "${pkgs# }"
}

# chrome_packages: the libraries agents' Chrome needs and a bare server lacks, and fonts to draw with, when any of them
# is missing here; empty without apt-get. Ubuntu 24.04 and Debian 13 on name some …t64. fleetd's own list is
# fleetd/src/node/browser/health.ts.
chrome_packages() {
  command -v apt-get >/dev/null 2>&1 && command -v dpkg >/dev/null 2>&1 || return 0
  t=""
  ! ls /var/lib/dpkg/info 2>/dev/null | grep -Eq 't64(:[a-z0-9]+)?\.list$' || t=t64
  libs="libnss3 libatk-bridge2.0-0$t libcups2$t libgbm1 libasound2$t libcairo2 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libxkbcommon0 fonts-liberation fonts-noto-color-emoji"
  # shellcheck disable=SC2086 # one package a word
  dpkg -s $libs >/dev/null 2>&1 || printf '%s' "$libs"
}

# apt_add <package>...: the packages, gh from cli.github.com/packages (GitHub's own repository); its output goes to
# $tmp/apt.log, and $why holds its end when it fails.
apt_add() {
  case " $* " in
    *" gh "*)
      mkdir -p /etc/apt/keyrings && chmod 755 /etc/apt/keyrings &&
        get -o /etc/apt/keyrings/githubcli-archive-keyring.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg &&
        chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg &&
        printf 'deb [arch=%s signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main\n' \
          "$(dpkg --print-architecture)" >/etc/apt/sources.list.d/github-cli.list || return 1
      ;;
  esac
  DEBIAN_FRONTEND=noninteractive apt-get update >"$tmp/apt.log" 2>&1 &&
    DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" >>"$tmp/apt.log" 2>&1
}

# as_root: on Linux as root, fleetd's agents can't run (Claude Code won't skip its permission prompts as root), so
# fleetd goes to a user of its own (D759): with a terminal, asked (yes by default), the user fleetd is made, linger
# turned on for it with systemd, and this installer run again as fleetd, with the same options and a join's code;
# without one, nothing is changed and the commands are printed. Not on fleetd's own computers (IS_SANDBOX), which claude
# trusts as root.
as_root() {
  [ "$os" = linux ] && [ "$(id -u)" = 0 ] && [ -z "${IS_SANDBOX:-}" ] || return 0
  shell=/bin/sh
  [ ! -x /bin/bash ] || shell=/bin/bash
  linger=""
  [ ! -d /run/systemd/system ] || linger="loginctl enable-linger fleetd && "
  line="curl -fsSL https://fleetd.sh | sh${args:+ -s --${args}}"
  su_line="su - fleetd -c $(shq "$line")"
  # A join's code goes to fleetd on su's stdin, which the installer then reads as its FLEETD_JOIN_CODE: never in su's
  # arguments, which any user on the machine can list (ps).
  if [ -n "$code" ]; then
    su_line="printf '%s\\n' $(shq "$code") | su - fleetd -c $(shq "IFS= read -r FLEETD_JOIN_CODE && export FLEETD_JOIN_CODE && $line")"
  fi
  steps="useradd -m -s $shell fleetd && ${linger}${su_line}"
  if ! [ -t 2 ] || ! (: </dev/tty) 2>/dev/null; then
    die "fleetd doesn't install for root: Claude Code won't run agents as root, so every agent would fail
Make a user for fleetd and install it as that user. As root:
  ${steps}
Nothing was changed."
  fi
  say "Claude Code won't run agents as root, so fleetd runs as a user of its own"
  pkgs="$(root_packages)"
  libs="$(chrome_packages)"
  question="Make the user fleetd and install fleetd as it?"
  adds="$(printf '%s' "$pkgs" | sed 's/ /, /g')"
  [ -z "$libs" ] || adds="${adds:+$adds and }the libraries agents' browser needs"
  [ -z "$adds" ] || question="Make the user fleetd, add $adds with apt, and install fleetd as it?"
  printf '%s  %s ' "$(paint 36 "?")" "$question [Y/n]" >&2
  answer=""
  IFS= read -r answer </dev/tty || true
  case "$answer" in
    "" | [Yy] | [Yy][Ee][Ss]) ;;
    *) die "not installed: fleetd doesn't install for root
To install it as a user of its own later, as root:
  ${steps}" ;;
  esac
  if id fleetd >/dev/null 2>&1; then
    done_step User "fleetd, already on this machine"
  else
    if command -v useradd >/dev/null 2>&1; then
      useradd -m -s "$shell" fleetd || die "could not make the user fleetd (useradd failed)"
    else
      adduser -D -s "$shell" fleetd || die "could not make the user fleetd (adduser failed)"
    fi
    done_step User "made fleetd, with its home in $(eval "printf '%s' ~fleetd")"
  fi
  if [ -n "$pkgs" ]; then
    # shellcheck disable=SC2086 # one package a word
    if spin Packages "adding $pkgs with apt" apt_add $pkgs; then
      done_step Packages "$pkgs"
    else
      warn "could not add $pkgs with apt (its log: $tmp/apt.log goes when this ends)
$(tail -n 3 "$tmp/apt.log" 2>/dev/null)
fleetd init says what each is for; as root, apt-get install them, gh from https://cli.github.com/packages"
    fi
  fi
  if [ -n "$libs" ]; then
    # shellcheck disable=SC2086 # one package a word
    if spin Browser "adding the libraries agents' browser needs with apt" apt_add $libs; then
      done_step Browser "added the libraries agents' browser needs"
    else
      warn "could not add the libraries agents' browser needs with apt
$(tail -n 3 "$tmp/apt.log" 2>/dev/null)
fleetd init gives the command to add them later"
    fi
  fi
  # Linger runs fleetd's services when nobody is logged in; the drop-in starts fleetd's service manager again when it
  # stops, as `fleetd init` asks an admin to (update/service.ts keepManagerScript).
  if [ -n "$linger" ]; then
    # The drop-in's first line says fleetd turned linger on, for `fleetd uninstall` to turn it off; one there already
    # stays as it is.
    dropin="/etc/systemd/system/user@$(id -u fleetd).service.d"
    mark=""
    [ -f /var/lib/systemd/linger/fleetd ] || mark='# fleetd turned linger on\n'
    # shellcheck disable=SC2059 # the mark is part of the format
    if loginctl enable-linger fleetd && mkdir -p "$dropin" &&
      { [ -f "$dropin/fleetd.conf" ] || printf "${mark}[Service]\nRestart=always\nRestartSec=5\n" >"$dropin/fleetd.conf"; } &&
      systemctl daemon-reload; then
      done_step Linger "fleetd's services run when nobody is logged in"
    else
      warn "could not turn linger on for fleetd: fleetd init says how"
    fi
  fi
  # The same installer, from its file when it was run from one, else from fleetd.sh, where fleetd can read it.
  if [ -f "$0" ] && grep -q '^# fleetd installer' "$0" 2>/dev/null; then
    cp "$0" "$tmp/install.sh"
  else
    get -o "$tmp/install.sh" https://fleetd.sh || die "could not download https://fleetd.sh to install as fleetd
Check this machine's connection, then run: ${su_line}"
  fi
  chmod 711 "$tmp"
  chmod 644 "$tmp/install.sh"
  envs=""
  for v in FLEETD_CHANNEL FLEETD_BASE_URL NO_COLOR; do
    eval "val=\${$v:-}"
    [ -z "$val" ] || envs="${envs}${v}=$(shq "$val") "
  done
  # A join's code in a file only fleetd reads, which its shell reads into the installer's environment: the command
  # names the file, not the code. It goes with $tmp when this exits.
  if [ -n "$code" ]; then
    (umask 077 && printf '%s' "$code" >"$tmp/join-code") && chown fleetd "$tmp/join-code" ||
      die "could not hand the join's code to the user fleetd
As root, run: ${su_line}"
    envs="${envs}FLEETD_JOIN_CODE=\"\$(cat $(shq "$tmp/join-code"))\" "
  fi
  say "installing as the user fleetd from here"
  footer "Continuing as fleetd"
  # su -c runs the command in a session of its own, with no terminal for fleetd init: --pty gives it one, and copies
  # su's stdin into it. That is the terminal: with curl | sh, this script's stdin is the download, which has ended,
  # so fleetd init would read the end of its input at its first question.
  pty=""
  ! su --help 2>&1 | grep -q -- --pty || pty="--pty"
  rc=0
  su ${pty} - fleetd -c "${envs}sh $(shq "$tmp/install.sh")${args}" </dev/tty || rc=$?
  # Back at root's prompt, where `fleetd` isn't a command: every fleetd command above runs as fleetd.
  if [ "$rc" = 0 ]; then
    footer "fleetd runs as the user fleetd: its commands work after $(paint 1 "su - fleetd")"
  else
    footer "To go on, as the user fleetd:" "su - fleetd, then $(paint 1 "fleetd init")${join:+ (or the join line again, as root)}"
  fi
  exit "$rc"
}

main() {
  args=""
  for a in "$@"; do args="${args} $(shq "$a")"; done
  ui_init
  want_app=auto
  do_uninstall=0
  run_init=1
  join=""
  code="${FLEETD_JOIN_CODE:-}"
  # Read: nothing else this runs gets it, but fleetd init --join (join_hub).
  unset FLEETD_JOIN_CODE
  machine_id=""
  git_identity=""
  rejoin=0
  mac=0
  hub_version=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --no-app) want_app=no ;;
      --app) want_app=yes ;;
      --uninstall) do_uninstall=1 ;;
      --no-init) run_init=0 ;;
      --rejoin) rejoin=1 ;;
      --mac) mac=1 ;;
      --join | --code | --machine-id | --git-identity | --version)
        [ "$#" -ge 2 ] || die "$1 needs a value"
        case "$1" in
          --join) join="$2" ;;
          --code) code="$2" ;;
          --machine-id) machine_id="$2" ;;
          --git-identity) git_identity="$2" ;;
          --version) hub_version="$2" ;;
        esac
        shift
        ;;
      -h | --help)
        usage
        return 0
        ;;
      *)
        usage >&2
        die "unknown option: $1"
        ;;
    esac
    shift
  done
  if [ -n "$join" ] || [ -n "$code" ]; then
    [ -n "$join" ] && [ -n "$code" ] ||
      die "--join and its code go together: both are in what fleetd pair --worker prints (the code in FLEETD_JOIN_CODE or --code)"
    [ "$run_init" = 1 ] || die "--no-init and --join contradict each other: --join runs fleetd init --join"
  elif [ -n "$machine_id$git_identity$hub_version" ] || [ "$rejoin" = 1 ] || [ "$mac" = 1 ]; then
    die "--machine-id, --git-identity, --rejoin, --mac and --version only go with --join and its code"
  fi
  [ "$mac" = 0 ] || agents_mac_user

  [ -n "${HOME:-}" ] || die "HOME is not set"
  bin_dir="$HOME/.fleetd/bin"
  data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
  app_dir_parent="$data_home/fleetd"
  app_dir="$app_dir_parent/app"
  apps_dir="$data_home/applications"

  if [ "$do_uninstall" = 1 ]; then
    header "fleetd uninstall"
    uninstall
    return 0
  fi

  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) die "unsupported OS: $(uname -s) (fleetd runs on macOS and Linux)" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) die "unsupported CPU: $(uname -m) (fleetd runs on x86_64 and arm64)" ;;
  esac
  # An Intel shell under Rosetta on Apple silicon still gets the native build.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi

  channel="${FLEETD_CHANNEL:-edge}"
  # The workspace's own channel, from its version.
  case "$hub_version" in
    "") ;;
    *-edge.* | *-nightly.* | *+*) channel=edge ;;
    *) channel=stable ;;
  esac
  case "$channel" in
    edge | nightly)
      channel=edge
      default_base="https://github.com/$REPO/releases/download/edge"
      ;;
    stable | latest)
      default_base="https://github.com/$REPO/releases/latest/download"
      [ -z "$hub_version" ] || default_base="https://github.com/$REPO/releases/download/v${hub_version#v}"
      ;;
    *) die "FLEETD_CHANNEL must be edge or stable, not $channel" ;;
  esac
  base="${FLEETD_BASE_URL:-$default_base}"
  if [ -d "$base" ]; then
    base="$(cd "$base" && pwd)"
    base="file://$(printf '%s' "$base" | sed 's/%/%25/g; s/ /%20/g; s/#/%23/g; s/?/%3F/g')"
  fi
  header "fleetd install"

  if [ "$os" = darwin ]; then
    macos="$(sw_vers -productVersion 2>/dev/null || true)"
    case "${macos%%.*}" in
      "" | *[!0-9]*) ;;
      *) [ "${macos%%.*}" -ge 13 ] || die "fleetd's CLI and workspace need macOS 13 or newer, and this Mac runs ${macos}; nothing was changed." ;;
    esac
  fi
  platform="$os $arch"
  [ "$os" != darwin ] || platform="macOS $(sw_vers -productVersion 2>/dev/null || true) $arch"
  done_step Platform "$platform"
  command -v curl >/dev/null 2>&1 || die "need curl to download fleetd
Install it with this machine's package manager (sudo apt install curl, say), then run the installer again."
  tmp="$(mktemp -d 2>/dev/null || mktemp -d -t fleetd)"
  # A download still running in the background goes with the script, and so does the hidden cursor, and what it left
  # half written (a dropped network, Ctrl-C): a finished step has renamed its .new into place already.
  trap '[ -z "$job" ] || kill "$job" 2>/dev/null; kill_pids "$dc_pids $app_bg_pid"; rm -rf "$tmp" "${bin_dir}/.fleetd.new" "${apps:-${HOME}/Applications}/.fleetd.app.new" "${app_dir}.new"; unlive; [ "$rich" = 0 ] || printf "\033[?25h"' EXIT
  trap 'exit 1' INT TERM
  as_root
  # The release's own list first (lists): it names the channel's build and pins its assets (fetch).
  found=0
  spin Release "looking for the $channel release" lists || found=$?
  # No answer at all: the network, which no other release or file gets past.
  ! offline "${found}" || fetch_failed "${found}" "$base/release.signed" "$tmp/release.signed"
  if [ "${found}" != 0 ]; then
    # A build going up replaces edge's release.signed, which isn't there for that moment: the second look is 10 s on.
    if [ "$base" = "https://github.com/$REPO/releases/download/edge" ]; then
      sleep 10
    fi
    # A workspace built from source runs a version no release was made for: the newest stable build joins it.
    if [ "$base" = "https://github.com/$REPO/releases/download/v${hub_version#v}" ]; then
      warn "there is no release of fleetd $hub_version, the workspace's version, so this machine gets the newest stable one"
      base="https://github.com/$REPO/releases/latest/download"
    fi
    if ! spin Release "looking for the $channel release" lists; then
      # Every build of fleetd is published on edge (D701), and none on stable yet: GitHub has no latest release.
      if [ "$channel" = stable ] && [ -z "$hub_version" ] && [ -z "${FLEETD_BASE_URL:-}" ]; then
        die "fleetd has no stable release yet
Every build goes out on the edge release, with a staged rollout: run the installer without FLEETD_CHANNEL."
      fi
      die "could not download $base/release.signed${FLEETD_BASE_URL:+, release.json or SHA256SUMS}
Check this machine's connection, and that the $channel channel has a release, then run the installer again."
    fi
  fi
  if [ -f "$tmp/release.signed" ]; then
    signed release "$tmp/release.signed" "$tmp/release.json" || die "$why; nothing was changed
Run the installer again; if it keeps failing, report it at https://github.com/$REPO/issues."
    build="$(tr -d '\n' < "$tmp/release.json" | sed -n 's/.*"build"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
    at_least "$build" || too_old "${build:-a build with no number}"
  fi
  version=""
  [ ! -f "$tmp/release.json" ] ||
    version="$(tr -d '\n' < "$tmp/release.json" | sed -n 's/.*"cliVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  cli_base=""
  cli_sha=""
  # Stable has no stages: its release is its build.
  if [ "$channel" = edge ]; then pick_build; fi
  done_step Release "$channel${version:+ · $version}"

  # The edge release offers the workspace's build while its rollout lists it: after that this machine gets another one,
  # and says so.
  if [ "$channel" = edge ] && [ -n "$hub_version" ] && [ -n "$version" ] && [ "$version" != "$hub_version" ]; then
    say "the edge release doesn't offer your workspace's build ($hub_version), so this machine gets $version. To bring the workspace level, press Update in the app on your main machine (or run fleetd update on the workspace's machine)."
  fi

  # The install_* functions set installed=1. They are never called as an `if` condition, where `set -e` is off.
  if [ "$want_app" = auto ]; then
    if [ "$os" = darwin ] || [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then want_app=yes; else want_app=no; fi
  fi
  if [ "$want_app" = yes ]; then
    if [ "$os" = darwin ]; then
      apps="$(mac_apps)"
      if ! { [ -d "${apps}/fleetd.app" ] && [ ! -w "${apps}" ]; }; then
        start_prefetch_app fleetd-desktop-macos-universal.zip "$tmp/app.zip"
      fi
    elif [ "$os" = linux ] && [ "$arch" = x64 ]; then
      start_prefetch_app fleetd-desktop-linux-x86_64.AppImage "$tmp/fleetd-desktop.AppImage"
    fi
  fi
  installed=0
  app_in=0
  install_cli
  if [ "$want_app" = yes ]; then
    if [ "$os" = linux ] && [ "$arch" != x64 ]; then
      warn "no desktop app for linux-$arch yet; skipping it"
    elif [ "$os" = darwin ]; then
      install_app_macos
    else
      install_app_linux
    fi
  fi
  [ "$installed" = 1 ] || die "nothing to install from $base
There is no fleetd build for $os-$arch on the $channel channel yet."

  if [ ! -x "$bin_dir/fleetd" ]; then
    [ -z "$join" ] || die "no fleetd CLI here to join $join with"
    footer "Installed the fleetd app."
    return 0
  fi
  summary="Installed fleetd${version:+ $version}"
  if [ -n "$join" ]; then
    footer "$summary. Joining the workspace at $join"
    status=0
    join_hub || status=$?
    # Its fix lines start with fleetd, which this shell doesn't find until ~/.local/bin is on its PATH.
    if [ "$status" != 0 ] && ! command -v fleetd >/dev/null 2>&1; then
      # shellcheck disable=SC2088 # the tilde is printed for the user to type
      warn "fleetd isn't on this shell's PATH yet: type ~/.local/bin/fleetd where a line above says fleetd, or open a new shell first"
    fi
    return "$status"
  fi
  # `curl | sh` has the script on stdin, so the wizard reads the terminal itself. Without one (CI, a pipe), or with
  # --no-init, only the next command is printed. The binary is in place either way; Ctrl-C in the wizard leaves it.
  if [ "$run_init" = 1 ] && [ -t 2 ] && (: </dev/tty) 2>/dev/null; then
    footer "$summary. Setting it up with fleetd init"
    status=0
    "$bin_dir/fleetd" init </dev/tty || status=$?
    return "$status"
  fi
  # --no-init with the app is a computer that uses a workspace elsewhere (docs: quick start), or sets one up from the
  # app: fleetd init here would make a second workspace.
  if [ "$run_init" = 0 ] && [ "$app_in" = 1 ]; then
    footer "$summary and the app" "Next, open fleetd and choose Use your own workspace"
    return 0
  fi
  # shellcheck disable=SC2088 # the tilde is printed for the user to type
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) next="fleetd init" ;;
    *) next="~/.local/bin/fleetd init" ;;
  esac
  if [ "$rich" = 1 ]; then
    footer "$summary" "Next, run $(paint 1 "$next")"
  else
    footer "$summary in $(tilde "$bin_dir/fleetd")" "
Next, run:
  $next"
  fi
}

main "$@"
