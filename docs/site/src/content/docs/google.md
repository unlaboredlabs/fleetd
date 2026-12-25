---
title: Google
description: Connect one or more Google accounts, so your bots can use Gmail, Calendar, Drive, Docs and Sheets.
---

Connect a Google account, and your bots can use its Gmail, Calendar, Drive, Docs and Sheets. You can connect several,
for example a company and a personal one. Each belongs to the workspace, like every other
[connection](/docs/connections).

It works on workspaces you [run yourself](#self-hosted). It isn't on fleetd cloud yet.

## Connect {#connect}

1. Open **Connections** at the foot of the sidebar and press **Add**, then **Google**.
2. Press **Continue to Google** and pick the account.
3. Google's page names Composio and lists what to allow. Press **Select all**, then **Continue**.
4. Go back to fleetd. The row shows the account's address.

If you leave a box unticked, the row names the app that's missing. Press **Sign in again** there to add it.

## Add another account {#accounts}

Press **Add**, then **Google** again, and sign in with the other address. **Add another account** in a Google row's
menu does the same. The accounts already connected stay as they are. You manage accounts in the desktop and web apps;
the phone app has no Connections screen.

Each account is a row of its own, with its address:

- **Choose bots** in its menu sets which bots get that account. A bot can't reach an account it isn't given.
- A bot with several accounts sees each one's address and picks one for every request. Say which address to use when it
  matters.
- When a bot asks before it acts, the card names the address, on the phone too, and your approval counts for that
  account only.

If you sign in with an address that's already connected, fleetd signs its row in again and adds no second one.

## What bots can do {#tools}

| App      | Bots can                                                            |
| -------- | ------------------------------------------------------------------- |
| Gmail    | Search and read mail, save drafts and send them, send and reply     |
| Calendar | Read events, and add, change or delete them, with guests            |
| Drive    | Find files, read their text, and share a file with an address       |
| Docs     | Read, create and edit documents                                     |
| Sheets   | Read, create and edit spreadsheets                                  |

Bots have no tool that deletes mail.

Sending mail, inviting people, changing or deleting an event and sharing a file follow the bot's
[approval mode](/docs/approvals-and-secrets#modes). Where that asks, only the bot's lead can ask you. Everything else
in the table runs without asking.

To have a bot tell you about mail by itself, switch on [New mail](/docs/automations#new-mail) for it.

To set which bots get an account, press **Choose bots** in its row's menu.

## Who holds the access {#access}

The connection runs through [Composio](https://composio.dev), a company that keeps the sign-in and passes your bots'
requests to Google. fleetd makes every request itself. No agent and no machine ever holds the sign-in or a key.

Google asks for full access to Gmail and Drive because Composio's shared Google app allows nothing narrower. Bots can
still only do what the table lists.

Composio keeps the contents of your bots' requests to Google, and Google's answers, for up to one year, in the United
States. Disconnecting stops access but doesn't erase what it has already kept.

With [New mail](/docs/automations#new-mail) switched on for a bot, Composio also checks that account for new mail every
couple of minutes, and keeps every mail that matches, whether the bot tells you about it or not: sender, subject and
text, for the same time and in the same place. Pick **Senders** or **Gmail search** to keep it to the mail you mean.
Switching New mail off stops that, but doesn't erase what it has already kept.

fleetd keeps the sender, subject and one line about each mail in the automation's runs. The text of the mail is in the
sessions that read it.

## If the sign-in ends {#ended}

Google can end a sign-in, for example after you change your password. The row then shows **Sign in needed**, and each
bot's lead is told. Press **Reconnect** on the row. Other accounts keep working.

## Disconnect {#disconnect}

Press **Disconnect** in the row's menu or on its page. Bots lose that account at once, and any other stays connected.
fleetd then ends the access at Google and removes the connection at Composio.

You can check it on Google's own page, [Third-party apps and services](https://myaccount.google.com/connections).

## Self-hosted workspaces {#self-hosted}

A workspace you run yourself uses your own Composio account, under your own agreement with Composio.

1. Sign in at [dashboard.composio.dev](https://dashboard.composio.dev) and create an API key in a project in the US
   region. Composio's EU region doesn't offer its shared Google app. The key needs only these permissions:
   - **Read and write**: Auth configs, Connected accounts
   - **Write only**: Session management, Session tool execution
2. In **Connections**, press **Add**, then **Google**, and paste the key. An owner or admin does this once.
3. fleetd tries the key and keeps it encrypted. Then connect as above.

### New mail {#self-hosted-mail}

[New mail](/docs/automations#new-mail) works with the same key. How soon a mail reaches the bot depends on the workspace's
address:

- **The internet can reach it over https:** Composio posts to `/hooks/google` there, and a mail reaches the bot in about
  three minutes. The key then also needs **Read and write** for Triggers and Webhook subscriptions. A key's permissions
  can't be changed later, so make a new key if yours lacks them.
- **It can't, or the key lacks those permissions:** fleetd looks every 10 minutes. There's nothing to set up.

### Your own Google app {#own-app}

To sign in through a Google app of your own, create an auth config for it in Composio and enter its ID under
**Use your own Google app**.
