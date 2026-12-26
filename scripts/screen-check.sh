#!/bin/bash
# The app a screen check tries a PR's user steps on (.fleetd/screen-check.json, fleetd/src/hub/reviews/screens.ts):
# this checkout's own desktop app, on a throwaway hub with sample data, on the Linux desktop of the agent that checks it.
#
#   scripts/screen-check.sh start   on the desktop that runs it (`desktop launch`): a window that says how the start goes,
#                                   while it builds this checkout's app and fleetd, starts a throwaway hub with sample
#                                   data (tests/lab/phoneLab.ts: sample chats, an open question, an order waiting on an approval,
#                                   agents that wait) and opens the app signed in to it; it stays until the desktop
#                                   session ends
#   scripts/screen-check.sh build   only the build (a few seconds with warm caches): the check's setup runs it before
#                                   its agent starts, with this machine's caches, so `start` finds it built
#
# Everything goes under $HOME/screen-check: a desktop session's HOME is its own, deleted when the session ends. The
# hub and its node run in a process group of their own (the session kills its apps' groups outright, which would leave
# their agents' processes behind), stopped by a watchdog of their own that sends them SIGTERM once this script is gone.
# It stops only the PIDs it started, as the devbox is shared. With libfaketime installed, the app and the hub run at a
# frozen clock, so its times read the same in every run.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
DIR=$HOME/screen-check
LOG=$DIR/start.log
# A fixed moment for libfaketime: the same day and time in every clip.
FROZEN="@2026-06-02 09:40:00"

# Says this checkout's commit is built, once the build is done.
STAMP=$REPO/app/desktop/out/.screen-check
head_sha() { git -C "$REPO" rev-parse HEAD; }

build() {
  (cd "$REPO/app/desktop" && pnpm install --frozen-lockfile --prefer-offline && pnpm build)
  (cd "$REPO/fleetd" && bun install --frozen-lockfile && bun run compile)
  npm ci --prefix "$REPO/tests/lab" --no-audit --no-fund
  head_sha >"$STAMP"
}

built() { [[ -f $STAMP && $(cat "$STAMP") == "$(head_sha)" ]]; }

# libfaketime's LD_PRELOAD, where it is installed, as `env` arguments in the array FAKETIME_ENV (empty where it isn't):
# the lab's processes pass it on (tests/lab/factory/kit.ts). An array, as FROZEN holds a space.
FAKETIME_ENV=()
faketime_env() {
  local lib
  for lib in /usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1 /usr/lib/aarch64-linux-gnu/faketime/libfaketime.so.1 /usr/lib/faketime/libfaketime.so.1; do
    if [[ -f $lib ]]; then
      FAKETIME_ENV=("LD_PRELOAD=$lib" "FAKETIME=$FROZEN" "FAKETIME_DONT_RESET=1")
      return
    fi
  done
}

say() { echo "$*"; }

fail() {
  echo
  echo "Couldn't start the app: $*"
  # The window stays, so the agent reads why; the session's end closes it.
  sleep infinity
}

# Why what wrote the log `$1` stopped, for the window: a crash's own message (the last one, with its lines up to the
# trace), as a trace ends in Node's version; else the log's last line.
why() {
  awk '
    /^([A-Za-z]*(Error|Exception)|error)( \[[A-Z0-9_]+\])?: / { why = $0; more = 1; next }
    /^    at |^$|^Node\.js v/ { more = 0 }
    more { why = why "\n" $0 }
    NF { last = $0 }
    END { print substr(why == "" ? last : why, 1, 600) }
  ' "$1"
}

field() { node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]] ?? ""))' "$DIR/lab/lab.json" "$1"; }

# Runs in the window `start` opens.
run() {
  mkdir -p "$DIR"
  : >"$LOG"
  faketime_env
  if built; then
    say "The app is built (1 of 3)."
  else
    say "Building the app (1 of 3)..."
    build >>"$LOG" 2>&1 || fail "the build failed: $(why "$LOG")"
  fi

  say "Starting a throwaway hub (2 of 3)..."
  # Its own process group, so the session's end can't kill it outright: the watchdog below stops it by SIGTERM.
  env ${FAKETIME_ENV[@]+"${FAKETIME_ENV[@]}"} FLEETD_BIN="$REPO/fleetd/dist/fleetd" FLEETD_LAB="$DIR/lab-root" \
    setsid node "$REPO/tests/lab/phoneLab.ts" "$DIR/lab" 127.0.0.1 --screen-check "$@" >>"$LOG" 2>&1 </dev/null &
  local lab=$!
  echo "$lab" >"$DIR/lab.pid"
  watchdog "$lab" "$$"
  for _ in $(seq 240); do
    [[ -f $DIR/lab/lab.json ]] && break
    kill -0 "$lab" 2>/dev/null || fail "the hub stopped: $(why "$LOG")"
    sleep 1
  done
  [[ -f $DIR/lab/lab.json ]] || fail "the hub wasn't ready after 4 minutes: $(tail -n 1 "$LOG")"

  say "Opening the app (3 of 3)..."
  local key
  key=$(cat "$(field fleetdHome)/person.key")
  env ${FAKETIME_ENV[@]+"${FAKETIME_ENV[@]}"} FLEETD_HOME="$DIR/app-home" FLEETD_HUB_URL="$(field hubUrl)" FLEETD_AGENT_KEY="$key" TZ=UTC \
    "$REPO/app/desktop/node_modules/.bin/electron" --no-sandbox "$REPO/app/desktop" >>"$DIR/app.log" 2>&1 </dev/null &
  local app=$!
  sleep 5
  kill -0 "$app" 2>/dev/null || fail "the app closed at once: $(why "$DIR/app.log")"
  say "The app is open."
  wait "$app" || true
}

# Once `owner` is gone (the session ended and killed this script's group), stops the lab `lab` by SIGTERM: it stops
# its hub, node and their sessions by PID (phoneLab.ts). What is left of its own group after 30 s is killed.
watchdog() {
  local lab=$1 owner=$2
  # shellcheck disable=SC2016 # its own script: $1, $2 and $3 are its arguments
  setsid bash -c '
    while kill -0 "$2" 2>/dev/null; do sleep 2; done
    kill -TERM "$1" 2>/dev/null
    for _ in $(seq 30); do kill -0 "$1" 2>/dev/null || break; sleep 1; done
    kill -KILL -- "-$1" 2>/dev/null
    rm -rf "$3"
  ' watchdog "$lab" "$owner" "$DIR" </dev/null >/dev/null 2>&1 &
}

start() {
  # The window that says how it goes; `run` keeps it open as long as the app runs.
  exec xterm -geometry 100x12+0+0 -title "Starting the app" -e "$0" run "$@"
}

case ${1:-} in
  build) build ;;
  start) start "${@:2}" ;;
  run) run "${@:2}" ;;
  *) echo "usage: scripts/screen-check.sh build|start [--fresh]" >&2; exit 2 ;;
esac
