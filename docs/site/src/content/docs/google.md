---
title: Google
description: Connect Gmail, Calendar, Drive, Docs and Sheets once, so your bots can use them.
---

Connect one Google account, and your bots can use its Gmail, Calendar, Drive, Docs and Sheets. The connection belongs
to the workspace, like every other [connection](/docs/connections).

It works on workspaces you [run yourself](#self-hosted). It isn't on fleetd cloud yet.

## Connect {#connect}

1. Open **Connections** at the foot of the sidebar and press **Connect** on **Google**.
2. Press **Continue to Google** and pick the account.
3. Google's page names Composio and lists what to allow. Press **Select all**, then **Continue**.
4. Go back to fleetd. The row shows the account's address.

If you leave a box unticked, the row names the app that's missing. Press **Sign in again** there to add it.

## What bots can do {#tools}

| App      | Bots can                                                            |
| -------- | ------------------------------------------------------------------- |
| Gmail    | Search and read mail, save drafts, send and reply                   |
| Calendar | Read events, and add, change or delete them, with guests            |
| Drive    | Find files, read their text, and share a file with an address       |
| Docs     | Read, create and edit documents                                     |
| Sheets   | Read, create and edit spreadsheets                                  |

Bots have no tool that deletes mail.

Sending mail, inviting people, changing or deleting an event and sharing a file follow the bot's
[approval mode](/docs/approvals-and-secrets#modes). Where that asks, only the bot's lead can ask you. Everything else
in the table runs without asking.

To choose which bots get Google, use **Bots** in the row's menu.

## Who holds the access {#access}

The connection runs through [Composio](https://composio.dev), a company that keeps the sign-in and passes your bots'
requests to Google. fleetd makes every request itself. No agent and no machine ever holds the sign-in or a key.

Google asks for full access to Gmail and Drive because Composio's shared Google app allows nothing narrower. Bots can
still only do what the table lists.

Composio keeps the contents of your bots' requests to Google, and Google's answers, for up to one year, in the United
States. Disconnecting stops access but doesn't erase what it has already kept.

## If the sign-in ends {#ended}

Google can end a sign-in, for example after you change your password. The row then shows **Sign in needed**, and each
bot's lead is told. Press **Reconnect** on the row.

## Disconnect {#disconnect}

Press **Disconnect** in the row's menu. Bots lose Google at once. fleetd then ends the access at Google and removes
the connection at Composio.

You can check it on Google's own page, [Third-party apps and services](https://myaccount.google.com/connections).

## Self-hosted workspaces {#self-hosted}

A workspace you run yourself uses your own Composio account, under your own agreement with Composio.

1. Sign in at [dashboard.composio.dev](https://dashboard.composio.dev) and create an API key in a project in the US
   region. Composio's EU region doesn't offer its shared Google app. The key needs only these permissions:
   - **Read and write**: Auth configs, Connected accounts
   - **Write only**: Session management, Session tool execution
2. In **Connections**, press **Connect** on **Google** and paste the key. An owner or admin does this once.
3. fleetd tries the key and keeps it encrypted. Then connect as above.

To sign in through a Google app of your own, create an auth config for it in Composio and enter its ID under
**Use your own Google app**.
