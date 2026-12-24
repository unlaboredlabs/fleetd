---
title: Updating & uninstall
description: Update the workspace, its machines and the apps, pick an update speed, and remove fleetd.
---

How to keep fleetd up to date, and how to remove it.

## Update from the app {#update}

When a new build is ready, owners and admins see **Update available** in the workspace's menu at the top of the sidebar.

1. Click **Update**. Nothing else to confirm.
2. The workspace restarts on the new build and checks itself. If it doesn't come up healthy, or a machine doesn't
   reconnect, or lead turns fail, it goes back to the old one. See [Self-check and rollback](/docs/releases#self-check).
3. Every machine then updates, and moves Claude Code to the version that build was tested with.
4. The app restarts last. A message you were typing is kept.

Agents keep working through the update, mid-step included. A machine waits at most 2 minutes for things a restart
would cut off, such as a live screen or a command you approved.

Settings › Workspace › Machines › Updates shows how it's going and names any machine that didn't update, with **Try again**.
A machine that was offline updates when it's back.

### Update automatically {#everything}

Turn on **Update automatically** in Settings › Workspace › Machines › Updates (off by default). The workspace then installs each
new build once it reaches the workspace's [stage](/docs/releases#rings), at most once every 10 minutes. A build that failed
to start isn't tried again by itself.

## Update from a terminal {#cli}

On a machine without the app, such as a server:

```sh
fleetd update --check
fleetd update
```

It replaces the CLI (`~/.fleetd/bin/fleetd`, where the installer puts it, and the copy you ran) and restarts the
workspace and fleetd where they run on that machine. fleetd waits up to 2 minutes for its agents' current step; `--now`
doesn't wait. On a laptop that only uses the CLI, it replaces the CLI and restarts nothing.

When another `fleetd` comes first on your PATH (an older copy in `/usr/local/bin`, say), `fleetd update` names it and
prints the `ln -sf` line that makes it run the updated one.

`fleetd status` and `fleetd doctor` tell you when the workspace and machines run different versions.

## The desktop app {#app}

The app checks for updates on its own every 2 minutes and downloads them in the background. When one is ready, it
installs itself at the next quiet moment: no keyboard or mouse input for 2 minutes, even with fleetd in front, or no
window open at all. It never restarts while you type or drag, and it waits while a window holds something a restart
would lose: an open dialog, text you typed and haven't sent or saved, or a screen you took over. The app restarts in a
few seconds and comes back as it was, its window in the same place and on the same screen (in front if it was), its
screen windows on their sessions. Until then Settings ›
General shows **Restart to update**, and quitting installs it too.

A change to the app's windows alone needs no restart: the app takes it within a couple of minutes of the build,
and each open window reloads onto it at the same kind of quiet moment, never over a draft or a dialog.

If a new version's window crashes twice in its first 10 minutes, or it twice fails to open a window, the app leaves it
by itself for the newest build it can get, or the version it updated from, and never downloads the failing version
again. A download that fails is tried again, after a longer wait each time, until the app is off that version.

- **Check for Updates…** is in the fleetd menu on macOS, in Help on Linux, and in the command palette.
- The Linux `.deb` package can't update itself: the app shows the download and the install command.

## Update speed {#channels}

**Fast** (default) takes each build within hours of it passing fleetd's own checks. **Steady** takes only builds that
have been out for 2 days. Set it in Settings › Workspace › Machines › Updates, or run `fleetd update --speed steady`. See
[Builds & rollout](/docs/releases#speed).

## Remove a machine {#remove-worker}

On the workspace:

```sh
fleetd machine remove <id>
```

It stops fleetd and its agents on that machine, and the workspace forgets it. Add `--purge` to delete its data too. A machine
that still runs a bot's lead is refused unless you add `--force`, which deletes those bots. See
[Machines](/docs/machines#remove).

## Remove fleetd from a machine {#remove}

On each machine, the workspace's included:

```sh
curl -fsSL https://fleetd.sh | sh -s -- --uninstall
```

It runs `fleetd uninstall` first, which stops and removes everything fleetd runs there:

- fleetd's service on the machine, and the agents it left running, their Claude sessions included;
- the workspace's service, on the workspace's machine;
- the system setting fleetd's setup added as root so its services keep running after you log out. Without sudo it
  prints the one command to run as root;
- what fleetd downloaded: Chrome, Node.js and the agents' programs. Claude Code, `gh` and Antigravity go only where
  fleetd installed them. One you had yourself stays, and so do Claude's sign-in and chats in `~/.claude`;
- the line in `~/.claude/settings.json` that turned Claude Code's own updates off.

Then it checks that no fleetd service or process is left, and only then closes the app and removes it and the CLI. A workspace or
fleetd you started yourself (on a machine without systemd) is stopped too. If something still runs, it names it with its
process id and keeps the CLI, so you can stop it and run the uninstall again.

Your data stays: the workspace (chats, settings and keys) and your agents' work in `~/.fleetd`, and the app's own in
`~/.config/fleetd` (on a Mac, `~/Library/Application Support/fleetd`). The last line names what is there; delete it
yourself if you want it gone.

If the installer made the user `fleetd` (a root install), that user stays, with its home: repo clones, Claude Code
and its `gh` login. The uninstall's last line says how to remove it. As root:

```sh
loginctl disable-linger fleetd; pkill -u fleetd; sleep 2; userdel -r fleetd
```

On the workspace, uninstalling names any machine that still runs fleetd for this workspace. Run the same line there. A machine that
joined by itself stays listed on its workspace until an admin removes it in Settings › Workspace › Machines.

## Uninstall from a terminal {#uninstall}

`fleetd uninstall` alone does the first half: it removes fleetd's services on this machine
and what fleetd downloaded, and keeps the CLI and the app.

```console capture=uninstall
$ fleetd uninstall
no workspace service at ~/.config/systemd/user/fleetd-hub.service
kept the workspace's data in ~/.fleetd/hub; fleetd init starts it again, --purge deletes it
```

`--purge` also deletes the workspace's data in `~/.fleetd/hub`, the vault's key in `~/.fleetd/vault` (and its keychain
copy) and this machine's own fleetd files.

## Remove the Mac app only {#mac-app}

To remove the app from a Mac that runs no workspace or agents:

1. In the app, sign out of fleetd cloud, or remove each paired workspace in **Settings › Account**.
   Otherwise its key stays in the keychain. Removing a paired workspace forgets its key on this Mac only: to cut the
   Mac off, remove it under **Your devices** in **Settings › Account** on another device.
2. Quit fleetd and drag it from **Applications** to the Trash.

These stay behind; delete them too if you want nothing left:

- `~/Library/Application Support/fleetd`
- `~/Library/Logs/fleetd`
- `~/Library/Caches/sh.fleetd.app` and `~/Library/Caches/sh.fleetd.app.ShipIt`
- `~/Library/Preferences/sh.fleetd.app.plist`

On a Mac where you also ran the install line, use [Remove fleetd from a machine](#remove) instead: it removes the app
too.

## If the workspace's port is taken {#port}

If another program takes the workspace's port, systemd keeps starting the workspace every 5 seconds, and the workspace is back within
seconds of the port coming free. `fleetd init` names the program holding the port, and gives the command that moves
the workspace to a free port on the same address instead.
