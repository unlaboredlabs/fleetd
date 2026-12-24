---
title: Moving a workspace
description: Back up a self-hosted workspace, restore it, and move it to fleetd cloud or to another machine with fleetd export and fleetd import.
---

Back up everything a self-hosted workspace knows, and move it to fleetd cloud or to a new workspace on another machine.

## Back up your workspace {#backup}

A workspace keeps all it knows in one database, `~/.fleetd/hub/hub.sqlite`. Two kinds of copy protect it:

- **A daily copy, made for you.** Once a day the workspace checks its database, then copies it to
  `~/.fleetd/hub/backups/hub-<date>.sqlite`. It keeps the newest 3. A damaged database is never copied over them, and
  no copy is made when the disk is short of room. `fleetd doctor` shows the last check and the newest copy. These
  copies sit on the same disk, so they cover a damaged database, not a lost machine.
- **An export, made by you.** `fleetd export` writes everything to one file, with secrets encrypted with a passphrase
  (see [below](#export)). Make one regularly, for example weekly from cron, and keep it on another machine.

### Export a damaged database {#damaged}

`fleetd export` also reads a damaged database, as far as it can. It leaves out what it can't read and says what that
was, table by table. The file's name then ends in `.incomplete.tar` and the command exits with 1, so it isn't taken for a
whole backup. `fleetd import` loads it into a fresh workspace and repeats what it lacks. When a daily copy exists,
[restoring that](#restore) is usually better: it is whole.

### Restore from a daily copy {#restore}

When `fleetd doctor` says the database is damaged, its fix line ends in one command that does all of this. By hand:

1. Stop the workspace: `fleetd workspace stop`.
2. Put the newest copy in place, and remove the old database's journal files:

   ```sh
   cd ~/.fleetd/hub
   mv hub.sqlite hub.sqlite.damaged
   rm -f hub.sqlite-wal hub.sqlite-shm
   cp backups/hub-<date>.sqlite hub.sqlite
   ```

3. Start it again: `fleetd workspace restart`, then run `fleetd doctor`.

What happened after that copy was made is lost. The vault's key isn't in the copy; it stays in `~/.fleetd/vault` on the
same machine, so the vault opens as before.

### Restore from an export {#restore-export}

Import it into a fresh workspace, as in [Move to another machine](#export). The new workspace's Claude API key reaches
a machine only once that machine is online and joined: until then `fleetd doctor` says the key "isn't on" it.

## Move to the cloud {#cloud}

You need Admin on every machine.

1. In the app, open **Settings › Workspace › Machines › Move to the cloud**.
2. Sign in to fleetd cloud. The move goes into an empty workspace of yours, or a new one.
3. Click **Move**. fleetd cloud first checks that the workspace fits. Then the workspace pauses its bots, packs its
   data and uploads it. The sheet shows how far each step is.
4. Your machines rejoin the cloud workspace by themselves. An offline machine rejoins when it's next online.
5. The app opens the cloud workspace. Your bots carry on there, with their history.

The cloud workspace is the live one from then on. The old workspace keeps its data and stays paused, only for
**Undo** on its banner, which runs the bots there again, and for the screen recordings. Once you're sure, **Remove** on
its banner takes it out of the app; Undo goes with it, until you pair the app with it again.

Screen recordings stay on the old workspace for now: they are often most of its size.

If the move stops, nothing changes on either side, and the sheet says why, after a restart too. Press **Move** to try
again into the same cloud workspace.

## Move to another machine {#export}

1. On the old workspace, write everything to one file:

   ```sh
   fleetd export --out shop.tar
   ```

   It asks for a passphrase of 12 characters or more. Secrets in the file are encrypted with it. Keep the passphrase:
   nobody can recover it.

2. On the new machine, install fleetd and run `fleetd init`. Don't add a bot.
3. Stop the new workspace: `fleetd workspace stop`.
4. Load the file and enter the passphrase:

   ```sh
   fleetd import shop.tar
   ```

5. Start the workspace again: `fleetd workspace restart`.
6. Join your machines and pair your devices again, with the commands `fleetd import` prints.

The old workspace keeps running during the export. Import only loads into a new workspace with no bots yet. It loads
everything or nothing: a wrong passphrase or a damaged file changes nothing.

For scripts, pass the passphrase with `--passphrase-file <file>`, or `-` for standard input. `--no-secrets` leaves
the secrets out.

## What moves {#carried}

- Bots with their settings and repos
- Chats, with attachments
- Orders, decisions, memory, skills and reports
- Automations, with their schedules and webhooks
- People and their roles
- The workspace's settings
- Recordings of screens (not yet when you [move to the cloud](#cloud))
- Vault items, the GitHub App and connected accounts (with the passphrase)

## What stays behind {#not-carried}

- **Machines' and devices' sign-ins.** Each machine joins the new workspace again with
  `fleetd pair --worker <machine-id>`. People pair their devices again.
- **Running agents.** Let them finish or stop them before you export.
- **The vault's key.** The new workspace has its own. Save its new [recovery code](/docs/vault#key).

A machine that joins under the same name, with its folders where they were, picks its bots up as they were.
