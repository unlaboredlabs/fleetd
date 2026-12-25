---
title: GitHub
description: Give the workspace its own GitHub App, then connect your GitHub account so agents open PRs as you.
---

This page sets up GitHub: the workspace's own GitHub App, and your own GitHub account.

The App is what the workspace merges PRs as. Your account is what agents open PRs as. fleetd has no shared App: each
workspace makes its own, and its keys stay with you.

Repos on another host: see [GitCafe](/docs/gitcafe) and [Origin](/docs/origin).

## Connect GitHub {#create}

An owner or admin does this once. A bot that needs a repository on GitHub asks for it in its chat, with a **Connect
GitHub** button. It is also in **Connections**, at the bottom of the sidebar. It is one trip to GitHub:

1. Press **Connect GitHub**. GitHub's form opens, filled in. Press **Create GitHub App** there.
2. Pick all repositories, or the ones fleetd works on, and press **Install**.
3. GitHub sends you back to fleetd, signed in.

The workspace fetches the App's keys from GitHub and stores them encrypted; nobody sees them. The App is named "fleetd on"
and the workspace's name, or "… 2" when GitHub has that name already. To make it in an organization you administer,
press **Use an organization instead** first. When an organization's owner has to approve the install, fleetd says so,
and the step finishes once they do.

Your GitHub account becomes the workspace's commit author (`id+login@users.noreply.github.com`), unless you set one
with `fleetd init --git-identity`.

With no desktop app, run `fleetd github-app create` on the workspace machine (`--org acme` for an organization). It
opens the browser, or prints one link to open elsewhere.

## Install it on more repositories {#install}

Press **Install on more repositories**. The workspace sees new ones within 10 minutes.

## Connect your own account {#connect}

Everyone else connects their own account:

1. Open **Settings › Account › GitHub**.
2. Press **Connect GitHub** and allow the App on GitHub's page.

Your PRs now open as you. The workspace keeps your token encrypted and renews it. If GitHub stops taking it, the same row shows
**Connect again**.

## Who agents act as {#who}

On a repository the App is installed on:

- **Work you started, while you're connected**: agents act as you, and PRs open as you.
- **Work you started, while you're not connected**: writers can't start. The lead asks you to connect, then starts
  them. Reviewers carry on.
- **Work nobody started** (automations, fixes fleetd opens while merging): agents act as the App.

On a repository without the App, agents use the `gh` login of the machine they run on. fleetd's computers have none, so
install the App on every repository your bots use there.

If GitHub is down when a token needs renewing, agents keep their work and try again. They never fall back to another
login.

## What the App can do {#permissions}

| Permission | Level | Used to |
|---|---|---|
| Contents | write | Update and merge branches |
| Pull requests | write | Read, update and merge PRs |
| Issues | write | Label PRs, post review comments |
| Workflows | write | Merge changes to workflow files |
| Commit statuses | write | Post the `fleetd/train` status |
| Actions | write | Re-run CI |
| Checks | read | Read CI results |
| Metadata | read | Read the repository |

The App has no webhooks. The workspace checks GitHub about once a minute.

## Remove it {#remove}

Press **Remove** in **Settings › Workspace › Connections**, or run `fleetd github-app remove`. The workspace forgets the App
and everyone's connection to it, and goes back to the machine's `gh` login.

GitHub keeps the App itself. Delete it in the App's settings on GitHub.
