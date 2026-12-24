---
title: Vault
description: Keep logins, cards, addresses and variables that agents use without ever seeing them.
---

The vault keeps the logins, cards, addresses and environment variables your agents use. Agents fill them in or get
them in their environment, but never read the values. Every use is logged.

- **Workspace vault** (Settings › Vault): logins, tokens, cards and addresses. Every bot's agents may use them.
- **Bot variables** (Settings › Bots › *your bot* › General › Environment variables): environment variables for one bot's agents, or for the other bots you
  [share them with](#used-by).

The phone app has the same lists, under Settings › Vault and a bot's Info › Vault.

## Add an item {#add}

1. Open Settings › Vault, or for a variable a bot's Vault, from its **Environment variables** on its General page.
2. Click **+** and pick a login, token, card, address or variable. A bot's Vault also takes a pasted `.env` file.
3. Fill it in and save.

- A **login** fills only on the websites you list for it. Add its [authenticator secret](#authenticator) to fill 2FA
  codes too.
- A **token** is a name and a value, with no website: an API key, or the bearer token of an
  [MCP server](/docs/mcp-servers). A custom MCP's header can use it.
- A **card** fills only at a checkout an agent is on.
- A **variable** is secret by default: masked in lists and logs. Agents get it in their shell commands at their next start.
  You can set provider keys such as `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or
  `GOOGLE_API_KEY` for the bot's own code and tests: they reach shell commands only, while agents' and the lead's own
  model calls keep using the workspace's login or key. Only names fleetd needs for itself (`FLEETD_*`, `HOME`, `PATH`,
  `USER`, `TMPDIR`, `TMP`, `TEMP`) are reserved.

Values are encrypted on your device before they're sent. Deleted items stay in **Trash** for 30 days.

## See a value {#reveal}

Values show as dots. **Show** reveals them for 30 seconds, after the device's own check: Touch ID or the Mac's password
on a Mac, Face ID, a fingerprint or the passcode on a phone, and a confirmation on other computers. The web app doesn't
show values. **Copy** copies one field and clears the clipboard a minute later.

Only an item's creator or an admin can show or change it. Everyone else's agents can still use it.

## How agents use it {#fill}

| Item | Agents use it |
|---|---|
| Login | On one of its own websites |
| Card | At a checkout, once |
| Address | At a checkout, or on a website the vault has a login for |
| Variable | In their shell commands, from their start (never as the harness's own model login) |

Agents can list what they may use, but have no way to show, change or delete an item. You aren't asked before a fill
or a payment. Only a bank check, a captcha, a passkey or a device approval is handed to you. See
[Payments & sign-ins](/docs/payments-and-sign-ins).

An agent can save a secret it holds, such as a key it made, as a new variable of its bot with `vault_store`. It
writes the value to a file only it can read; fleetd encrypts and saves it, then wipes and deletes the file, so the value
never shows in the chat or the agent's session. You aren't asked: the variable's activity names the agent that saved
it. The person it works for, or an admin, can show it. A variable that's there already is never replaced, and an
agent can't use a name that changes what later sessions run, such as `LD_PRELOAD`, `BASH_ENV` or `GIT_SSH_COMMAND`,
or where they connect or read their settings, such as `HTTPS_PROXY`, `SSL_CERT_FILE` or `PIP_INDEX_URL`. The same
names are refused when a lead sets a plain variable for its bot. You can still set any of these yourself.

A variable set for one order wins over the bot's variable of the same name, until the order closes. See
[Order variables](/docs/approvals-and-secrets#order-variables).

## Keep a secret for the orders that name it {#given-to}

Every agent of a bot gets the bot's variables. A secret only some work needs, such as a production key, can be kept
for the orders that name it instead: turn on **Only for orders that name it** where you add or edit the variable.

- **Every agent** (the default): each agent of the bot starts with it.
- **Named orders only**: no agent has it until the bot's lead names it for an order. That order's agents get it at
  their next command, and it leaves their machines when the order closes. A computer image the bot builds never
  holds it.

Each secret's row in a bot's Vault says which of the two it is, and the variable's own page says how many open orders
name it now. You aren't asked when a lead names one for an order: the variable's activity says which order and when.

A lead can name such a variable for an open order of its own bot, and can turn a variable every agent gets into one
kept for named orders. Only a person gives it to every agent again. An agent that needs one it doesn't have is told it
is kept for named orders, and says so to its lead by name. A lead that would ask you for a secret the Vault keeps this
way names it for the order instead, and you aren't asked.

A command you approve can still use such a variable: the card names the variable, the command and the computer, and
the value goes with that one run only. It isn't saved on the computer.

## Share a variable with other bots {#used-by}

A variable belongs to one bot. When other bots need the same key, set its **Used by** instead of pasting it again:

- **This bot**: only its own agents get it (the default).
- **All bots**: every bot in the workspace, including bots added later.
- **Pick bots**: only the bots you tick.

Their agents get it at their next turn. Nobody sees the value: sharing changes who receives it, not who can show it.

A bot's lead can share its own bot's variable with another bot when the work needs it (`vault_share`), never beyond
this workspace. Each share or unshare is in the variable's activity, and both bots' chats show one line with **Undo**.
When a lead would ask you for a variable another bot has already, it's told which bot has it and asks that bot's lead
to share it.

When two variables give the same name, an agent gets, in this order:

1. its order's variable,
2. its own bot's variable,
3. a variable shared with its bot; between two shared ones, the one added first.

A variable kept for the orders that name it takes its place in that order all the same: it reaches only the agents of
orders that name it, and no variable below it takes its place for the others.

A bot's Vault lists the variables shared with it beside its own, and marks one it doesn't get with **Not used here**
and the variable that wins.

## Save a login from a sign-in form {#sign-in-form}

When an agent reaches a sign-in the vault has no login for, the chat shows a secure sign-in form instead (see
[Sign in with a secure form](/docs/payments-and-sign-ins#sign-in-form)). **Pick from 1Password** imports the login
you choose into the team vault and fills the page. For a login typed by hand, **Securely save to Vault** is ticked by
default: once fleetd fills the page, it saves the login to the workspace vault for that site, as yours. The next
sign-in there fills by itself, with no form. A one-time code is never saved. To have codes filled too, add the
login's authenticator secret in the form (see below).

## Authenticator codes {#authenticator}

A login can hold the site's authenticator secret, the key an authenticator app is set up with. fleetd then makes the
site's one-time codes itself (RFC 6238, the same codes your authenticator app shows) and fills them when the site asks.
You aren't asked.

- **Add it:** in a login's **Authenticator secret** in Settings › Vault, a bot's Vault or the phone's Vault. Or in a
  sign-in form that asks for a code, under **Authenticator secret (optional)**. The form takes it instead
  of the code, and saves it to the site's login.
- **What to paste:** when you turn on two-factor sign-in, the site shows a QR code and a link, often "Can't scan it?",
  to show the setup key. Paste that key (letters and digits, spaces are fine), or the `otpauth://totp/…` link the QR
  code holds. A link's digits, period and algorithm are used as given.
- Codes fill only on the login's own sites, and each fill is listed in the login's [activity](#activity). The secret
  is encrypted like every vault value and shows only behind **Show**. It never goes to the agent's computer: the
  workspace makes the codes.
- No secret saved: the agent asks you for the code in a secure form, as before.

## Activity {#activity}

Each item lists its uses: who, what, where and whether it worked. Never the value. **All activity** shows the full
list, kept for a year.

## Import from 1Password {#import}

1. Save a 1Password service account token in Settings › Account › 1Password.
2. In Settings › Vault, click **+ › Import from 1Password…**.
3. Tick the items and click **Import**.

Values go straight from 1Password into the vault, never through the app or an agent. A lead can also suggest items to
import, as a card in its chat.

## The vault key {#key}

The vault's key is kept outside the workspace's database, so a copy of the database alone opens nothing. Owners and admins
manage it under Vault key, at the foot of Settings › Vault.

:::caution
Save the recovery code. On the workspace, `fleetd vault recovery-code` prints it, and `fleetd vault restore-key` takes it
back. Without the key file and the code, every login, card and address is lost.
:::

By default the key is a file on the workspace, `~/.fleetd/vault/root.key`. You can keep it in the system keychain or behind
a passphrase instead; see `fleetd vault --help`. After an admin leaves, click **Rotate…** to encrypt every item with a
new key.
