---
title: Merge train
description: See how fleetd queues pull requests from coding agents, runs reviews and CI checks in batches, and lets you hold a change or merge it yourself.
---

fleetd's merge train tests and merges approved pull requests one batch at a time. It lines up each agent's pull
request (PR), has it reviewed, runs its checks (CI), and merges it, or leaves the merge to you.

Each repo has its own merge train. Every PR an agent opens joins it by itself. PRs from forks or from people's own
branches never do, unless a ready PR carries the `fleetd-train` label (Renovate, Dependabot or a workflow's PRs): it then
gets its own order, briefed from its title and description, is reviewed and CI-gated like any other, and its order
closes when it merges or closes.

## Who merges {#who-merges}

Each bot picks who merges its PRs, in its settings under **Safety › Who merges**:

- **You** (the default for new bots): fleetd reviews each PR and keeps it up to date. The chat says when one is ready,
  with a button that merges it. Only PRs your [risk rules](#risk-rules) allow merge by themselves.
- **fleetd**: the merge train merges each PR once it's reviewed and CI is green.

You can also set it from a terminal after `fleetd login`: `fleetd project set <machine>/<bot> --merges you|fleetd`. Only a person can change it, never an agent.

### When you merge {#people-merge}

- fleetd's reviewer still reviews each PR, and problems go back to the agent that wrote it.
- Once a PR is reviewed and green, the chat says so, once: what is different for you, in its agent's plain words,
  then its name and a **Merge** button. The PR has the same button under **Shipping**, in **Needs a look**.
- Press **Merge** and the merge train merges it for you, with its usual checks. New work on the PR waits for you again.
- Anyone who can give the bot work can merge. A viewer gets a link to the PR on GitHub instead.
- While it waits, fleetd brings it up to date with the base branch at most once an hour.

You can also merge it on GitHub. fleetd records the merge, and the PRs behind it carry on. A PR on `hold`, or one whose
branch needs an approval, has no **Merge** button until that is settled on GitHub.

### Risk rules {#risk-rules}

On a bot you merge, press **Rules** next to **Who merges**. There are two lists, one rule per line:

- **Merges itself when every file matches**: the PR merges by itself if every file matches a rule here. Default:
  `docs`, `tests`, `lockfile-bumps`, `formatting`.
- **Always waits for a person when any file matches**: the PR waits for you if any file matches, whatever the first
  list says. Default: `auth`, `billing`, `migrations`, `infra`, `ci`, `secrets`.

A rule is a path pattern or a named kind:

- A pattern such as `docs/**` or `*.sql`. `**` spans folders. A pattern with no `/` matches a file name in any folder.
- `docs`: Markdown and similar files in `docs/`, and READMEs. Never files that instruct agents, such as `CLAUDE.md` or
  `AGENTS.md`.
- `tests`: test folders and test files.
- `lockfile-bumps`: lockfiles whose only change is patch or minor version bumps.
- `formatting`: changes that only add or remove blank lines or trailing spaces.
- `auth`, `billing`, `migrations`, `infra`, `ci`, `secrets`: the folders and files those words usually name, such as
  `auth/`, `*.sql`, `Dockerfile`, `.github/` or `.env`.

Empty both lists and every PR waits for you. A PR whose files GitHub can't list waits for you too.

## Hold a PR {#hold}

Add the `hold` label to a PR to keep it out of the train. A PR already in CI gives its place to the next one at once. Remove the label and it merges in its turn.

Use it for a one-off. To hold every PR of a bot, set **Who merges** to **You**.

## How it merges {#modes}

While fleetd merges, each bot also picks how the train merges, under **Rules › How it merges**, below **Who merges**:

- **Test, then merge** (the default): ready PRs merge in groups of up to 8. CI runs on their combined code first, so
  main stays green. If a group fails, its PRs go one at a time.
- **Merge, then verify**: each PR merges on its own green checks, up to 4 at a time.
  If main then goes red, fleetd finds the PR that broke it and reverts it.

In **Test, then merge**, a PR someone merges by hand on GitHub just as fleetd merges can leave main with code no CI
ran on. fleetd notices: it watches main's CI on that merge as it does in **Merge, then verify**, and reverts the
merge that turns it red.

Pick **Merge, then verify** when CI is slow and many PRs land each day. Pick **Test, then merge** when main must never
be red, even briefly.

Bots on the same GitHub repo share its merge train, so they share this pick: their settings say so, and a change in one
changes it for all of them. Who merges stays each bot's own, and a `hold` label holds only its own PR.

### Merge, then verify {#verify}

1. fleetd updates the PR with the latest main before its review, and its CI runs beside the review.
2. If main has moved and 30 minutes have passed since the initial update by the time the PR can merge,
   fleetd updates it once more. It waits for the new commit’s checks even if they take longer than 30 minutes.
3. It then watches main's own CI.

When a check fails on main, fleetd re-runs the failed jobs of its run once. If it passes, it was flaky and nothing
happens. If it fails again:

1. fleetd finds the first merge where it went red, looking up to 30 merges back.
2. It opens a revert PR and puts it first in line.
3. The agent that wrote the change hears it was reverted, and brings it back with a fix.

Before it opens a revert, fleetd checks that the same test fails again on its re-run of main; a failure that doesn't
repeat, or a different test failing each time, is logged as flaky and reverts nothing.

If it can't pin the failure on one merge, it opens a fix request for the bot's lead instead.

A repo can change how many PRs run CI at once (1 to 16) in `.fleetd/train.json`:

```json
{ "ciAtOnce": 2 }
```

If main requires branches to be up to date before merging, PRs still land one at a time. The setting says so, and
offers repo admins a button to turn just that rule off.

## What happens to each PR {#steps}

The train merges only into the repo's default branch. A PR that targets another branch can be reviewed, but waits
until it targets the default branch. For a stack, the train retargets each PR once the one below it lands.

1. **Update.** When a PR joins or its agent pushes a fix, fleetd brings the branch up to date if needed.
   If workflows read PR labels, the PR changes workflow files, or fleetd can’t tell, it waits until after review
   to label and update the branch. That way jobs see the label when the branch updates. A migration that needs
   checking against the original branch point also waits until after review.
2. **Review and CI, side by side.** A fresh reviewer agent reads the PR while the repo's checks run on the same commit.
   Blocking problems go back to the agent that wrote it.
3. **Checks.** It waits for the checks that still run. A failed check is re-run once, to rule out a flaky test. The PR
   gets another update when main moves in **Test, then merge**, or once after 30 minutes if main moved in **Merge, then verify**.
   A branch rule that requires the latest main still applies in either mode.
4. **Merge.** It posts the `fleetd/train` status and squash-merges.

Conflicts and red CI go back to the agent that wrote the PR. A pushed fix goes back in line by itself.

A PR no CI runs on (no check is required, no workflow starts on it, and no
[other provider](/docs/merge-train-ci) still reports) merges on review alone.

## Review {#review}

Every PR gets a fresh review before it merges. Models block only on a real problem someone can hit today, a security
hole, or a miss against the brief's goal, and never on what CI already checks (types, lint, tests, build).

The verdict is posted on the PR as one comment, updated on each new review. It never counts as a GitHub approval.

A new push gets a new review. If it only changed by catching up with the base branch, the approval carries over.

### The review council {#review-level}

When assigning work, the lead chooses each reviewer's model and reasoning level from the available choices,
following the [rules you set in chat](/docs/what-agents-are-told#set-rules). You can specify exactly who should review
and at what effort. The train starts independent reviewers together. Each gets the diff, the goal and the PR's
`Unsure:` line, not the rest of the description or another reviewer's verdict.

Every assigned review needs a verdict. If a model runs out of usage or credits, the train tries another available
reviewer model at the same effort and records the switch on the PR. It tries other models on the review, then the
bot's agent and lead picks, then the strongest available model from another provider. It never replaces a reviewer
you required or changes an exact roster. A missing plan or failed review goes back to the lead, never through as an approval.

If you require a particular reviewer and effort, the lead must keep them. If you specify **only** those reviewers,
the lead cannot add others. Changing your review policy changes future assignments only. For its own choices, the lead
can explain a change and reassign the review without discarding open findings.

A reviewer waiting for a machine update resumes automatically when the updated node reconnects. You can run
`fleetd update` on that machine to update it.

Only real defects in scope go back to the writer. Notes stay on the PR. The lead can group duplicate reports
without losing their evidence, or ask reviewers to reconsider a dispute. The lead cannot dismiss a defect.
Rechecks cover every open finding by id. New blockers must point to lines changed since the last reviewed head.
Otherwise the train records them as notes and sends them to the lead for separate follow-up.

After **3 rounds**, the train grants one more round whenever there are fewer blockers than in the previous round.
If the count stays flat or grows at the limit, the PR pauses and wakes the bot's lead. The lead can
grant **One more round** (`review_choose`); **Merge as is** is a person-only action on the PR page, never prompted.
You choose it in the app, on your phone or with your own key, never through a lead's tools.

### People's reviews on GitHub {#people}

Review a fleetd PR on GitHub as you would any PR. Within about a minute:

- **Request changes**: the PR waits, and your review goes to the agent that wrote it. It waits until you approve or
  dismiss the review.
- **A comment on a line**: goes to the agent too. The PR waits until you resolve the thread.
- **A plain comment**: nothing happens.

The agent fixes it, pushes and replies. It never resolves your threads or dismisses your review: you do that.

Only reviews from the repo's owner, organization members or collaborators count.

## The repo's GitHub rules {#rules}

The merge train follows the base branch's rules on GitHub. There's nothing to set in fleetd, and fleetd never gets around a
rule.

- **Required approval**: the PR waits for a person to approve it on GitHub, then merges in its turn. PRs go one at a
  time, never in groups.
- **Merge method**: squash if the repo allows it, then rebase (replay the commits on main), then a merge commit.
- **A rule fleetd can't meet** (signed commits, push restrictions): the lead is told once, with GitHub's words.

A base that requires GitHub's own merge queue isn't supported.

Repos on [GitCafe](/docs/gitcafe#rules) and [Origin](/docs/origin#rules) follow the rules set there, and their PRs always
merge one at a time.

## After the merge {#after-merge}

fleetd watches main's checks after each merge, including nightly scheduled runs. When one fails, fleetd opens a fix
request for the bot's lead. One failure opens one request.

PRs merged outside the train, by hand on GitHub, are noticed within a minute. The train carries on from the new main.

## One PR after another {#order}

When one PR needs another merged first, the lead tells the train the order, across repos too. The later PR waits,
showing "waiting on" the earlier one.

A PR built on another agent's open PR waits for it without being told.

## Several repos {#repos}

A bot with several repos has one merge train per repo. Each repo's PRs line up and merge on their own.

## Set up your repo's CI {#ci}

The merge train works with any CI. To pick which checks it waits for, skip slow jobs on groups of PRs, or have it regenerate
built files, see [CI for the merge train](/docs/merge-train-ci).

## What never changes {#guarantees}

- Every PR is reviewed before it merges.
- A person's change request or open thread holds the PR.
- The checks the base branch requires always pass first.
- GitHub's rules decide every merge. fleetd never approves its own PRs.
- With **Merge, then verify**, each PR merges only on its own green CI, and a red main is reverted.
