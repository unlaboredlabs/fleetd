#!/usr/bin/env bash
# Writes changes.json, the "what's new" the app's update notice shows: newest first, the first-parent commits of the
# channel, each with its subject (a merged PR's title and number, or a `batch: a (#1); b (#2)` of several) and the
# areas it touched (app/ → app, fleetd/ → hub, anything else → other). Capped at 300.
#
#   {"changes": [{"commit", "date", "subject", "areas": ["app" | "hub" | "other"]}]}
#
# The new entries run from the previous release's commit (its release.json) to <head>, in front of its changes.json,
# de-duplicated. Without a previous commit, or one <head> doesn't descend from, it takes the last 50. Starting at the
# last published commit means a cancelled edge build loses nothing. Needs the full history (fetch-depth: 0).
#
#   changes.sh <dir with the previous release.json and changes.json, either may be missing> <head> > changes.json
set -euo pipefail
prev_dir="$1"
head="$2"
since="$(jq -r '.commit // empty' "$prev_dir/release.json" 2>/dev/null || true)"
range=("$head" -n 50)
if [ -n "$since" ]; then
  if ! git merge-base --is-ancestor "$since" "$head" 2>/dev/null && [ "$(git rev-parse --is-shallow-repository 2>/dev/null || echo false)" = true ]; then
    # Shallow checkouts (e.g. fetch-depth: 60) deepen on demand only when more than 60 commits merged since the last build.
    git fetch -q --no-tags --deepen=250 origin "$head" 2>/dev/null || true
    if ! git merge-base --is-ancestor "$since" "$head" 2>/dev/null; then
      git fetch -q --no-tags --unshallow origin 2>/dev/null || true
    fi
  fi
fi
if [ -n "$since" ] && git merge-base --is-ancestor "$since" "$head" 2>/dev/null; then
  range=("$since..$head")
else
  echo "no previous release commit in the history of $head; taking the last 50 commits" >&2
fi
older='[]'
if [ -s "$prev_dir/changes.json" ]; then older="$(jq -c '.changes // []' "$prev_dir/changes.json")"; fi

# Single git log pass instead of spawning git diff-tree + jq per commit.
TZ=UTC git log --first-parent -m --name-only --date=format-local:%Y-%m-%dT%H:%M:%SZ --format=$'__COMMIT__\x1f%H\x1f%cd\x1f%s' "${range[@]}" |
  awk -F $'\x1f' '
    function flush(   out) {
      if (!have) return
      out = ""
      if (app) out = (out ? out "," : "") "app"
      if (hub) out = (out ? out "," : "") "hub"
      if (other) out = (out ? out "," : "") "other"
      if (out == "") out = "other"
      printf "%s\x1f%s\x1f%s\x1f%s\n", commit, date, subject, out
    }
    $1 == "__COMMIT__" {
      flush()
      have = 1; commit = $2; date = $3; subject = $4
      app = 0; hub = 0; other = 0
      next
    }
    $0 == "" { next }
    {
      if ($0 ~ /^app\//) app = 1
      else if ($0 ~ /^(crates|fleetd|experimental\/bun)\//) hub = 1
      else other = 1
    }
    END { flush() }
  ' |
  jq -R -s --argjson older "$older" '
    (split("\n") | map(select(. != "") | split("\u001f") | {commit: .[0], date: .[1], subject: .[2], areas: (.[3] | split(","))})) as $fresh
    | {changes: (($fresh + $older) | reduce .[] as $c ([]; if any(.[]; .commit == $c.commit) then . else . + [$c] end) | .[:300])}'
