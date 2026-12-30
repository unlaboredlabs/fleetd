---
draft: true
title: How changes land
description: Follow a change from a writer’s branch through review and checks, with or without a pull request.
---

Every repo starts with **Through pull requests**. The second choice, **In fleetd, without pull requests**, is still in testing. It isn’t available on self-hosted workspaces yet.

Both choices use the same [merge train](/docs/merge-train). Your choice of who merges stays in effect.

## Follow a change

A writer pushes a branch and hands it in. With a pull request, the change keeps its number, such as **#12**. Without one, fleetd gives it a number such as **C12**. Include the repo name if a bot has more than one, as in `acme/shop C12`.

Open the change in **Shipping** to read the diff, follow reviews and checks, or leave a comment. A thread you open holds the change until it’s resolved. You can also put the change on hold yourself. The writer can reply and push fixes. It can’t lift your hold, approve its work or merge it.

For a change without a pull request, fleetd prepares one commit on the latest base. If the base moves, fleetd prepares a new commit and checks it again. The checked commit is the one that lands.

## Open a pull request partway through

Choose **Open on GitHub** to create a draft pull request for C12. It stays C12 and keeps its place on the train. Reviews, comments and the `hold` label on the draft count. Closing the draft puts C12 on hold. When C12 merges, fleetd closes the draft and names the commit.

## Withdraw or undo

Withdraw a change to take it off the train and keep its branch. The writer can hand it in again under the same number. To undo a merged change, choose **Undo**. The result is a new change that goes through review and checks.

## What changes when a repo switches

The choice applies to new hand-ins across all bots sharing the repo. Open changes keep their numbers and finish the way they started. Pull requests from outside contributors and forks still work. If GitHub requires a pull request to merge, the repo stays on pull requests.

## Agent tools

A push alone doesn’t submit a change. The writer calls `change` with action `ready`, the pushed `branch`, a `title` and a `body`. For a stack, `base` names the branch below. Later pushes update the same change.

Use `view` for checks and reviews, `log` for a failed job, `comment` to reply, `edit` to update the description or draft status, and `withdraw` to stop the change. Pass its label or URL in `change`. To continue work after it merges, pass the returned URL to `wait_ci` with `merged: true`.
