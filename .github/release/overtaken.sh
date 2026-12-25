#!/usr/bin/env bash
# Whether GitHub's refusal to make a tag or release at <commit> comes from main having moved on, not from this run.
#
#   overtaken.sh <commit> <what GitHub answered>
#       exits 0 when the answer is a refusal of the token, main's newest commit is a later one holding <commit>, and its
#       .github/workflows isn't <commit>'s; exits 1 for anything else, a check that can't be read included.
#
# GitHub takes a new tag or release at a commit whose workflow files differ from the default branch's as a change of
# workflows, which GITHUB_TOKEN can never be allowed (docs.github.com/rest/releases/releases, "Create a release"). It
# doesn't refuse every such commit: 12 of our builds in December went out while the files differed, and on Dec 24 a
# page's tag was refused, and again on the re-run. So a caller tries first and asks here only about a refusal. The same
# refusal at main's newest commit is a missing permission, and stays an error.
#
# Env: GH_TOKEN (contents: read), GITHUB_REPOSITORY.
set -euo pipefail
commit="${1:?usage: overtaken.sh <commit> <answer>}"
answer="${2-}"
repo="${GITHUB_REPOSITORY:-unlaboredlabs/fleetd}"
# The API's 403, git push's words, and the 404 a release's create can answer instead.
grep -qE 'Resource not accessible by integration|without .workflows. permission|HTTP 404' <<< "$answer" || exit 1

workflows() { gh api "repos/$repo/contents/.github?ref=$1" --jq '.[] | select(.name == "workflows") | .sha'; }
main="$(gh api "repos/$repo/commits/main" --jq .sha)" || exit 1
[ "$(gh api "repos/$repo/compare/$commit...$main" --jq .status)" = ahead ] || exit 1
ours="$(workflows "$commit")" || exit 1
theirs="$(workflows "$main")" || exit 1
[ -n "$ours" ] && [ -n "$theirs" ] && [ "$ours" != "$theirs" ] || exit 1
echo "main has moved on from $commit to $main, which changed .github/workflows" >&2
