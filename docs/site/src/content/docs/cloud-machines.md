---
title: fleetd's computers
description: Where agents run on fleetd cloud, and how a workspace picks its own machines, fleetd's computers, or both.
---

This page is for fleetd cloud workspaces choosing where their agents run.

Agents run in one of two places:

- **Your own machines**, directly, with nothing in between. Any workspace can use them: [add a machine](/docs/machines#app).
- **fleetd's computers**, in the cloud. Only fleetd cloud workspaces can use them, paid with a plan or credits
  ([Billing](/docs/billing)).

A workspace you run yourself uses your own machines only.

## Pick where agents run {#pick}

1. Open **Settings › Workspace › Machines**.
2. Under **What runs where**, set **Linux machine**:
   - **Your machines**: agents run only on your machines.
   - **Your machines first, then fleetd's computers**: fleetd's computers take agents only once your machines are at
     their agent limit.
   - **fleetd's computers only**.

A cloud workspace with no machine of its own runs everything on fleetd's computers, so there's nothing to pick. Only
Apple's screens and builds need [a Mac of your own](#mac). Add repos by URL or `owner/repo`: a folder needs your own machine.

Your own machines connect out to the cloud workspace, as they would to a self-hosted one, so they need no open port. **Add machine** works
the same.

## Keep one bot on its own machine

For a bot on one of your machines, an admin can open **Settings › Bots › the bot › General** and turn on
**Use only this bot's machine** under **Models & limits**. Its writers, reviewers and screen checks wait for a
slot on that machine instead of running on fleetd's computers. The lead can use machine tools only there too.
The switch is off by default. Turn it off to use the previous placement settings again.

## Macs {#mac}

fleetd's computers don't run Macs. To run iOS builds and simulators, add a Mac of your own as
[the agents' Mac](/docs/agents-mac).

## See what runs there {#see}

On a cloud workspace, **Settings › Workspace › Machines** has a **fleetd's computers** group:

- Each bot that runs there, its computer awake or asleep, and its agents at work.
- How many agents run at once, of what your plan allows.
- This period's computer time against what your plan includes. Click it to open Billing.

The lead picks each agent's computer when it starts the agent: 2 CPU and 4 GB by default, 4 CPU and 8 GB for
builds and tests, or 8 CPU and 16 GB for heavier work. Open the agent in **Agents** to see the size it ran on.
This choice doesn't affect your own machines.
