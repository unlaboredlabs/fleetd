---
title: Origin
# Keep this guide out of on-site and web search until the host is live.
pagefind: false
description: Connect a workspace you run yourself to Origin with its own app, so bots work on repos there.
---

This page connects your workspace to Origin, Cursor's git host, so bots work on repos there. The workspace gets its own
private app on Origin, and its key stays with you.

Set it up in the desktop app. It is for a workspace you run yourself: fleetd cloud can't connect Origin yet.

## Connect Origin {#connect}

An owner or admin does this once, in **Settings › Workspace › Connections › Origin**. The page shows a guide with five
steps, and copy buttons for every value Origin asks for.

1. **Make a key for the app.** Run the two commands on your own computer. The first writes the private key to a file, the
   second prints its public half.
2. **Make the app on Origin.** Press **Open Origin** and fill in its form with the values shown. Register the public key
   from step 1 on the app.
3. **Save its ids and key.** Enter the app's id and paste the whole key file. The workspace stores the key
   encrypted, and nobody sees it again.
4. **Install it on Origin.** Pick the repos your bots work on. Origin sends you to a page with the installation's id.
   Paste the id, or that page's whole address, and press **Connect**.
5. **Test.** fleetd asks Origin now and says what it found.

You can stop at any step. What you saved stays, and the guide opens again at the step that is left. To see it later,
press **Open** next to **Setup guide**.

Origin can send you back only to an https address. A workspace without one uses the
[sign-in return page](/docs/connections#return-page). If that is off, the guide says so and turns it on. That page can't
reach a workspace on a public name over plain http: the guide then offers to give the workspace an https address.

### If a step fails {#problems}

| fleetd says | Do this |
|---|---|
| Origin refused the app's key | Check the app id, and that the public key on the app is the one step 1 printed. |
| The installation isn't this app's | Install the app from step 4 and use the id from the page that follows. |
| Origin didn't answer | Nothing is lost. Try again in a few minutes. |
| Origin didn't give a permission | Approve it for the app on Origin, then press **Test**. |

## Add a repo {#add}

Repos the app reaches are in the same list and search as your GitHub repos, marked with Origin's name. You can also
paste the repo's address. To give the app more repos, press **Open Origin** on the same page.

- A repo that only mirrors one on GitHub can't be added from here. Add it from GitHub.
- fleetd can't create a repo on Origin yet. Make it there first.

## What works {#works}

- Agents clone, push and open pull requests.
- Reviews, checks and the [merge train](/docs/merge-train) work as they do on GitHub, one PR at a time.

Pull requests open as fleetd's app, not as you. Their text starts with who asked for the work.

## What doesn't {#limits}

- **PRs merge one at a time.** Origin has no way to test PRs together.
- **[Issues as orders](/docs/issues)** are GitHub only for now.
- **Required approvals.** On a branch that requires one, fleetd reviews the PR and leaves the merge to you on
  Origin. It can't tell yet whether the person who approved is the one who ordered the work.
- **Logs of a red check.** Agents get the link to the check, not its log.

## Branch rules {#rules}

fleetd follows the branch's rulesets on Origin and never gets around one. Three pull request settings hold every PR on
Origin, whoever merges it:

- `dismissStaleReviewsOnPush`
- `requireLastPushApproval`
- `requiredReviewThreadResolution` (Origin's page calls it **Require conversation resolution**)

When a bot's branch has one, Origin's page in Settings names it and its ruleset. Turn it off on Origin.

People can still merge on Origin's own page, past fleetd's reviews and checks, unless the branch's rules stop them. To
close that, require the `fleetd/train` check on the branch. The page advises it for each repo that lacks it. On Origin,
open the repo's settings, then **Rules and Protections**, add a ruleset with **Require status checks to pass**, and choose
**Add a check that hasn't run yet**: your fleetd app, group key `fleetd`, run key `train`.

## What the app can do {#permissions}

| Permission | Level | Used to |
|---|---|---|
| `repository:contents` | write | Push, update and merge branches |
| `repository:pull_requests` | write | Open, edit and merge PRs |
| `repository:pull_requests:reviews` | write | Post reviews |
| `repository:checks` | write | Read checks, post `fleetd/train` |
| `repository:labels` | write | Label PRs |
| `repository:rulesets` | read | Read branch rules |
| `repository:members` | read | Read who belongs to a repo |
| `repository:mirror` | read | See whether a repo only mirrors GitHub |

The app never gets your account, members' tokens or settings. Machines get a token that lasts 15 minutes at most and
reaches only the bot's own repos. The app has no webhooks: the workspace checks Origin about once a minute.

## Disconnect {#disconnect}

1. Press **Disconnect** at the foot of Origin's page. It lists the bots that stop and their waiting PRs first.
2. Confirm. Bots lose access at once, and fleetd deletes the installation on Origin.
3. If Origin can't be reached, the page says what is left. Uninstall the app there, or press **Check again**.

fleetd takes its tokens off every machine. One that is offline is named: its token ends by itself within 15 minutes.
Open PRs stay on Origin. The app itself stays too, until you delete it there.
