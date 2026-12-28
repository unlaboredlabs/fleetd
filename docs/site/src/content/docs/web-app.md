---
title: Web app
description: Use fleetd cloud in a browser at app.fleetd.dev, and what still needs the desktop app.
---

On fleetd cloud, you can use fleetd in a browser at [app.fleetd.dev](https://app.fleetd.dev), with nothing to
install. It's the same app as the desktop one: bots, chats, screens and settings.

The web app is for fleetd cloud only. A workspace you run yourself uses the [desktop app](/docs/desktop-app) and the
[phone app](/docs/mobile).

## Get started {#get-started}

Sign in with Google, GitHub, Apple or a code sent by email. A new workspace opens on **Get started**, three steps:

1. **Pick a repo**: connect GitHub and pick a repo fleetd may work on, or start without one.
2. **Connect a model**: the same providers as Settings › AI & models: **Claude**, **Google Antigravity**, **OpenAI** and
   [**Grok Build**](/docs/models#grok-build). Owners and admins can add a workspace API key for any of them.
   For the first three, **Sign in** uses your own plan. Before
   you subscribe, **Sign in** takes you to the checkout first: the sign-in runs on fleetd's computers, so you sign in
   once it's done. A key is tested before the step ticks. A new workspace's **Leads** and **Agents** picks are
   on **Auto**, so the lead, its agents and reviews run on what you connect (Claude first, if you connect more than
   one). If the workspace's picks run on another company's model, only this bot's lead is pinned to the one you
   connect. Change either later in Settings › AI & models ([Models](/docs/models#picks)).
3. **Start**: says who merges the bot's PRs (you, by default) and how to switch, and where it runs: fleetd's computers
   on a plan (see [Billing](/docs/billing)), or **Use my own computer, free**. Buying for a business? Add your VAT
   number there, and Stripe asks for it with your address.

Your first bot's lead says hello in chat. Ask for work in plain words and tell it rules to remember, like “use Opus for reviews”. If the repo doesn't make the bot's purpose clear, the lead can ask what you want it for. Later bots keep it to one line.

On a self-hosted workspace, `fleetd init` asks only for the repo, and the app opens on Get started when there's no bot
yet: its repos are the machine's checkouts, and the model step ticks by itself when Claude or Antigravity is already
logged in on the machine.

**Skip for now** takes you to the app. **Finish setting up**, in the workspace's menu at the top of the sidebar, brings you
back.

## What needs the desktop app {#desktop-only}

- Showing or copying a [vault](/docs/vault) value. The web app lists items and lets you add and edit them.
- Adding the machine you're on as one that runs agents, with one click. On the web, copy the join line into a terminal.
- Folder pickers, the menu bar icon and app presence.

Notifications use the browser's: allow them for app.fleetd.dev. The web app updates when you reload.

## Sign out {#sign-out}

Settings › Account › fleetd account › **Sign out**. Signing out clears the bots and chats the browser kept, so
nothing stays on a shared computer. A session lasts at most seven days. A workspace that requires its
[company's sign-in](/docs/company-sign-in) asks again in a browser 24 hours after your last sign-in to it on any device.

You can also sign a browser out from another device, in [Devices](/docs/mobile#devices).

## Delete a workspace {#delete-workspace}

As the owner, open **Settings › Administration › Billing** (or **Usage** if there’s no Billing page).
Click **Delete workspace** at the bottom and type the workspace's name. Its bots, chats, memory and vault are gone for good, for everyone. Stop running agents and cancel a
paid plan first.
