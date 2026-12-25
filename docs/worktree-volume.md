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

The root-owned timer checks once a minute. It grows the volume only when free space falls below
20% (minimum 40 GiB). It adds half the available host space above a 128 GiB host reserve, up to
128 GiB at a time, and never grows past 192 GiB. Re-run `--install` to update an existing timer.
It preallocates before updating the loop
device and btrfs. It never shrinks the image. See `journalctl -u fleetd-worktree-volume.service`
for resizes or failures. To stop automatic growth, run `sudo systemctl disable --now fleetd-worktree-volume.timer`.

Each node heartbeat reports whichever disk has less space above its own reserve: the worktree
volume or the node home that holds scratch data. The workspace checks reported storage owners
against ended tasks and pending wakes before requesting the node's normal safe removal. Do not
delete folders by age or by a local session's idle status.

A program an ended agent left running keeps its folder. On Linux, helpers that never end by
finishing don't (a browser tool's or phone tool's daemon, the message bus, a virtual screen,
Codex's own helper): they end with the agent.

On this volume the node shares a Bun download cache across a project's worktrees. It checks
the cache ten minutes after startup and every six hours after that. Above 4 GiB, the node
clears the cache once the project's worktrees are idle and unleased. The next install downloads
what it needs again. This is a soft limit, not a reservation. The node does not manage a custom
`BUN_INSTALL_CACHE_DIR`. Clearing a cache frees space inside the volume, not in the host image.

## What a finished agent's worktree is kept for

A finished agent's worktree goes by itself. Changed and untracked files keep it, and so do
commits not pushed (below) and ignored files nothing makes again, which are held for seven
days: settings, databases, recordings, and any file the node can't account for, such as a report
or a script an agent put in `target/` or `dist/`. Packages a lockfile names, build output, folders
marked with a `CACHEDIR.TAG` and exact copies of tracked files don't count, and a kept worktree
gives them back. Nor does a repository a script fetched, as long as its files are the tree the
script noted in that repository's `.git/fleetd-tree` and no commit was added. If your repository
generates other ignored files, mark them `linguist-generated` in its `.gitattributes`. The node
tries a kept worktree again once a day, or after an hour if something was still running in it.

## Recovering a retained commit

If a linked worktree is kept for a local-only commit, the node waits seven days from the
ended owner's first retention hold. On a subsequent approved removal it saves the clean
branch or detached `HEAD` in `~/.fleetd/archive/<worktree-name>/tip-*/` alongside a
`manifest.json` with the session owner, path, branch and commit. The node verifies the
bundle and checks the checkout again before removal. Shared branches and stashes stay in
the original repository. Dirty files, unsafe indexes, unverified outputs or failed backups
keep the checkout. This does not authorize removal of unverified scratch repositories.

The node pins the retained tip at `refs/fleetd/archive/<commit>` in the original repository
so pruning a remote branch and running Git garbage collection cannot remove the bundle's
prerequisites. A changed detached tip already reachable through a remote-tracking ref gets
only the pin, not an empty bundle. To restore either kind in the original repository, run
`git branch recovered-tip refs/fleetd/archive/<commit>` with the actual SHA. To use a bundle
in a clone with the prerequisite history, set `saved` to the chosen `tip-*` directory and run:

```sh
git bundle verify "$saved/local.bundle" && git fetch "$saved/local.bundle" HEAD && git branch recovered-tip FETCH_HEAD
```
