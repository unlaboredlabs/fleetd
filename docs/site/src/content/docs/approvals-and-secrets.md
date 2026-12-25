---
title: Approvals and secrets
description: Choose what the lead asks before it acts, approve commands, and give it keys safely.
---

The lead does most things without asking. This page covers what it does ask: approvals for actions that reach outside, and secrets it needs from you.

Both show as cards in the bot's chat. Only you can answer them: no agent can approve itself.

## Approval modes {#modes}

Each bot has an approval mode, under **Settings › Bots** › *your bot* › Rules & access › **Ask me before it acts**. It decides what happens when the lead wants to:

- send, reply, share or invite through a [connection](/docs/connections);
- open a site for the first time;
- click a final Confirm or Submit on a site.

| Ask me before it acts | What happens |
|---|---|
| Never | Nothing asks. A new bot starts here. |
| When unsure | A separate model checks each action. What you asked for runs; it asks you when unsure, and blocks what looks like an attack. |
| Every send | Every such action waits for you. |

Hover the row to see what each answer does. This is about the lead: the agents it starts open sites without asking, in
every mode, and shell commands never ask. A browser command of the lead's that opens a site counts as opening it, even inside a longer
command: the card names the site once, and **Allow this site** lets the lead open it from then on. **Ran without asking**, in **Settings › Administration › Audit log**, lists every action of a bot that ran without a card.

The lead can make the mode stricter when you ask in the chat ("ask me before every send"), never looser. See [Ask the lead to change it](/docs/bots#lead-changes).

## What every mode refuses {#floors}

Whatever the mode:

- No moving money, trading or placing orders outside a [purchase](/docs/payments-and-sign-ins#purchases).
- No passwords, keys or tokens sent out. A shell command may name one, as `export API_KEY=$(cat key.txt)` does; it is
  refused only when it holds a real key or token.
- No commands that would wipe the machine, such as `rm -rf ~`.

A purchase with a card from the vault fills at the checkout without asking. Paying through a connected app or a
payment command always asks you first.

## Approve an action {#approve}

A card shows what the action is about: the message, its recipients, the site, or what a command is for. Words in
quotation marks are the bot's own. What a yes leads to stands beside them, such as **Can't be undone**, **Costs money**
or **Sends**.

<img src="/docs/img/chat-command.webp" alt="A card in the chat that asks to run a command" width="1408" height="905" loading="lazy" decoding="async">

1. Read the card. Click **Show command** for the whole command, exactly as it will run. Opening it approves nothing.
2. Click **Approve** or **Deny**. With the card focused, Enter approves and Esc denies.
3. An action that can't be undone asks once more: click **Yes, run it**.

The card then says how it went, such as "Approved, ran in 12s". Next time you open the chat it's one line: click it to
see the output.

A card blocked by the checker has **Approve anyway**, which allows that exact action once.

### Hidden characters {#hidden}

Some invisible characters can make text read differently from what runs. A card shows each one as a mark like ⟨U+202E⟩ and says **Contains hidden characters**. Approve still runs the exact text.

## How the checker decides {#checker}

The checker is a fresh model with no tools. It sees the action and where each part came from, plus your recent messages. It never sees the mail or pages the lead read, so text in them can't talk it round.

It always asks you when:

- a recipient or site came only from something the lead read, not from you;
- a link carries data, such as an email address or a code;
- a share is public, or goes to more than 10 people.

If the checker fails or times out, you get the card.

## Sites {#sites}

A link you write in the chat is allowed as you send it. A site the lead finds itself goes through the mode the first time; once approved, it's allowed from then on.

## Automations you set up {#automations}

An [automation](/docs/automations) you wrote counts as your go-ahead for what its prompt names. A weekly "email the report to Dana" sends without a card each week.

An automation the lead wrote counts only after you approve its **Let it run on its own** card.

## Give a secret {#secrets}

When the lead needs an API key or a password, a card asks for it.

<img src="/docs/img/chat-secret.webp" alt="A secret card in the chat" width="1408" height="905" loading="lazy" decoding="async">

1. Paste the value into the card's field, on the desktop, the web app or your phone. Its characters stay hidden.
2. Click **Save secret**.

The value is encrypted on your device and saved in the bot's [Vault](/docs/vault). It never enters the chat, and the lead sees only that it's set.

Don't want to give it? Click **Skip**. The card closes for good, nothing is sent, and the lead is told not to ask again.

For a key every agent should have, add it to the bot's Vault yourself.

### A secret for one piece of work {#order-variables}

An agent can ask for a variable it needs. The bot doesn't close that work while its card waits for you, and if the work ends some other way, the card goes too. The value reaches only those agents and is deleted from their machine when the work ends. The agents already running get it at their next command, in every repo of the bot they work in, and it shows in their variable list.

You enter a secret once. fleetd keeps it encrypted in the bot's [Vault](/docs/vault), so when later work of the same bot asks for the same secret, those agents get it and you aren't asked again. It's listed there under the work it was last given to. Once that work has ended it can't be changed there. Delete it there and you're asked again the next time; it stays in the trash for 30 days, like any item, and you can restore it until you've entered a new value in its place. Another bot is always asked, or its variable is [shared](/docs/vault#used-by).

## Secrets stay hidden {#masking}

If an agent prints a secret, fleetd replaces it with `***NAME***` before the output leaves the machine. This covers command output, the agent's replies, its messages to the workspace, its result, its screens' recordings and Claude's own copy of the conversation.

A secret of several lines, like a private key, is caught line by line too, and so is any piece of 16 characters or more cut from it, as `env | cut -c1-40` would print. A shorter piece, or the key in an encoding fleetd doesn't know, can slip through, so keep secrets out of output where you can. The agent itself still sees what its command printed.

## Block tools for a bot {#tool-rules}

To forbid a tool for every agent of a bot, add a rule to `.fleetd/policy.yaml` in its repo:

```yaml
tools:
  deny: ["Bash(git push:*)"]
```

See [Config and files](/docs/config-and-files#policy).
