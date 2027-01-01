---
title: Builds & rollout
description: How every build of fleetd gets its version, is checked on a throwaway workspace and the cloud, and rolls out in stages, with self-checks and automatic rollback.
---

Every change to fleetd that passes its tests becomes a release, and releases reach workspaces in stages. A change's
build starts as soon as it merges, while its tests run on `main`, and goes out only once they passed.

## Versions {#numbers}

Each build has a version, `0.MINOR.PATCH`. PATCH counts the changes on `main` up to the one it was built from, so a
newer build always has a higher number, and one that never went out leaves a gap. MINOR changes only for a bigger step (1.0 at
launch). The apps show the version with the day it was built, as `0.9.4 · Nov 23`: under Settings › General ›
Version, on the Updates page, and in the menu under your name when an update is ready. `fleetd version` prints it too.
Give this version when you ask for support.

Each build has its own page on [GitHub Releases](https://github.com/unlaboredlabs/fleetd/releases), named
`build-<version>` (for example `build-0.9.4`), with what's new in plain words. The **Edge** release lists the latest builds and how far each one has
rolled out.

## How a build reaches your workspace {#rings}

1. **A throwaway workspace and the cloud.** After each build, a fresh workspace and machine, made just for this test on
   GitHub's servers and set up from the build everyone may already run, update to the new build the way your workspace does. The build moves on
   only once that workspace passed its [self-check](#self-check), its machine updated too, and the cloud runs it. A
   build that fails stays held, and no workspace takes it.
2. **Everyone, in stages.** Then it reaches 10% of workspaces, 50% an hour later, and every workspace after 3 hours.

Each workspace is in a fixed stage, worked out from a random id it creates for itself and keeps. Workspaces never report which
build they run, and nothing is sent from your workspace. The phone app's updates go through stages of their own (see
[Over-the-air updates](/docs/mobile#updates)).

The desktop app takes each build as soon as it is published, every app at once, without waiting for the throwaway
workspace, the cloud or the stages: the build has already launched the app and updated it from a local feed before it
goes out. It guards itself instead: if a new version's window crashes twice in its first 10 minutes, or
it twice fails to open one, the app goes back to the version before and never takes that one again (see
[Updating & uninstall](/docs/updating-and-uninstall#app)).

A machine still on a fleetd from before these versions can only take the newest build. While your workspace runs an older
one, Settings › Workspace › Machines › Updates says that machine is waiting. It updates once the workspace runs the newest build,
or right away if you run `fleetd update` on it.

## Update speed {#speed}

Settings › Workspace › Machines › Updates › **Update speed**:

- **Fast** (default): each build once its stage reaches your workspace, within hours of passing fleetd's own checks.
- **Steady**: only builds that have been out for 2 days and were never halted. For teams that want fewer, older
  updates.

From a terminal: `fleetd update --speed steady`. A workspace that was set to the old stable channel moves to Steady. One on
Edge moves to Fast.

## Self-check and rollback {#self-check}

After the workspace restarts on a new build, it checks itself before its machines update:

1. The workspace comes up healthy within 90 seconds of its own CPU time, so a busy machine doesn't fail a good build.
   A build that exits while it starts goes back at once, and one not up 4½ minutes after its restart goes back too.
2. Every machine that was online before the update reconnects within 3 minutes.
3. Lead turns still work. Two failed turns with none finishing normally fail the check. A failure counts whether
   Claude exited, hit a fatal error or stalled, or the machine lost its link. Failures whose error the provider
   reported don't count, because a new build can't cause them: a refused sign-in, a usage limit, or the provider's
   own outage. The update's record notes them instead.

If any step fails, the workspace puts the previous build back by itself and restarts on it. Settings › Workspace › Machines ›
Updates then says which step failed. Automatic updates skip that build until a newer one is out. **Update** still
installs it if you ask.

## Halting or pulling a build {#halt}

fleetd's maintainers can stop a build with one command:

```sh
gh workflow run rollout.yml -R unlaboredlabs/fleetd -f action=halt -f build=0.9.4
```

- `halt`: no new workspace takes the build. Workspaces already on it keep it.
- `pull`: every workspace on the build goes back to the newest earlier build that has reached it. Its machines go back too.
- `app-pull`: only the build's desktop app is pulled. Apps on it go back to the app before, and no app takes it.
  Workspaces keep the build.
- `resume`: undoes a halt, a pull and an app pull, all three at once. Workspaces on Steady still never take a build
  that was halted once.
- `urgent`: an urgent fix, such as a security one, goes to every workspace at once, without the staged rollout.
  Workspaces on Steady still wait their 2 days.

Add `-f dry_run=true` to any of these to see what it would change, without changing anything.

Workspaces see the change at their next check, within 2 minutes.

## Signed files {#signed}

Every release holds `release.signed` beside `release.json`, and the edge release holds `rollout.signed` beside
`rollout.json`: the same JSON, signed with fleetd's updates key. A signed file has a first line that names its kind,
the signature in base64 on the second line, then the JSON byte for byte:

```text
fleetd release v1
<signature>
{ "channel": "edge", "build": "0.9.4", … }
```

`rollout.signed` starts with `rollout` in place of `release`. The key's certificate is in the repo, in
`fleetd/src/update/release-certs.pem`, and `site/install.sh` holds the same list. To check a file yourself and get its JSON, with `openssl` installed:

```sh
.github/release/sign.sh verify release release.signed release.json
```

Each `rollout.json` written also gets a higher `serial` than the one before it. A release job that carries anything
on from what was published before (a build that left the app alone, a rollout step, a stapled app) reads it from the
signed file, checked, and stops when that file doesn't check. In fleetd's own repo it also stops when the signed file
isn't there: a `release.json` or a `rollout.json` with no signed file beside it is not read in its place.

`fleetd update`, a workspace, its machines and `fleetd machine add` take a release only from these files: the build
and its checksums out of `release.signed`, the rollout out of `rollout.signed`, each signed by a certificate listed
in `release-certs.pem`, which is built into the program. A release without the signed file, or with one another key
signed, installs nothing, and the plain files beside it are not read in its place. `FLEETD_BASE_URL` names another
place for the same files, never another key. A machine its workspace sends to a build looks that build up in
`rollout.signed` itself and takes the checksums listed there, whatever it was sent. A workspace, and `fleetd update`,
also keep the `serial` of the newest rollout they have read: an older rollout, or none where there was one, changes
nothing, and a workspace reads again at its next check.

The installer (`curl -fsSL https://fleetd.sh | sh`) reads the release the same way: the build and every checksum come
out of `release.signed`, and on edge the CLI's build is the newest one `rollout.signed` has with everyone, each
checked with `openssl` against the certificates listed in the script. A machine that joins a workspace with
`--version` (the agents' Mac's join line carries it) gets the workspace's own build instead while `rollout.signed`
lists it; when it doesn't, or the build was pulled or is older than the fleetd the machine already has, the machine
gets the newest one that has reached everyone and says so. A release of fleetd's
without the file, with one another key signed, or of a build older than the script's `min_build` installs nothing,
and `release.json` and `SHA256SUMS` are not read in its place. Only a directory of your own, named with
`FLEETD_BASE_URL`, may hold no `release.signed`: its plain files are read then, and a `release.signed` it does hold
is checked like any other.

The Linux desktop app (the AppImage) updates itself from the same release. It installs a download only when
`rollout.signed`, signed by a certificate listed in `release-certs.pem` (built into the app as well), lists the
file's SHA-256 under `appSha256` for the version the feed named, and the file still holds those bytes when it is
installed, at a quit or at "Restart to update". Until then nothing is installed, the app runs on, and its next
check looks again. The Mac app's download is checked by macOS, which takes an update only when it is signed like the
running app. The deb doesn't update itself.

A fork that publishes its own builds sets the `UPDATES_PRIVATE_KEY_PEM` secret and lists its own certificate in
`release-certs.pem` and in `site/install.sh`. Without the key, its releases hold no signed files: such a fork empties
`release-certs.pem` and the script's list, and its builds and its installer then read the plain `release.json`,
`rollout.json` and `SHA256SUMS`, and its AppImage updates by its feed alone.
