---
title: Bots
description: Make a bot, give it repos, change its settings, and archive or delete it.
---

A bot is a chat with a lead. It isn't tied to any one machine, and can hold one repo, several, or none.

A bot with repos ships code: its lead starts agents that open pull requests. A bot with no repo is an assistant: its lead chats, remembers, writes notes, browses and uses screens in a folder whose files are kept in the workspace and follow the lead wherever it runs.

## Make a bot {#new}

1. Click **+** at the top of the sidebar.
2. Give it a name.
3. Under **Repos**, click **+** to add a GitHub URL, `owner/repo`, or a folder on one of your machines. Add none for an assistant.
4. Click **Create**.

The chat opens at once and the lead runs automatically wherever the workspace has room (your machines first, then fleetd's computers on fleetd cloud). Repos clone in the background; the dialog shows their progress. See [When a machine goes down](/docs/machines#lead-moves).

On the phone, tap **+** in Chats, then **New Bot**.

From a terminal on the workspace machine:

```sh
fleetd project add https://github.com/acme/storefront   # clone a repo
fleetd project add ~/src/storefront                     # an existing checkout
fleetd project add --new "Field notes"                  # an empty folder
```

`project add` prints what the lead will need on GitHub first, such as a repo with no CI.

## Repos {#repos}

A bot can hold several repos, so one lead works across them. The lead picks the repo for each agent.

- **Add:** Settings › Bots › *your bot* › General › **Add a repo**, or ask the lead in the chat.
- **Remove:** **Remove…** on the repo's row. Its agents stop; its files stay on disk.
- **One repo can be in several bots,** each with its own copy. Adding a repo never takes another bot's folder: fleetd clones a separate copy beside it, such as `~/src/web-2`. If a copy no bot uses is already there, it asks: **Use the same copy** or **Make a separate copy**.

When work in a bot with no repo grows into real software, the lead offers once to make a GitHub repo for it. Say no and it won't ask again for that work.

When the lead adds a repo or an agent reports a missing step on a fresh computer, the lead checks the repo and tells you which setup commands it set. Ask in chat to change them. New agents run those commands in their copy of the repo or start from a computer image built with them.

## Settings {#settings}

Open **Settings › Bots** and pick the bot, or right-click it in the sidebar and choose **Open settings**. Its pages:

| Page | Has |
|---|---|
| General | Name, picture and look, repos and computers, variables, models and limits, and Archive and Delete at the foot |
| Memory | What the lead and its agents remember, and skills |
| Automations | Daily check-in, scheduled and triggered work, watchers |
| Rules & access | Merges, approvals, payments, connections and sign-ins |

On a workspace with a vault, the bot's environment variables and secrets open in its vault, from **General › Environment variables**.

On **General**:

- **Picture and look:** click the bot's picture beside its name, then upload an image or pick a shape and color for the bot's character.
- **Repos and computers:** add or remove a repo, choose where agents run and rebuild a repo's computer image when available.
- **Models & limits:** the models its lead and agents run on, and how many agents run at once. See [Models and agent limits](/docs/models).
- **Environment variables:** given to every agent. Paste a `.env` file or add one at a time. See [Vault](/docs/vault).

On **Rules & access**:

- **Who merges:** **You** (the default) or **fleetd**. See [Merge train](/docs/merge-train#who-merges).
- **How it merges:** while fleetd merges, **Test, then merge** or **Merge, then verify**. See [Merge train](/docs/merge-train#verify).
- **Ask me before it acts:** **When unsure**, **Every send** or **Never**. See [Approvals and secrets](/docs/approvals-and-secrets#modes).
- **Payments:** the card it pays with. See [Payments and sign-ins](/docs/payments-and-sign-ins).
- **It can use:** its connections and browser sign-ins. See [MCP servers](/docs/mcp-servers) and [Payments and sign-ins](/docs/payments-and-sign-ins). Its [skills](/docs/skills) are under **Memory**.

## Ask the lead to change it {#lead-changes}

Ask in the chat and the lead changes its own bot: add or remove a repo, rename it, change its picture, set its setup commands or plain variables, or archive it.

Each change passes briefly as a status under the lead's bubble and stays in **Activity** with **Undo**.

Ask it to be stricter and it makes the bot's approvals or merges stricter too: "ask me before every send" or "I'll merge myself". It can never make them looser, and like a change in Settings it needs an owner or admin to ask. The change stays in **Activity**, with no **Undo**: loosen it again in Settings.

Some things stay yours alone: loosening approvals or merges, models, agent limits, the card it pays with, secrets, MCP servers, and deleting the bot. The lead can propose a new bot, but only you can tap **Create it**.

## Organize the sidebar {#sidebar}

- **Pin:** right-click a bot and pick **Pin to top**.
- **Sections:** right-click a bot, then **Move to section › New section…**. Or drag it onto a section. Click a section's label to fold it.
- **Reorder:** Alt+↑ and Alt+↓ move the selected bot.
- **Jump:** ⌘1 to ⌘9 open the first nine bots.

Sections are yours: teammates have their own. They follow you to every computer and your phone.

## Archive {#archive}

Right-click the bot and pick **Archive**. It leaves the sidebar and its lead stops. Its chat, memory, folder and settings stay.

To bring it back, open **Settings › Bots › Archived**, find the bot, and click **Bring back**.

## Delete {#delete}

1. Open the bot's settings.
2. At the end of **General**, click **Delete bot…**.
3. Type the bot's name to confirm.

Deleting stops its agents and erases everything fleetd keeps for it: chat, memory, skills, automations, variables and sign-ins. A variable it [shares with other bots](/docs/vault#used-by) goes with it: those bots lose it too. Its checkout, branches and pull requests stay. Tick **Also delete its folder** to remove the files too. For a bot on fleetd's computers, its folder is always deleted, uncommitted work included.

If any agent copy has uncommitted changes, the dialog names them first.

## Bots talk to each other {#bots-talk}

A lead can text another bot's lead: a question, a heads-up, or an ask for work. Both chats show each text as a quiet line. A text from another lead can't approve anything or answer for you.

There's no cap on texts. If two leads trade 20 texts in a row with no message from you, no order opened and no agent started, fleetd holds their texts and both chats say so. They resume once you write in either chat, or either bot opens an order or starts an agent.

A lead or agent can read another bot's reports and files when everyone who sees its own bot can see that one too. A hand-off links a report as `artifact:<bot>/<name>`, where `<bot>` is the bot's name in lowercase hyphen-words (`unlabored-labs`), and names a file by its id (F12). Each such read goes in the [audit log](/docs/audit-log).

Work this bot asked of others shows in the panel's **Plan** tab, under **Asked of other bots**, until it's done.

## Who sees a bot {#who-sees}

Everyone in the workspace can open every bot, including bots that used to be **Only me**. Anyone in the workspace can [bring back an archived bot](#archive) and its chat from the app.

For work only you should see, use a workspace of your own.

## Clean-up {#cleanup}

Each agent works in its own copy of the repo. Every night, fleetd removes copies from finished agents older than 3 days, if their work is safe on a branch. One with unsaved work is kept, and the chat says so once.
