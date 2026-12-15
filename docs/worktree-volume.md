# Growing an existing Linux worktree volume

On a systemd node with fleetd's dedicated btrfs image, run these from a trusted checkout:

```sh
bash fleetd/scripts/worktree-volume.sh --status
sudo bash fleetd/scripts/worktree-volume.sh --install
systemctl status fleetd-worktree-volume.timer
```

The first command is read-only. Check the mount and growth plan before the one-time admin step.
The installer requires a root-owned `/var/lib/fleetd` (0700) and `worktrees.btrfs` (0600), mounted
as a whole loop device at the `worktrees/.cow` path in `/etc/fstab`. It neither creates nor formats
an image. Nodes without this layout need no timer. The node and its agents need no sudo access.

The root-owned timer checks once a minute. It aims to give the volume half of the combined
image and available host space above a 128 GiB host reserve, up to 192 GiB initially. When
volume free space falls below 20% (minimum 40 GiB, maximum 128 GiB), it adds half the remaining
host space above that reserve, up to 128 GiB at a time. It preallocates before updating the loop
device and btrfs. It never shrinks the image. See `journalctl -u fleetd-worktree-volume.service`
for resizes or failures. To stop automatic growth, run `sudo systemctl disable --now fleetd-worktree-volume.timer`.

Each node heartbeat reports whichever disk has less space above its own reserve: the worktree
volume or the node home that holds scratch data. The workspace checks reported storage owners
against ended tasks and pending wakes before requesting the node's normal safe removal. Do not
delete folders by age or by a local session's idle status.
