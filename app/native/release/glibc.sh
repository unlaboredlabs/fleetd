#!/usr/bin/env bash
# The oldest glibc a Linux program runs with: glibc.sh <program>
set -euo pipefail
objdump -T "${1:?program}" | grep -o 'GLIBC_[0-9.]*' | sed 's/GLIBC_//' | sort -uV | tail -1
