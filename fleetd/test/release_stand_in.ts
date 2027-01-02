// A GitHub release as a directory of files, for the tests' stand-in `gh`s: the calls .github/release/replace.sh makes
// beside `gh release upload`. A file keeps its address (`<dir>/#<inode>`) under whatever name it has, as GitHub's do.
// One call at a time has the release, so of two that ask for a name together the second is refused it. The lock is a
// file the shell itself makes: uutils' `mkdir` can call a directory its own that another made just before.

/** Shell functions for a stand-in `gh` (sh or bash; needs jq). `release_assets <dir>` answers `release view --json
 * assets`; `release_asset_api -X PATCH <address> -f name=<name>` and `… -X DELETE <address>` answer `gh api`.
 * With `GONE`, a directory, deleted files go there: their addresses are never another file's. */
export const RELEASE_ASSETS = `
alone() { until (set -C; : > "$1.lock") 2>/dev/null; do sleep 0.01; done; }
release_assets() (
  cd "$1" || exit 1
  alone "$1"; trap 'rm "$1.lock"' EXIT
  { stat -c '%i %s %Y %n' -- * 2>/dev/null || stat -f '%i %z %m %N' -- * 2>/dev/null; echo
    sha256sum -- * 2>/dev/null || shasum -a 256 -- * 2>/dev/null; } | jq -Rn --arg dir "$1" '
    [inputs] | index("") as $at | (.[$at + 1:] | map({key: .[66:], value: "sha256:\\(.[:64])"}) | from_entries) as $sums
    | {assets: [.[:$at][] / " " | {name: .[3], state: "uploaded", size: (.[1] | tonumber), digest: $sums[.[3]],
      createdAt: (.[2] | tonumber | todate), apiUrl: "\\($dir)/#\\(.[0])"}]}'
)
release_asset_api() (
  dir="\${3%/#*}"
  alone "$dir"; trap 'rm "$dir.lock"' EXIT
  found="$(find "$dir" -type f -inum "\${3##*#}")"
  [ -n "$found" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }
  if [ "$2" = DELETE ]; then if [ -n "\${GONE:-}" ]; then mv "$found" "$GONE/"; else rm "$found"; fi; exit; fi
  [ ! -e "$dir/\${5#name=}" ] || { echo "HTTP 422: Validation Failed, already_exists" >&2; exit 1; }
  mv "$found" "$dir/\${5#name=}"
)
`;
