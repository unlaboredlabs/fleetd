#!/usr/bin/env bash
# Signs a release's JSON into the one file its readers check (fleetd/src/update/signed.ts says how it reads):
#
#   sign.sh release <release.json> <release.signed>   publish.sh and macos-staple.sh, for each release.json they write
#   sign.sh rollout <rollout.json> <rollout.signed>   rollout.ts, for each rollout.json it writes
#   sign.sh verify release|rollout <file> [<json>]    checks a signed file as the installer does, with openssl, and
#                                                     writes the JSON it holds to <json> when named
#
# The key is the updates key (UPDATES_PRIVATE_KEY_PEM, RSA), under a first line of its own per kind. What it signed is
# checked right away against the certificates fleetd's programs carry (fleetd/src/update/release-certs.pem; RELEASE_CERTS
# names another list, for a test's key), so a key that doesn't match them stops the publish before anything goes up.
#
# Without the key, fleetd's own repo stops here: its programs take only signed releases. A fork says so and signs
# nothing; its programs update from its releases once release-certs.pem lists its own certificate and this key is set.
#
# Needs only bash and openssl (LibreSSL on the Mac runner too). Never prints the key.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
certs="${RELEASE_CERTS:-$here/../../fleetd/src/update/release-certs.pem}"

usage() {
  echo "usage: sign.sh release|rollout <json> <signed> | sign.sh verify release|rollout <signed> [<json>]" >&2
  exit 2
}

# verify <kind> <signed> [<json>]: 0 when one of $certs signed it.
verify() {
  local kind="$1" file="$2" out="${3:-}" work pub n=0
  work="$(mktemp -d)"
  # shellcheck disable=SC2064 # the directory of this call
  trap "rm -rf '$work'" RETURN
  if [ "$(head -n 1 "$file")" != "fleetd $kind v1" ]; then
    echo "$file isn't a signed $kind file (its first line isn't \`fleetd $kind v1\`)" >&2
    return 1
  fi
  sed -n 2p "$file" | openssl base64 -d -A > "$work/signature" 2>/dev/null || true
  { printf 'fleetd %s v1\n' "$kind"; tail -n +3 "$file"; } > "$work/signed"
  awk -v dir="$work" '
    /^-----BEGIN (CERTIFICATE|PUBLIC KEY)-----/ { n++; on = 1 }
    on { print > (dir "/cert-" n ".pem") }
    /^-----END / { on = 0 }' "$certs"
  for pem in "$work"/cert-*.pem; do
    [ -f "$pem" ] || continue
    n=$((n + 1))
    pub="$work/pub-$n.pem"
    if grep -q 'BEGIN CERTIFICATE' "$pem"; then
      openssl x509 -in "$pem" -pubkey -noout > "$pub" 2>/dev/null || continue
    else
      cp "$pem" "$pub"
    fi
    if openssl dgst -sha256 -verify "$pub" -signature "$work/signature" "$work/signed" > /dev/null 2>&1; then
      if [ -n "$out" ]; then tail -n +3 "$file" > "$out"; fi
      return 0
    fi
  done
  echo "$file isn't signed by a key $certs lists" >&2
  return 1
}

[ $# -ge 3 ] || usage
if [ "$1" = verify ]; then
  case "$2" in release | rollout) ;; *) usage ;; esac
  verify "$2" "$3" "${4:-}"
  exit
fi
kind="$1" json="$2" out="$3"
case "$kind" in release | rollout) ;; *) usage ;; esac
rm -f "$out"
if [ -z "${UPDATES_PRIVATE_KEY_PEM:-}" ]; then
  if [ "${GITHUB_REPOSITORY:-}" = unlaboredlabs/fleetd ]; then
    echo "::error::UPDATES_PRIVATE_KEY_PEM is not set: $kind.json can't be signed, and fleetd's programs take only signed releases" >&2
    exit 1
  fi
  echo "::notice::No UPDATES_PRIVATE_KEY_PEM secret: this release has no $kind.signed (sign.sh says what a fork sets)."
  exit 0
fi
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
(umask 077 && printf '%s\n' "$UPDATES_PRIVATE_KEY_PEM" > "$work/key.pem")
{
  printf 'fleetd %s v1\n' "$kind"
  { printf 'fleetd %s v1\n' "$kind"; cat "$json"; } | openssl dgst -sha256 -sign "$work/key.pem" | openssl base64 -A
  printf '\n'
  cat "$json"
} > "$work/signed"
rm -f "$work/key.pem"
if ! verify "$kind" "$work/signed" "$work/back.json" || ! cmp -s "$work/back.json" "$json"; then
  echo "::error::$kind.signed doesn't check against $certs: UPDATES_PRIVATE_KEY_PEM isn't the key fleetd's programs take releases from" >&2
  exit 1
fi
mv "$work/signed" "$out"
echo "signed $kind.signed ($(wc -c < "$json" | tr -d ' ') bytes of $kind.json)"
