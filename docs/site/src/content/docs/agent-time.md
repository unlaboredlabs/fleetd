---
title: Agent time
description: See where your agents' time went and what slowed the work down.
---

Agent time shows what a piece of work spent its time on, so you can see what made it slow: a test suite run too often, a slow CI check, or a question that waited on you.

## Open it {#open}

- **In the app:** click the Factory icon at the foot of the sidebar (⌘;), then **Agent time**. Or pick **Agent time** in the command palette (⌘K).
- **In the terminal:** run `fleetd time` for everything, or add a bot's name.

Pick "All work" for totals, or one piece of work by its title.

```console
$ fleetd time storefront --since 30d
```

`--since` takes a span like `24h` or `30d`, or a date. The default is 7 days.

## What takes the time {#groups}

Time is split by what was happening, under three headings. Each heading shows its total, with its longest part first. Click a part to open just that time.

| Working | Is |
|---|---|
| Thinking and writing | The model thinking and writing its answers |
| Running commands | Shell commands and git |
| Other and parallel tools | Reading and editing files, searches, the web and other tools, and stretches where several tools ran at once, commands included |
| Retries and overhead | Retrying after an error, shortening a long conversation to fit, and the agent's own upkeep |
| Not broken down | Older runs, of which only the start and end were recorded |

| Checking | Is |
|---|---|
| Being reviewed | A PR with its reviewers, or held for someone's decision on its review |
| Fixing what it found | A PR sent back by a review or by a person's request for changes, until its next commit is taken up |
| CI | A PR's checks running |
| Conflicts and blocked | A PR held by a merge conflict or failed checks |
| Waiting to merge | A PR that is ready: in line, being brought up to date and being merged |

| Waiting | Is |
|---|---|
| Waiting on you | Your reply or approval |
| Held changes | A ready PR held by the `hold` label |
| Waiting to start | A free slot, another agent, an earlier run, an offline machine, or the agent starting up |
| Usage limit | A plan's limit to reset |

Reviews recorded before these two were told apart show as one part, **Review**, which includes the fixing.

Time when nothing ran isn't counted. While a review's findings are being fixed, the writer's own work also counts under Working, so the same minutes can appear in both, as with any two things running at once.

## Read it {#critical-path}

- **Wall time** is the clock, from start to done.
- **Agent time** adds up every agent. Three agents working an hour at once make three hours.
- **Critical path** is the one chain of steps that decided when the work finished.

To finish work sooner, shorten what's on the critical path. Speeding up anything else changes nothing, because it ran alongside.

## Findings {#findings}

Agent time points out commands worth fixing:

- The whole test suite ran 5 or more times. Ask for targeted tests.
- One command ran 3 or more times in a row with nothing changed between runs.
- The slowest commands overall.

## Good to know {#details}

- Every number is measured, never estimated. Where data is missing, the view says "incomplete" rather than guess.
- Detailed timelines are kept 30 days; daily totals 400 days.
