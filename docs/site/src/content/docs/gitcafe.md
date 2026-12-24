---
title: GitCafe
# Keep this guide out of on-site and web search until the host is live.
pagefind: false
description: Connect a workspace you run yourself to GitCafe with its own app, so bots work on repos there.
---

This page connects your workspace to GitCafe (git.cafe), so bots work on repos there. The workspace gets its own app in
your GitCafe organization, and its key stays with you.

Set it up in the desktop app. It is for a workspace you run yourself: fleetd cloud can't connect GitCafe yet.

## Connect GitCafe {#connect}

An owner or admin does this once, in **Settings › Workspace › Connections › GitCafe**. The page shows a guide with five
steps, and copy buttons for every value GitCafe asks for.

1. **Make a key for the app.** Run the two commands on your own computer. The first writes the private key to a file, the
   second prints its public half.
2. **Make the app on GitCafe.** Type your organization's name, press **Open GitCafe** and fill in its form with the values
   shown. Register the public key from step 1 on the app.
3. **Save its ids and key.** Enter the app's id, its Key ID and its slug, and paste the whole key file. The workspace
   stores the key encrypted, and nobody sees it again.
4. **Install it on GitCafe.** Pick the repos your bots work on. GitCafe sends you to a page with the installation's id.
   Paste the id, or that page's whole address, and press **Connect**.
5. **Test.** fleetd asks GitCafe now and says what it found.

You can stop at any step. What you saved stays, and the guide opens again at the step that is left. To see it later,
press **Open** next to **Setup guide**.

GitCafe can send you back only to an https address. A workspace without one uses the
[sign-in return page](/docs/connections#return-page). If that is off, the guide says so and turns it on. That page can't
reach a workspace on a public name over plain http: the guide then offers to give the workspace an https address.

### If a step fails {#problems}

| fleetd says | Do this |
|---|---|
| GitCafe refused the app's key | Check the app id and Key ID, and that the public key on the app is the one step 1 printed. |
| The installation isn't this app's | Install the app from step 4 and use the id from the page that follows. |
| GitCafe didn't answer | Nothing is lost. Try again in a few minutes. |
| GitCafe didn't give a permission | Approve it for the app on GitCafe, then press **Test**. |

## Add a repo {#add}

Repos the app reaches are in the same list and search as your GitHub repos, marked with GitCafe's name. You can also
paste the repo's address. To give the app more repos, press **Open GitCafe** on the same page.

- A repo that only mirrors one on GitHub can't be added from here. Add it from GitHub.
- fleetd can't create a repo on GitCafe yet. Make it there first.

## What works {#works}

- Agents clone, push and open pull requests.
- Reviews, checks and the [merge train](/docs/merge-train) work as they do on GitHub, one PR at a time.

Pull requests open as fleetd's app, not as you. Their text starts with who asked for the work.

## What doesn't {#limits}

- **PRs merge one at a time.** GitCafe has no way to test PRs together.
- **[Issues as orders](/docs/issues)** are GitHub only for now.
- **Required approvals.** On a branch that requires one, fleetd reviews the PR and leaves the merge to you on
  GitCafe. It can't tell yet whether the person who approved is the one who ordered the work.

## Branch rules {#rules}

fleetd follows the branch's rulesets on GitCafe and never gets around one.

People can still merge on GitCafe's own page, past fleetd's reviews and checks, unless the branch's rules stop them. To
close that, require the `fleetd/train` check on the branch. The page advises it for each repo that lacks it.

## What the app can do {#permissions}

| Permission | Level | Used to |
|---|---|---|
| `repo:contents` | write | Push and update branches |
| `repo:metadata` | write | Read the repo and its labels |
| `repo:checks` | write | Read checks, post `fleetd/train` |
| `repo:rulesets` | read | Read branch rules |
| `pr:contents` | write | Open and edit PRs |
| `pr:review` | write | Post reviews |
| `pr:merge` | write | Merge PRs |
| `comment:contents` | write | Post comments |

The app never gets your account, members' tokens or settings. Machines get a token that lasts 15 minutes at most and
reaches only the bot's own repos. The app has no webhooks: the workspace checks GitCafe about once a minute.

## Disconnect {#disconnect}

1. Press **Disconnect** at the foot of GitCafe's page. It lists the bots that stop and their waiting PRs first.
2. Confirm. Bots lose access at once. fleetd can't remove its own app from GitCafe, so the page says
   **Uninstall fleetd on GitCafe to finish** and links to the place.
3. Uninstall it there, then press **Check again**. GitCafe answers the same for an app that was uninstalled and for a
   key that was revoked, so fleetd leaves this step to you. It can take up to 15 minutes, until every earlier token has ended.

fleetd takes its tokens off every machine. One that is offline is named: its token ends by itself within 15 minutes.
Open PRs stay on GitCafe. The app itself stays too: GitCafe has no way to delete one.
