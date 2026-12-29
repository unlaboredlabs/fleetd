---
title: People
description: Invite teammates, give them a role, and choose which Claude account their work runs on.
---

Everyone on a workspace has a name, a role and their own devices. What each person does is recorded under their name.

## Invite someone {#invite}

1. Open **Settings › Workspace › People**.
2. Under **Invite someone**, enter their name and pick a role.
3. Copy the link and send it to them.

The link opens the fleetd app, which says who invited them, to what and as what, with one button: **Join**. It works
once, within 7 days.

From a terminal on the workspace machine:

```sh
fleetd invite --name Alice              # a member
fleetd invite --name Bob --role admin
```

This prints the link, plus a code and address they can type in instead.

## Roles {#roles}

| Role | Can |
|---|---|
| Member | Work in every bot: chat, start work, approve, enter secrets, run an automation now |
| Admin | All that, plus change a bot's safety settings, delete a bot, invite people, change roles and change workspace settings |
| Owner | All that, plus manage other owners |

Every bot is open to everyone on the workspace. In the **Workspace** settings a member finds **People**, to read only:
everyone's name and role, and their own spending. Only they and the owners and admins see that spending. The other
Workspace pages are for owners and admins.

### A bot's safety settings {#bot-safety}

Only owners and admins change these, in the apps, from a terminal or through a lead:

- **Ask me before it acts**: how its risky actions are approved.
- **Who merges** and **How it merges**, with the merge rules.
- **Agents at once**.
- **Payments**: the card it pays with.
- **Automations and watchers**: making, editing, pausing or deleting one.
- **Delete bot**.

A member sees each one as it is set, with "Only admins can change this." The workspace refuses a member's change too. A lead asked by a member to change one of these says it can't.

When an admin deletes a bot, everyone else who wrote in its chat or started its work is told who deleted it. A chat
that is open says who archived or deleted the bot, where the message field was.

A workspace on fleetd cloud holds up to 50 people. For more, write to support@fleetd.dev. A workspace you run yourself
has no limit.

## Manage people {#manage}

In **Settings › Workspace › People**, each person's row has their role, devices and Claude account. Change a role or remove someone from there.

Removing someone signs out every device of theirs at once, and their app says they're no longer in the workspace. It
also ends the open invites they made: someone they invited who hasn't joined yet needs a new invite. Changing a role
ends no invite. What they did keeps their name, and their bots stay. A workspace keeps an owner who can get in: the only
one can't leave, be removed or give up the role, and another owner counts once they have joined, while a device of theirs
is signed in.

From a terminal on the workspace machine, or on any computer after `fleetd login`:

```sh
fleetd people                              # list
fleetd people role <personId> admin        # change a role
fleetd people remove <personId>            # remove
```

## Sign-in on fleetd cloud {#sign-in}

On a fleetd cloud workspace, owners and admins open **Settings › Workspace › People › Sign-in**:

- **Sign-in method**: any method (Google, GitHub, Apple or an emailed code), or **Google only**. With Google only, admins
  and members signing in another way are refused for this workspace.
- **Email domains**: **Add domain** (then **Manage domains**) opens a page to add your company's domain and verify it
  with a DNS record.
- **People with @yourdomain join automatically**: once a domain is verified, anyone signing in with an email there
  joins as a member, with no invite. Off by default.
- **Company sign-in**: connect Okta, Microsoft Entra or another SAML or OIDC provider, and require it if you like. We
  switch it on for a workspace when you ask: see [Company sign-in](/docs/company-sign-in).

Owners are let in however they sign in, so nobody gets locked out. A change applies from each person's next
sign-in; anyone already signed in stays signed in, unless you require your company's sign-in. A workspace you run yourself has no Sign-in page: who joins is who
you invite.

## Your name and devices {#you}

- **Change your name:** Settings › Account › **Name**.
- **Sign out a lost device:** Settings › Account › **Your devices**, then **Sign out** on its row.

## Claude accounts {#claude}

A person's work runs on their own Claude plan first. When the plan hits its limit, it moves to the workspace's API key,
if members may use it. Both are connected in **Settings › AI & models**.

### Connect your subscription {#subscription}

1. Open **Settings › AI & models** and press **Sign in** on the Claude row.
2. Open the page it shows, sign in with the Claude account you want your work to use, and paste the code that page
   shows back into the row.

One of the workspace's machines, or one of fleetd's computers, makes the sign-in, and fleetd brings it wherever your agents run. To
sign in with another account, use **Sign in with another account** in the row's **⋯** menu.

If the sign-in fails (a machine's fleetd too old for it, say), the row offers **Sign in with Claude Code instead**: run
`claude setup-token` on any computer with Claude Code, sign in, and paste the code it prints.

### The workspace's API key {#workspace-key}

Owners and admins add it in **Settings › AI & models**: **Use an API key** on the Claude row (in its **⋯** menu once you're signed in). It can point at another API address of yours (a custom endpoint).

**Members can use workspace keys** is on by default. It is in the row's **⋯** menu and covers every company's key. Turn it off to make each member connect their own plan.

### Whose account runs what {#who-pays}

What you ask for, in a bot's chat or from its agents, runs on:

1. **Your own sign-in**, when you have one.
2. **The workspace's API key**, without one or once your plan hits its limit. A member needs **Members can use workspace
   keys** on.

With neither, your work waits, and **Settings › AI & models** says so. The top of that page always says what your work
runs on.

- **Work nobody asked for**, such as an automation's, runs on the workspace's API key, or else the owner's sign-in.
- **One person's sign-in never runs anyone else's work.**
- **On a workspace you run yourself**, a machine's own Claude or Google sign-in runs the owner's work and work nobody
  asked for, when there is nothing else.
- **On fleetd cloud**, the workspace's plan and credits pay for fleetd's computers, never for a model.

The same goes for every company in **AI & models**. A model from an endpoint you added runs on that endpoint's key for
everyone.

A change applies to agents started after it. See [Security](/docs/security#claude) for how keys are kept.

## Who did what {#attribution}

Chat messages, approvals, secrets, decisions and checklist ticks each show who did them. With more than one person on the workspace, the lead knows who is writing and answers them by name.

An approval says who it waits on, "Waiting on Max". Anyone who could answer it before still can. Once answered it says "Approved by Ada" or "Denied by Ada", and that line stays in the chat. The apps tell you when a request of your own is done, not a teammate's.

Owners and admins see the workspace's changes in one place, by name, in the [audit log](/docs/audit-log).

Whoever runs the workspace's machine can read its database. fleetd records who did what; it hides nothing from them.
