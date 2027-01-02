---
title: Billing
description: Plans, credits and computer time for fleetd's computers on fleetd cloud, the spend cap and its warnings, and spend limits per person or bot.
---

On fleetd cloud, you pay only for agents that run on fleetd's computers. Agents on your own machines are free, and a
workspace you run yourself has no billing at all.

## Where {#where}

Owners and admins open **Settings › Administration › Billing** in the desktop or web app. On a phone, use the web app
to manage billing. The Billing page shows:

- **Plan**: your plan, with **Pick a plan** or **Change plan**.
- **Credits**: what's left, with **Add credits**.
- **Computer time**: hours and cost so far this month.
- **Spend cap**: an optional monthly limit, and its warnings.
- **Spend limits**: the limits set for a person or a bot, and what each spent this month.
- **Manage billing**: Stripe's page for your card, invoices and cancelling.

Payment happens on Stripe's pages; fleetd never sees your card. The seller is Unlabored Labs, Inc.

The iPhone app shows the plan, credits, computer time, spend cap and spend limits, but buys nothing: plans and credits
are bought, and limits set, in the desktop or web app.

## Plans {#plans}

| Plan | Per month | Computer time included | Agents at once |
|---|---|---|---|
| Solo | $20 | $20 (666 hours) | 25 |
| Team | $50 | $50 (1,666 hours) | 100 |
| Scale | $200 | $200 (6,666 hours) | 300 |

- Leads don't count toward agents at once. With credits and no plan, it's 10. Workspaces that bought credits before the limit changed to 10 on 2 January 2027 keep 25.
- Hours are on the smallest computer, at $0.03 an hour; a bigger one uses the same dollars faster.
- Included time is used before credits, and doesn't roll over.
- A plan keeps the included computer time it came with when you bought it, unless we give 30 days' notice.
- A plan change applies from the next month. Cancelling stops renewal at the end of the paid month.
- Prices are in US dollars, plus VAT where it applies, shown at checkout.

A new workspace starts with $1 of fleetd's computers free for 30 days, no card, once per person (3 agents at once
until you pay; model use isn't included). Billing shows what's left of it. With no plan and no credits left,
fleetd's computers don't start.

## Credits {#credits}

Credits are computer time paid ahead: $10 buys $10 of time. Buy them from $10, with or without a plan. They last 12
months, and the ones that expire first are used first.

## Computer time {#computer-time}

Each computer is billed by the second, only while it runs, with nothing rounded up, at its size's rate:

| Size | Per hour |
|---|---|
| 2 CPU, 4 GB | $0.03 |
| 4 CPU, 8 GB | $0.06 |
| 8 CPU, 16 GB | $0.12 |

## Spend warnings {#warnings}

Owners and admins get an email, and each bot on fleetd's computers a line in its chat, when this month's spend reaches
50%, 80% and 100% of the spend cap, and when the credits left cover about a day. Each spend cap warning goes once a
month, and the credits warning once for each top-up or plan month. The latest also shows at the top of Billing.

Warnings are on for every workspace. Turn them off with **Spend warnings** under the spend cap.

## Spend limits {#limits}

A spend limit caps one person's work or one bot on fleetd's computers for the month. Reaching it stops only that
work; the rest of the workspace carries on.

- **A person**: Settings › Workspace › People, then **Spend limit…** in their row's menu. Each row shows what that
  person's work spent this month. A person's spend is what the orders they started used.
- **A bot**: its settings (Settings › Bots › *your bot* › Rules & access › **Spend limit**). Only bots on fleetd's computers have one.
- **All of them**: Billing lists every limit set, and opens where each is set.

Members don't see others' limits. A member with a limit sees theirs, and this month's spend against it, in Settings › **Account**.

## When computers stop {#stops}

- **No credits left**: running computers stop and new ones wait, until you add credits or pick a plan.
- **Spend cap reached**: computers stop until next month (UTC), or until you raise the cap.
- **A spend limit reached**: only that person's work or that bot stops, until next month or until the limit is raised.
- **Card declined**: nothing stops right away. The plan lasts to the end of the paid month; update the card in
  **Manage billing** before then.

Bots on your own machines are never stopped by billing.
