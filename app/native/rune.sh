#!/usr/bin/env bash
# Rune at the one commit this app is built with, with our changes on it, in .rune: rune.sh
#
# Run it before the first cargo command, and again after merging a change of the pin or of a patch. Cargo.toml reads Rune
# from .rune, so without it nothing builds. When .rune already is what this file asks for it changes nothing.
#
# patches/*.patch are our changes, applied in the order of their names. One that doesn't apply stops the build: write it
# again for the new commit, or delete it when Rune has the change itself. To write one: change .rune, then
# `git -C .rune diff > patches/<name>.patch`. Rune's own licence stays in .rune/LICENSE and goes into the packages.
set -euo pipefail
cd "$(dirname "$0")"
rune=https://github.com/anomalyco/rune
pin=fe9b5cfd5409a32d66958d3ecad4645197ae2c75

want="$pin $(cat patches/*.patch | git hash-object --stdin)"
[ "$(cat .rune/.git/fleetd 2>/dev/null)" = "$want" ] && exit 0

if [ -f .rune/.git/fleetd-tree ] && ! git -C .rune diff --quiet "$(cat .rune/.git/fleetd-tree)"; then
  echo "rune.sh: .rune holds changes that are in no patch: keep them (git -C .rune diff), then delete .rune" >&2
  exit 1
fi
rm -f .rune/.git/fleetd
git init -q .rune
git -C .rune config remote.origin.url "$rune"
# This commit alone, and of it only what cargo reads. No instructions to agents: what stands there is Rune's, not ours.
git -C .rune sparse-checkout set --no-cone /Cargo.toml /LICENSE /THIRD_PARTY_NOTICES.md /crates/ '!AGENTS.md' '!CLAUDE.md'
if ! git -C .rune cat-file -e "$pin^{commit}" 2>/dev/null; then
  git -C .rune fetch -q --depth 1 --filter=blob:none origin "$pin"
fi
git -C .rune -c advice.detachedHead=false checkout -q --force "$pin"
git -C .rune write-tree > .rune/.git/fleetd-tree
for patch in patches/*.patch; do
  if ! git -C .rune apply --index "../$patch"; then
    git -C .rune reset -q --hard
    echo "rune.sh: $patch does not apply to Rune at $pin" >&2
    exit 1
  fi
done
git -C .rune write-tree > .rune/.git/fleetd-tree
echo "$want" > .rune/.git/fleetd
