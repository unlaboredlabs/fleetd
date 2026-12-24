---
title: Connections
description: Connect Google, Paper, Notion, Tailscale or any MCP server, so your bots' agents can use them.
---

Connections gives your bots' agents other services to use: Google, Paper, Notion, your Tailscale network (tailnet), or any MCP server.

Open it with **Connections** at the foot of the sidebar, beside your picture.

<img src="/docs/img/connections.webp" alt="The Connections window, with Google, Notion and Claude connected" width="1408" height="905" loading="lazy" decoding="async">

- **Your bots can use** lists what is connected. What a row does depends on what it is:
  - **Google, Paper and Notion**: a switch turns it off for every bot without disconnecting it. Press the row to open
    its page: its account, **Test**, which bots have it, and **Disconnect**.
  - **A custom MCP**: the same switch. Press the row to edit its settings, with its bots under **Bots**. **Test** and
    **Disconnect** are in its menu.
  - **Tailscale**: no switch and no choice of bots. Its page shows your network and its status. Only admins can
    disconnect it.
  - **GitCafe and Origin**: the row only shows how they stand. Admins change them in
    [Settings](#git-hosts), and **Fix** on the row takes them there when something is wrong.

  A row waiting for a sign-in has no switch until someone signs in.
- **Can message your bots** lists the [apps and agents](#agent-connector) that send your bots work, on fleetd cloud.
- **Add**, beside the title, opens everything you can connect. With nothing connected yet, that is the window itself.

Once the list is long it has a search field, for what is connected and what you can add: type the first letters of a
name or an account.

A row says so when something is wrong, with a button that fixes it. One that works says nothing.

A connection belongs to the whole team. Connect it once, and every bot's lead and agents can use it. To limit Google,
Paper or Notion, pick **Choose bots** in its row's menu. For a custom MCP, pick **Edit**, then its **Bots**. The row
then shows the faces of the bots that have it.

If the service signs in, the person who connected it or an admin can choose its bots and turn it on or off. For any
other custom MCP, only owners and admins can.

## Connect Google {#google}

Gmail, Calendar, Drive, Docs and Sheets, for one account or [several](/docs/google#accounts). See [Google](/docs/google).

## Connect Paper {#paper}

Paper (paper.design) is a design canvas. Agents can read and edit Paper files: artboards, text, styles, exports.

1. In Connections, press **Add**, then **Paper**.
2. Sign in on Paper's page and allow fleetd.
3. Paper is now under **Your bots can use**. **Test** in its menu checks that it works.

Open the file in Paper's own app to watch an agent's edits live. Paper's free plan allows about 100 tool calls a week.

## Connect Notion {#notion}

1. In Connections, press **Add**, then **Notion**.
2. On Notion's page, pick the workspace and pages to share, and allow fleetd.
3. Notion is now under **Your bots can use**.

## Connect more than one account {#accounts}

You can connect Paper or Notion with more than one account, for example a personal and a work Notion.

1. Press **Add**, then the service again. Or press **Add another account** in its row's menu.
2. Keep the name it suggests (`notion-2`) or type your own (`notion-work`). Agents see its tools as
   `mcp__notion-work__…`.
3. On the service's page, switch to the other account and allow fleetd.

Each account gets its own row. Each one signs in, has its own bots and is disconnected separately. Disconnecting one
leaves the others connected.

Paper, Notion and many other services only send you back to an https address. See
[Self-hosted workspaces without https](#return-page).

## Connect Tailscale {#tailscale}

**Tailscale** lets agents reach servers on your tailnet, such as a private MCP server. An admin connects it with
**Add**, then **Tailscale**. See [Servers on your tailnet](/docs/mcp-servers#tailnet).

## Connect any other server {#custom}

Press **Add**, then **Custom MCP**, and enter a URL or a command. See [Custom MCP servers](/docs/mcp-servers).

## Sign in with your account {#sign-in}

Many hosted MCP servers take no key: you sign in on the service's own page instead.

1. Press **Add**, then a named service, or **Add and test** on a custom server that asks to sign in.
2. Sign in on the service's page and allow fleetd.
3. The service sends you back. fleetd tests the server, and the lead says once that it's connected.

The sign-in is the team's: one person signs in, and every bot can use it. The person who connected it, or an admin,
can disconnect it.

If a service doesn't let fleetd register itself, the dialog asks for an OAuth app of your own. Create one in the
service's developer settings, allow the **Redirect URL** the dialog shows, and enter its client ID and secret.

fleetd renews sign-ins by itself. Agents never hold the token. If the service ends the sign-in, the row says so, and
each bot's chat says so once. Press **Sign in** on the row to sign in again.

### Self-hosted workspaces without https {#return-page}

A self-hosted workspace on a plain http address (a tailnet or home network address) signs in through fleetd's return
page, at an address of its own there: `https://accounts.fleetd.dev/oauth/return/` followed by the workspace's address,
encoded. The service sends your browser there, and the page sends it straight on to that workspace's address and to no
other. Your browser makes that last step, so fleetd never reaches your workspace. The page gets the one-time sign-in
code and nothing else. It keeps nothing and logs nothing. The code is useless without a key that only your workspace
holds.

An OAuth app of your own that you made while the redirect URL was the page's address alone needs the new one. The next
time you sign in, the dialog shows it: put it in the app at the service in place of the old one and press
**Continue**. Your client ID and secret stay as they are, and the connection keeps running until then. The dialog asks
the same when your workspace's address changes or the return page is switched off, with the address sign-ins come back
to then.

It's on by default. An admin can turn it off in **Settings › Workspace › Connections**, under **When a service asks you
to sign in**, with the switch on **Come back through fleetd.dev**. While the page can't be reached, sign-ins come back
to the workspace's own address, as they did before. You can also give the workspace an https address, which signs in
directly. With Tailscale running on the workspace's computer, press **Give the workspace an https address** in that
row's menu. It runs Tailscale Serve for the workspace on https port 443, or 8443 when another site already uses 443. Or run it yourself, with the port your workspace listens on:

```sh
tailscale serve --bg --https=8443 4790
```

A workspace with an https address never uses the return page.

## What agents may do without asking {#policy}

The workspace decides each tool call, not the lead. What asks depends on the bot's
[Ask me before it acts](/docs/approvals-and-secrets#modes) setting. New bots start at **Never**.

On **Every send** and **When unsure** a Claude Code settings file in the bot's folder, such as
`.claude/settings.local.json`, can't allow a connection's tool past the question: the lead is asked for every tool of
its connections first, and fleetd answers the ones that don't ask at once. A Codex settings file, such as
`.codex/config.toml`, can't approve one past the question either.

### Paper, Notion and Custom MCP servers {#policy-custom}

fleetd knows these servers' tools only by name. A tool asks when the verb in its name says it sends, shares, deletes
or spends, such as `send_message`, `message_user`, `share_document`, `delete_contact`, `buy_ticket` or
`create_payment`.

| Ask me before it acts | A tool named for a send, share, delete or spend | Every other tool |
|---|---|---|
| Never | Runs without asking. | Runs without asking. |
| When unsure | A separate model checks it, and asks you when unsure. Spending always asks you. | Runs without asking. |
| Every send | Waits for you. | Runs without asking. |

- Every other tool means reads (`get_message`, `list_pages`), plain writes (`update_contact`, `create_page`) and any
  name that says none of the four.
- A thing the name only mentions doesn't count: `message_history`, `list_payments`, `create_ticket`,
  `create_payment_link` and `update_email_template` run without asking.
- fleetd judges the name and nothing else: a tool whose name doesn't plainly say one of the four runs without
  asking, whatever it does.
- Spending (pay, buy, book, subscribe) shows a card marked **Costs money** that only you can answer.
- A call that asks is refused when what it sends looks like a password or key, or is too large to show on a card.
- On **Never** fleetd checks none of these servers' calls: nothing asks and nothing is refused, including what
  [every mode refuses](/docs/approvals-and-secrets#floors) elsewhere.

A change of the setting holds from the lead's next turn at the latest.

Writers and reviewers get these servers too. On **Every send** and **When unsure** they can't send, share, delete or spend
through one: fleetd refuses the call and the agent hands it to the bot's lead, which asks you as above. Every other
tool runs for them without asking. On **Never** they use every tool without asking. A change of the setting reaches an
agent at its next start.

### Google and your own Claude Code servers {#policy-other}

MCP servers from your own Claude Code setup follow stricter rules:

- **Reads** run without asking: tools whose names only read, such as `get_page` or `list_events`. A read whose input
  holds a link goes by the setting instead.
- **Writes, sends, deletes and shares** follow the setting. At **Never** none of them asks.
- **Spending** (pay, buy, book, subscribe) always asks you, marked **Costs money**, in every setting.
- **Refused in every setting**: moving money between accounts, trading, creating accounts in your name, or sending
  something that looks like a password or key. These are refused even if you'd approve.

Google saves drafts and edits documents without asking: see [what bots can do in Google](/docs/google#tools).

## Approval cards {#card}

When a call asks, the bot's chat shows a card:

- what kind of act it is, and who asks;
- the tool's whole input, exactly as it will run;
- buttons that name the act: **Send it** and **Don't send**, **Delete it**, **Pay**.

A delete or a payment asks once more before it runs. A card the checker blocked offers **Approve anyway** and
**Keep it blocked**.

## Apps and agents that message your bots {#agent-connector}

On fleetd cloud, **Can message your bots** goes the other way round: Claude, ChatGPT, Grok or your own agent sends work
to your bots. See [Agent connector](/docs/agent-connector).

## Disconnect {#disconnect}

Press **Disconnect** in a row's menu or on its page. Agents lose it from their next message, and its key is erased
from every machine. A signed-in service is signed out at the service too, where it allows that.

To cut access off completely, also revoke the key where you created it.

## Git hosts {#git-hosts}

Where your repos live is set up apart from these, in **Settings › Workspace › Connections**: [GitHub](/docs/github),
[GitCafe](/docs/gitcafe) and [Origin](/docs/origin).

## Where credentials are kept {#credentials}

- **Keys**: encrypted for each machine. Only the machine that runs the agent can read them.
- **Sign-ins**: stored encrypted by the workspace, which renews them. Agents reach the service through fleetd, never with the token
  itself.
- **Chats, transcripts and memory**: never. A call that holds something like a key is refused.
