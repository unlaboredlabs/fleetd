#!/usr/bin/env bash
# The first ring's throwaway workspace (first-ring.yml, first-ring.ts): on a fresh Linux runner, the build everyone may
# run installed as site/install.sh installs it, its workspace set up by `fleetd init` and this machine joined to it as a
# worker by the line `fleetd pair --worker` prints, each run by the systemd user service `fleetd init` writes, as on
# any machine. The workspace takes the build under check before anyone (update settings' ring "first"); an Admin key lets first-ring.ts
# start its update. A stand-in `claude` answers the join's probe: no lead runs here, so the self-check's lead half
# has nothing to judge. Nothing it sets up outlives the runner.
#
# Env: BUILD (the build under check), FROM_BUILD, FROM_ASSET, FROM_SHA256 (first-ring.ts plan's from, from_asset, from_sha256), PORT, KEY_OUT (where
# the Admin key goes), GITHUB_REPOSITORY.
set -euo pipefail
: "${BUILD:?}" "${FROM_BUILD:?}" "${FROM_ASSET:?}" "${FROM_SHA256:?}" "${PORT:?}" "${KEY_OUT:?}"
repo="${GITHUB_REPOSITORY:-unlaboredlabs/fleetd}"
url="http://127.0.0.1:$PORT"

# Start downloading the CLI in parallel with enabling systemd linger and waiting for the user bus.
mkdir -p "$HOME/.fleetd/bin" "$HOME/.local/bin"
(
  curl -fsSL --retry 5 -o "$HOME/.fleetd/bin/fleetd" "https://github.com/$repo/releases/download/build-$FROM_BUILD/$FROM_ASSET"
  echo "$FROM_SHA256  $HOME/.fleetd/bin/fleetd" | sha256sum -c -
  chmod 755 "$HOME/.fleetd/bin/fleetd"
  ln -sfn "$HOME/.fleetd/bin/fleetd" "$HOME/.local/bin/fleetd"
) &
p_cli=$!

# The user's own systemd manager, kept running without a login (linger), as `fleetd init` asks of a worker.
sudo loginctl enable-linger "$USER"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
for _ in $(seq 1 300); do
  [ -S "$XDG_RUNTIME_DIR/bus" ] && systemctl --user show-environment >/dev/null 2>&1 && break
  sleep 0.2
done
systemctl --user show-environment >/dev/null
wait "$p_cli"
export PATH="$HOME/.local/bin:$PATH"

# Claude Code's stand-in: a version in fleetd's range, and an install that only notes the version it was asked for.
cat >"$HOME/.local/bin/claude" <<'EOF'
#!/bin/sh
state="$HOME/.first-ring-claude"
case "$1" in
  --version) echo "$(cat "$state" 2>/dev/null || echo 2.1.302) (Claude Code)" ;;
  install) echo "$2" >"$state" ;;
  *) echo "the first ring's stand-in claude runs no sessions" >&2; exit 1 ;;
esac
EOF
chmod 755 "$HOME/.local/bin/claude"

fleetd --version
identity="fleetd first ring <first-ring@users.noreply.github.com>"
fleetd init --listen "127.0.0.1:$PORT" --git-identity "$identity" </dev/null
for _ in $(seq 1 300); do curl -fsS "$url/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
curl -fsS "$url/healthz" >/dev/null

# This machine as the workspace's worker, by the line Add machine shows.
line="$(fleetd pair --worker first-ring </dev/null)"
code="$(printf '%s\n' "$line" | sed -n "s/.*FLEETD_JOIN_CODE='\{0,1\}\([^' ]*\)'\{0,1\} .*/\1/p" | head -n 1)"
[ -n "$code" ] || { echo "::error::no join code in: $line"; exit 1; }
FLEETD_JOIN_CODE="$code" fleetd init --join "$url" --machine-id first-ring --git-identity "$identity" </dev/null

# The workspace takes the build under check before anyone, and no newer one that is out by now; it reports to nobody:
# first-ring.yml does.
mkdir -p "$HOME/.fleetd/hub/update"
printf '{"ring":"first","build":"%s"}\n' "$BUILD" >"$HOME/.fleetd/hub/update/settings.json"
fleetd hub key create --human --name first-ring --role admin --machines '*' --out "$KEY_OUT" </dev/null >/dev/null

systemctl --user list-units 'fleetd-*' --no-pager || true
