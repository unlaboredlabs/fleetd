---
title: Flags and variables
description: Start Claude Code, Codex and the other coding tools with command-line flags and environment variables of your own.
---

fleetd starts a coding tool for every lead, agent and reviewer: Claude Code, Codex, Antigravity, Grok Build or OpenCode.
An owner or admin can give each one command-line flags and environment variables of the workspace's own, such as a
proxy's address or a setting the tool has and fleetd doesn't show.

They hold for every bot in the workspace, on every machine.

## Set them {#set}

In the desktop or web app:

1. Open **Settings › AI & models › Flags and variables** and pick the tool.
2. Type its **Flags** as you would in a terminal, such as `--name value`. Quotes work as in a shell; `$NAME` and
   commands aren't filled in.
3. Press the plus beside **Variables** for each variable, and type its name and value.
4. Press **Test and save**. fleetd starts the tool with them once, on one of your machines, without asking a model
   anything. If the tool doesn't start, you see what it said, and nothing is saved.

Each lead and agent uses them from its next start. Work under way goes on as it is.

A value is encrypted to your machines and never shown again: to change it, type a new one. Everyone in the workspace can
read the flags and the variables' names, so put a secret in a variable, never in a flag.

## What fleetd keeps for itself {#refused}

You can type any flag the tool has, except those fleetd starts it with. The page says which one and why as you type:

- the model and reasoning level, which you pick in [AI & models](/docs/models);
- the conversation it resumes, its instructions, its settings and its home folder;
- what it may do without asking, and the folders it works in;
- its connections, which are in [Connections](/docs/connections);
- the tool's own agents and background work, which you couldn't see or stop from fleetd.

Variables are refused for the same reasons, and so are:

- keys, sign-ins and addresses of the model companies, so work is always paid by the account you chose;
- those that run code or loosen checks as a program starts, such as `LD_PRELOAD` and `NODE_OPTIONS`;
- `PATH`, `HOME` and others fleetd sets itself.

## When a tool stops taking one {#left-out}

fleetd starts a tool with your flags and variables again on each machine before their first use there, and after every
update of the tool. One it no longer takes is left out, and the bot goes on without it. The bot's chat says so once, and
the tool's page in Settings names the machine and what was left out until you change it or the tool takes it again.

## Limits {#limits}

- The test shows that the tool starts, not that a value is right. A wrong proxy address still starts, and the first
  request to a model fails instead. Remove the variable to undo it.
- What runs inside the tool can read a variable, as any program can. fleetd hides a secret value in chats and
  transcripts, and from the model: one whose name says so (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `HEADERS` and the like),
  or that looks like a key or an address with a password in it. An ordinary value such as `us-east-1` is left as it is,
  so the agent can read the code it works on. Give a secret a name that says it is one.
- A tool takes up to 20 flags and 30 variables. A value is one line of at most 4 KB.
- They are the same for every bot. For a variable only one bot's commands need, use its [Vault](/docs/vault).
- The phone shows what is set and what was left out. Changing it stays on desktop and web.
