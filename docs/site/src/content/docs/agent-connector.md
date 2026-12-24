---
title: Agent connector
description: Let Claude, ChatGPT, Grok or your own agent send work to your bots on fleetd cloud and hear back.
---

The Agent connector lets an app or agent outside fleetd send work to your bots and hear back: Claude, ChatGPT, Grok,
Claude Code, Grok Bot, Hermes or a script of your own. It's on fleetd cloud only; a workspace you run yourself has none
of it (connect Claude Code to one as in [MCP clients](/docs/mcp-clients)).

Open **Connections** at the foot of the sidebar. **Can message your bots** has a row for each app or key connected. To
connect another, press **Add**, then **Claude or ChatGPT** or **Your own agent**. On the phone it's in **Settings**,
as **Agent connector**.

## The address {#address}

Each workspace has one address, shown with **Copy** when you connect an app or an agent:

```text
https://<team>.fleetd.dev/mcp
```

`<team>` is your workspace's name on fleetd cloud.

## Connect Claude, ChatGPT or Grok {#apps}

Add the address as a custom connector, then sign in to fleetd when the app asks:

| App     | Where                                                        |
| ------- | ------------------------------------------------------------ |
| Claude  | Customize › Connectors › Add custom connector                |
| ChatGPT | Plugins › Add › Add custom MCP server                        |
| Grok    | grok.com/connectors › New Connector › Custom                 |

On fleetd's sign-in page, pick the workspace and the bots it may reach (every bot is ticked), then **Can send work** or
**Read only**, then **Allow**. The app shows as a row, named after it.

## Connect Claude Code {#claude-code}

```sh
claude mcp add --transport http fleetd https://<team>.fleetd.dev/mcp
```

Then run `/mcp` in Claude Code and sign in. To use a key instead, press **Make a key** (below): it shows the command with
the key in it.

## Your own agent or a script {#key}

Press **Add**, then **Your own agent**:

- **Copy setup prompt** makes a key and copies a prompt with it. Paste the prompt into the agent (Grok Bot, Hermes, your
  own): it adds fleetd's address with the key, sets its webhook and checks the signatures itself.
- **Make a key** asks for a name and shows the key once. Send it as `Authorization: Bearer <key>`.

A key or prompt shows only in the box that made it. Lost it? Disconnect its row and make another.

Only owners and admins make keys and change rows. Members see the list and the address.

## What a connection can do {#tools}

It sees these tools, and only for the bots it was given:

- `list_bots`: the bots it can reach and how each is doing.
- `send_to_bot`: writes in a bot's chat, as "An agent (*its name*) writes in your chat". Answers with a handle.
- `check_on`: how the work for a handle, or a bot, is going, and the lead's reply.
- `answer_bot`: answers a question the lead asked that connection.
- `set_webhook`: sets the address fleetd posts to (below).

With **Read only**, `send_to_bot` and `answer_bot` are refused.

The lead reads what it writes as an agent's words, never yours. A connection can't approve anything, give or read
secrets, stop work now, or answer a question meant for you: it gets a link to open fleetd instead. Bots that trade
many messages with nobody in between are held, as between bots.

## Change or disconnect {#rows}

Each row shows its name, **Read only** when it is, the bots it reaches when that isn't every bot, and when it was last
used. If its webhook fails or was stopped, the row shows a quiet note with **Details** — the connection can still
message your bots and read replies by asking. Press a row (or **Details**) to open its page:

- **Bots**: tick the bots it may reach. **Every bot** takes new ones too.
- **Access**: **Can send work** or **Read only**.
- **Webhook**: its address, **Test**, **Remove**.
- **Disconnect**: ends it at once, with its key or sign-in.

The row's **…** menu goes to the same places.

## Webhook {#webhook}

fleetd posts to the connection's webhook when:

- a bot's lead replies to work it sent,
- an order opened for that work is done or stopped,
- the bot waits on you.

Each event holds ids, a headline and links, never chat text or secrets. Set the address on its page or with
`set_webhook`. It must be https and public; private, loopback and link-local addresses are refused, when set and at each
send.

The signing secret shows once, when an address is set. Events are signed with
[Standard Webhooks](https://www.standardwebhooks.com): check the `webhook-id`, `webhook-timestamp` and
`webhook-signature` headers with its library and the secret.

A failed send is tried again after 5 seconds, 5 minutes, 30 minutes, 2 hours, 5 hours and 10 hours. While deliveries
fail, the connection still works in the other direction — fleetd tells the app what its receiver answered on its next
tool call so it can repair its webhook itself, and the app's page shows the receiver's answer beside what to do. A
receiver that answers `410 Gone` stops the webhook; the row and page say so, and setting the same address again starts
it. **Test** sends a sample event and shows the answer.
