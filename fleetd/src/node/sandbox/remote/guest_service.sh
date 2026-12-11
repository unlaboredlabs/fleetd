#!/bin/sh
# fleetd's guest, started by a hosted box's image at each boot (./bootstrap.ts `guestService`), as the box's user, as a
# start command runs: the box's own fleetd, with nothing fetched and nothing hashed (its image's build checked it).
# The box's secret is the file a create wrote ({{DIR}}/secret), moved to the image's own directory for it ({{STATE}},
# on the disk a stop keeps, outside the agent's home), so a box woken from its disk on a new machine starts its guest
# again by itself. With no secret, or no fleetd at all (an image without one), nothing starts: the node starts the
# guest itself, as before images had this.
dir={{DIR}}
keep={{KEEP}}
state={{STATE}}
exec </dev/null >>{{LOG}} 2>&1
say() { echo "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ) fleetd-guest: $*"; }
say "the image starts the guest"
# A build a node staged for the next start (./bootstrap.ts `stageArgv`), taken before anything runs it.
if [ -x "$keep/fleetd.next" ]; then rm -f "$keep/fleetd.next.sha256"; mv -f "$keep/fleetd.next" "$keep/fleetd" && say "took the staged fleetd"; fi
bin={{FLEETD}}
[ -x "$keep/fleetd" ] && bin="$keep/fleetd"
# Read whole, in order, while the steps below run: a box's disk comes from its image as it is read, and fleetd run
# from it cold, page by page, answered 2 s later than one read through first.
cat "$bin" >/dev/null 2>&1 &
read=$!
{ {{FIRST}}; }
{{DIRS}}
mkdir -p "$dir" "$keep" && chmod 700 "$dir" "$keep" || { say "can't make $dir or $keep"; exit 1; }
# A create's file comes with the box, before its services start; a moment's wait for one all the same.
i=0
while [ ! -s "$dir/secret" ] && [ ! -s "$state/secret" ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i + 1)); done
if [ -s "$dir/secret" ]; then
  mv -f "$dir/secret" "$state/secret.part" && chmod 600 "$state/secret.part" && mv -f "$state/secret.part" "$state/secret" || { say "the secret wasn't kept"; exit 1; }
fi
if [ ! -s "$state/secret" ]; then
  say "no secret: the node starts the guest itself"
  exit 0
fi
if [ ! -x "$bin" ]; then
  say "no fleetd here yet: the node starts the guest itself"
  exit 0
fi
ln -sfn "$bin" "$dir/fleetd" || { say "can't link $dir/fleetd"; exit 1; }
wait "$read"
say "starting $bin"
FLEETD_BOX_SECRET=$(cat "$state/secret") exec "$dir/fleetd" sandbox-guest --port {{PORT}} --dir "$dir/guest"
