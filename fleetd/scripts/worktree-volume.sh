#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 022

store=/var/lib/fleetd
image=$store/worktrees.btrfs
unit=fleetd-worktree-volume
gib=$((1024 ** 3))

growth() {
  local size=$1 free=$2 host=$3
  local spare=$((host / gib - 128))
  local threshold=$((size / 5))
  (( threshold >= 40 * gib )) || threshold=$((40 * gib))
  (( threshold <= 128 * gib )) || threshold=$((128 * gib))
  local add=$(((spare - size / gib) / 2))
  (( add + size / gib <= 192 )) || add=$((192 - size / gib))
  if (( free < threshold )); then
    add=$(((spare + 1) / 2))
  fi
  (( add <= 128 )) || add=128
  (( add >= 1 )) || add=0
  echo $((add * gib))
}

grow() {
  local loop=$1 bytes=$2 capacity=$3 size=$4 add=$5
  if (( size == bytes && capacity == bytes && add > 0 )); then
    fallocate -o "$bytes" -l "$add" "$image"
    bytes=$((bytes + add))
  fi
  if (( capacity < bytes )); then
    losetup -c "$loop"
  fi
  if (( size < bytes )); then
    btrfs filesystem resize max .
    df -h . "$store"
  fi
}

install_timer() {
  install -m 0700 -o root -g root "$1" "$store/$unit"
  cat >"/etc/systemd/system/$unit.service" <<EOF
[Unit]
Description=Grow fleetd's mounted worktree volume within host free space
ConditionPathExists=$image

[Service]
Type=oneshot
ExecStart=/bin/bash $store/$unit --grow
NoNewPrivileges=yes
ProtectSystem=full
PrivateTmp=yes
EOF
  cat >"/etc/systemd/system/$unit.timer" <<EOF
[Unit]
Description=Check fleetd's worktree volume every minute

[Timer]
OnActiveSec=1min
OnUnitActiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now "$unit.timer"
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return; fi
[[ $# == 1 && ( $1 == --status || $1 == --install || $1 == --grow ) ]]
script=$(realpath -e -- "$0")
[[ $(stat -c '%u:%a:%F' "$store") == 0:700:directory ]]
if [[ $1 != --status ]]; then
  [[ $EUID == 0 && $(stat -c '%u:%a:%F' "$image") == '0:600:regular file' ]]
  exec 9<"$store"
  flock -n 9
fi
target=$(findmnt -rn --fstab -S "$image" -o TARGET)
[[ $target == /*/worktrees/.cow && $target != *$'\n'* ]]
cd -P -- "$target"
[[ $PWD == "$target" && $(findmnt -rn -M . -o FSTYPE) == btrfs ]]
loop=$(findmnt -rn -M . -o SOURCE)
[[ $loop =~ ^/dev/loop[0-9]+$ ]]
sys=/sys/block/${loop##*/}/loop
[[ $(<"$sys/backing_file") == "$image" && $(<"$sys/offset") == 0 && $(<"$sys/sizelimit") == 0 ]]
read -r block total avail < <(stat -fc '%S %b %a' .)
read -r hostBlock hostAvail < <(stat -fc '%S %a' "$store")
size=$((total * block))
add=$(growth "$size" "$((avail * block))" "$((hostAvail * hostBlock))")
if [[ $1 == --status ]]; then
  df -h . "$store"
  echo "$image on $loop: planned growth $((add / gib)) GiB; host reserve 128 GiB"
  exit 0
fi
[[ $(losetup -l -j "$image" -n -O NAME) == "$loop" ]]
bytes=$(stat -c %s "$image")
capacity=$(blockdev --getsize64 "$loop")
(( size <= capacity && capacity <= bytes ))
if [[ $1 == --install ]]; then install_timer "$script"; fi
grow "$loop" "$bytes" "$capacity" "$size" "$add"
