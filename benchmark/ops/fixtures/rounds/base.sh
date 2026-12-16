#!/bin/sh
set -eu
mkdir "$1"
cd "$1"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q --bare --template= --object-format=sha1 -b main .
tree=$(git mktree </dev/null)
base=$(git hash-object -t commit -w --stdin <<EOF
tree $tree
author Fixture <qa@example.invalid> 946684800 +0000
committer Fixture <qa@example.invalid> 946684800 +0000

base
EOF
)
test "$base" = d791303eba56bab3724fdc64227be9c7a3e26e72
git update-ref refs/heads/main "$base"
