# shellcheck shell=bash
# Sourced by the release scripts. pinned <asset> <sha256>: the name a release keeps <asset>'s build under for good, so a
# reader of one build's checksums never gets another build's bytes: the first 16 hex digits of its SHA-256 before its
# extension (.zip, .AppImage, which electron-updater picks its download by), else at its end. site/install.sh's pinned
# names them the same way; the CLI's readers (fleetd/src/update's pinnedName, the app's joinHere) take only CLI builds,
# which have no extension, so theirs only put the digits at the end.
pinned() {
  case "$1" in
  *.zip | *.AppImage) echo "${1%.*}-${2:0:16}.${1##*.}" ;;
  *) echo "$1-${2:0:16}" ;;
  esac
}

# unpinned <feed>: the update feed naming its plain packages instead of their pins, for the nightly copy, which holds
# no pins.
unpinned() {
  sed -E 's/^(  - url: |path: )(.+)-[0-9a-f]{16}(\.zip|\.AppImage)$/\1\2\3/' "$1"
}

# superseded <names, a regular expression> [hours, 2]: of a release's files (`gh release view --json assets`, on stdin)
# with such a name, those another of the same kind took the place of that long ago or longer. Its own age says nothing: one that was
# current for a day has readers until the moment the next one is out, and downloads under way after it.
superseded() {
  jq -r --arg like "$1" --argjson hours "${2:-2}" '(now - $hours * 3600 | strftime("%Y-%m-%dT%H:%M:%SZ")) as $before
    | [.assets[]? | select(.name | test($like)) | {name, at: .createdAt, kind: (.name | sub("(-([0-9]+\\.[0-9]+\\.[0-9]+|[0-9a-f]{7}))?-[0-9a-f]{16}(?<ext>\\..+)?$"; .ext // ""))}]
    | group_by(.kind)[] | (map(.at | select(. < $before)) | max // "") as $next | .[] | select(.at < $next) | .name'
}
