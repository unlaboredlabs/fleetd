#!/usr/bin/env bash
# The public half of an update key as a build takes it (FLEETD_NATIVE_UPDATE_KEYS): key.sh <private or public key, PEM>
set -euo pipefail
"${OPENSSL:-openssl}" pkey -in "${1:?key}" -pubout -outform DER 2> /dev/null | tail -c 32 | od -An -v -tx1 | tr -d ' \n' ||
  "${OPENSSL:-openssl}" pkey -pubin -in "$1" -pubout -outform DER | tail -c 32 | od -An -v -tx1 | tr -d ' \n'
echo
