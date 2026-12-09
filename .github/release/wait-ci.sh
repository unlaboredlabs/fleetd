#!/usr/bin/env bash
# Waits for CI's run on a push of RELEASE_SHA to finish and passes only if it passed (build-release.yml's ci job). Edge
# builds a commit from its push on, beside CI, and publishes nothing until CI passed on it: what goes out is still only
# ever a green main commit, but the build no longer waits for CI to start.
#
# A run re-run after a failure counts as it stands now: its newest attempt. A failure ends the wait at once; edge.yml
# builds the commit again if CI is re-run and passes then.
#
# Env: RELEASE_SHA, GH_TOKEN (actions: read), GITHUB_REPOSITORY. WAIT_CI_POLL (seconds between looks, 10) and
# WAIT_CI_START (seconds to wait for CI's run to show up, 300).
set -euo pipefail
: "${RELEASE_SHA:?}" "${GITHUB_REPOSITORY:?}"
poll="${WAIT_CI_POLL:-10}"
start="${WAIT_CI_START:-300}"
waited=0
seen=false
while :; do
  # The newest run of CI for this commit's push; none yet right after the push. A failed look (GitHub's API down for a
  # moment) is one more look later, as is a run not there yet.
  run="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$RELEASE_SHA&event=push&per_page=1" \
    -q '.workflow_runs[0] // empty | "\(.status) \(.conclusion // "") \(.html_url)"' 2>/dev/null || true)"
  read -r status conclusion url <<< "${run:-none}"
  case "$status" in
    completed)
      if [ "$conclusion" = success ]; then
        echo "CI passed on $RELEASE_SHA: $url"
        exit 0
      fi
      echo "::error::CI ended $conclusion on $RELEASE_SHA ($url): this build publishes nothing"
      exit 1
      ;;
    queued | in_progress | waiting | requested | pending) seen=true ;;
    none)
      if [ "$seen" = false ] && [ "$waited" -ge "$start" ]; then
        echo "::error::no CI run for the push of $RELEASE_SHA after ${start}s: this build publishes nothing"
        exit 1
      fi
      ;;
  esac
  sleep "$poll"
  waited=$((waited + poll))
done
