#!/usr/bin/env bash
# The repo has a handful of Mac runners, and fleetd's own builds go first. Fails, naming the job, when one on main
# (edge, nightly, a release) has waited over a minute for a Mac runner. With `watch` it looks every two minutes, in the
# background of the job that calls it, and cancels the run once one does.
#
# Needs GH_TOKEN with `actions: read`, and `write` for watch.
set -euo pipefail

if [ "${1:-}" = watch ]; then
  # A look that fails says nothing about who waits, so only a named job counts.
  # shellcheck disable=SC2016 # They expand in the shell it starts.
  nohup bash -c 'while :; do
    who=$("$0" 2>/dev/null) || [ -z "$who" ] || gh run cancel "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY"
    sleep 120
  done' "$0" >/dev/null 2>&1 &
  exit
fi

api=repos/${GITHUB_REPOSITORY:-unlaboredlabs/fleetd}/actions
# Runs older than a day are left out: GitHub has some that stay queued for good.
since=$(jq -rn 'now - 86400 | todate')
who=
for status in queued in_progress; do
  runs=$(gh api "$api/runs?status=$status&branch=main&created=>$since&per_page=100" \
    --jq '.workflow_runs[] | select(.path | contains("/native") | not) | .id')
  for run in $runs; do
    found=$(gh api "$api/runs/$run/jobs?per_page=100" --jq '.jobs[]
      | select(.status == "queued" and any(.labels[]; startswith("macos") or startswith("xcode-")) and now - (.created_at | fromdate) > 60)
      | "\(.workflow_name): \(.name) has waited for a Mac runner since \(.created_at)"')
    who+=${found:+$found$'\n'}
  done
done
[ -z "$who" ] || { printf %s "$who"; exit 1; }
