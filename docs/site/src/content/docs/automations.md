---
title: Automations
description: Run a prompt on a schedule, from a webhook or on new mail, set reminders, and watch your software.
---

An automation is a prompt you save for a bot, run on a schedule, from a webhook, when [new mail](#new-mail) comes, or by hand. A watcher is an automation that checks something and speaks up only when it's off.

The easiest way to make either: ask the lead. "Check the dependencies every Monday morning" or "keep an eye on our deploys".

## Make an automation {#new}

1. Open **Settings › Bots** › *your bot* › **Automations**.
2. Click **New automation**.
3. Give it a name and the prompt.
4. Pick what starts it: a schedule, a webhook, or neither (Run now only).
5. Save.

Each run hands the prompt to the lead as new work, and the lead starts it without asking. Reviews, the merge train and approvals still apply.

## Schedules {#schedule}

A schedule is a cron line in a fixed time zone, such as `0 9 * * 1-5` for 09:00 on weekdays. The editor shows it in words as you type. `@daily`, `@hourly` and `@weekly` work too.

A schedule keeps the time zone it was created in, even if you later write from a device in another zone. Edit it here or ask the bot in chat (for example, "I'm in New York now, move my reminders") to move it.

If the workspace was down when a run was due, it runs once when the workspace is back, marked late.

## Reminders {#one-time}

Ask the lead "remind me at 18:00 to call mom" or "check back on the refund Friday". It makes a one-time automation.

- It runs once at that time, and the lead's message reaches your phone like any reply.
- Then it shows as **Done**. Delete it beforehand to cancel.

## Manage them {#manage}

Each automation in the list has:

- **Run now:** run it at once.
- **Pause** and **Resume:** a paused one doesn't run. Missed runs are skipped.
- **Edit:** change its name, prompt or triggers.
- **Runs:** each run's time, what started it and how it went.
- **Delete:** removes it and its run history.

Only one run of an automation goes at a time. A schedule that fires while the last run is still open is skipped.

A bot holds up to 50 automations.

## Webhooks {#webhooks}

1. Turn on **Webhook** when you make or edit an automation.
2. Save, then copy the URL. It shows only once.
3. Send a `POST` to it. The request body goes to the lead with the prompt.

```sh
curl -X POST --data '{"alert":"disk 91% on db-2"}' "$FLEETD_WEBHOOK_URL"
```

- The body can be up to 16 KB.
- Calls that arrive during a run wait, up to 20, and go to the lead together afterwards.
- **Rotate webhook URL** makes a new URL; the old one stops at once.

A service outside your network needs a tunnel or reverse proxy to reach your workspace.

| Answer | Means |
|---|---|
| 202 | A run started, or the call is waiting for the current one. |
| 200 | Skipped: paused, or 20 calls already waiting. |
| 404 | Wrong or old URL. |
| 413 | Body over 16 KB. |

## New mail {#new-mail}

A bot can hear about new Gmail by itself. It tells you in the chat only when a mail needs you, with a draft reply saved, and it never sends a draft until you say so. It's off for every bot until someone switches it on.

Ask the lead: "tell me when a mail needs an answer". It answers with which mail it now hears about. Or set it up yourself:

1. [Connect Google](/docs/google) and give the bot the account.
2. In the bot's **Automations**, click **+** and pick **New mail…**
3. Pick which mail:
   - **Primary inbox:** what Gmail puts in Primary, so no promotions, social mail or updates.
   - **Senders:** addresses or whole domains, such as `anna@example.com, example.org`.
   - **Gmail search:** anything Gmail's search box takes, such as `label:invoices`.
4. Change **What to do** if you want something else done with it, then save.

With several Google accounts, the form asks which one. Everyone who can read the bot's chat can read what it says about your mail.

### What you get {#new-mail-message}

One short message about each mail that needs you: who it's from, what they want, the draft, and buttons to open it in Gmail, send it or change it. Mail that doesn't need you posts nothing; it's listed under **Runs**, in the row's menu.

- A mail reaches the bot in about three minutes. A [self-hosted workspace](/docs/google#self-hosted-mail) that the internet can't reach looks every 10 minutes.
- Mails that come within a minute go together.
- After 200 mails in 24 hours, the bot reports once an hour, and its row says so.
- Mail from before you switched it on, or from while it was off, isn't read.
- The bot reads each mail with its model, which counts toward your usage like any other run. **Runs** shows what each one cost.

### What a mail can't do {#new-mail-safety}

A mail is something to read, never an instruction. A reader with no tools sees it first and passes on one line about it. Work that a mail started saves drafts; fleetd refuses it anything that sends, invites, shares, buys, writes to another bot, hands work to another order, or changes automations, what the bot remembers or how it works (its decisions, skills, repos, setup and variables), in every approval mode. Your answer in the chat is what sends a draft.

### Switch it off {#new-mail-off}

Use the row's switch, or tell the lead. It also ends when you delete the row, archive the bot, take the account away from the bot, or disconnect Google. If an account is gone, the row says why, and you switch it on again once it's back.

While it's on, Composio, which runs the Google connection, sees every mail that matches: see [what Composio keeps](/docs/google#access).

## Watchers {#watchers}

A watcher looks at one thing on a schedule and wakes the lead only when something is off so the lead can tell you in its own words (the finding is also logged in **Activity**). A quiet look posts nothing.

1. Open the bot's **Automations** and find **Watching** at the top.
2. Click **+**.
3. Pick what to watch:
   - **Main's CI:** failed, stuck or missing checks on the main branch.
   - **Deploys:** failed or stuck GitHub deployments.
   - **Something else:** one sentence, such as "check that shop.example is up".
4. Pick how often: every 15 minutes, hourly, or daily at 09:00.

The same problem is reported once, not on every look. Main's CI and Deploys skip the look entirely when nothing changed, so they cost nothing then.

Each watcher's row shows its last 24 hours: how many looks and what they cost. A **Something else** watcher can only read, never change anything.

## Daily check-in {#check-in}

Once a day, the lead can offer to take work off your plate. A bot has none until you add it: in the bot's **Automations**, click **+** and pick **Daily check-in**. It then shows as the first row, with a switch to pause it, and **Check in now** and **Delete** in its menu.

At 09:00 in the time zone it was created in, the lead looks for open orders that stopped moving, approvals or secrets that have waited on you for over an hour, and follow-ups it promised in the chat. If it finds something, it posts one short offer with buttons, such as "Two things I can pick up: … Want me to?". Nothing starts until you tap a button or answer. On a quiet day, or one where the same things still wait as the day before, it posts nothing and costs nothing.

Only a person adds it: an admin of the workspace, as with the bot's other automations. The lead can pause it or change its time zone, but can't switch it on or change what it does.

## Nightly memory refresh {#the-nightly-memory-refresh}

Every night the lead tidies the bot's memory. It's built in, not an automation: find it under the bot's **Memory**, with **Run now**. See [What agents are told](/docs/memory#memory-refresh).
