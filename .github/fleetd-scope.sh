#!/usr/bin/env bash
# Whether ci.yml's `fleetd` job has work: writes run=true or run=false to $GITHUB_OUTPUT. Without work the job still
# runs and reports success in seconds, so it reports on every PR and batch, and a skip never stands in for it. Main
# always runs it. HEAD^1 is the base for a PR's merge commit (the train's batch PR included); a manual run from a branch
# compares with its merge base on main. No base to compare with runs it.
#
# More paths may be given: the `fleetd engine` job adds engine/, which no other job reads.
#
# The paths: everything its steps read. Add one here when a test starts reading a file outside them
# (fleetd/test/ci_scope.test.ts fails until it is).
set -euo pipefail

paths=(
  # fleetd/test/repo.test.ts reads every workflow (mac.yml's jobs against .fleetd/train.json among them).
  fleetd .fleetd .github
  # The wire contract and its schemas; the setup steps the docs generator checks; the installer a test runs; the Claude
  # endpoint the CLI's setup imports; the desktop's package manager a test matches the sandbox image to.
  app/desktop/src/shared/contracts app/desktop/fixtures/setup site/install.sh app/desktop/src/shared/claudeEndpoint.ts
  app/desktop/package.json
  # The lab scenarios; the two-team cases a test proves (fleetd/test/compare); the bad-network proxy they run.
  tests/lab tests/compare scripts/netem.ts
  # The pre-push check, which runs itself under fleetd's check slot.
  scripts/check.sh
  # The docs pages generated from the code.
  docs/site/src/content/docs/reference/cli.md docs/site/src/content/docs/reference/agent-tools.md
  docs/site/src/content/docs/what-agents-are-told.md
  # What another repository imports (fleetd/test/pkg): the package and the apps' modules it exports.
  package.json app/desktop/src/shared/hub.ts app/desktop/src/shared/hubs.ts app/desktop/src/shared/pairing.ts
  app/desktop/src/shared/accounts.ts app/mobile/src/hub/pairLink.ts app/mobile/src/pushPayload.ts app/mobile/src/bytes.ts
  app/mobile/src/projectKey.ts app/desktop/src/shared/providers.ts
  # Which lead bubbles wait on the person, shared by the chat, push and desktop.
  app/desktop/src/shared/chatQuestions.ts
  # The audit log's CSV, which `fleetd audit --csv` writes as the app's Export does.
  app/desktop/src/shared/auditCsv.ts
  # The safe name a file goes in the chat under, which the hub stores attachments by and the apps match them with.
  app/desktop/src/shared/files.ts
  # An artifact link's target, which artifact_read reads another bot's by as the apps' chats do.
  app/desktop/src/shared/artifactTarget.ts
  # A report's blocks (```chart and the rest), which publish_artifact checks as the apps draw them.
  app/desktop/src/shared/reportBlocks
  # The reasoning levels each model takes, which the hub lists, agy's spec clamps to and the apps' picker offers.
  app/desktop/src/shared/efforts.ts
  # The desktop app's check whether a build or a renderer hot update was pulled, which the rollout's tests read
  # rollout.json with as the app does.
  app/desktop/src/main/update-stage.ts
  # The renderer bundle's contract and manifest, which the desktop shell's fingerprint (.github/release/desktop-shell.mts)
  # and its tests hash and read as the app does.
  app/desktop/src/main/renderer-bundle.ts
  # The page signing CLI, whose sign-withdrawn the page withdrawal (.github/release/renderer-withdraw.sh) and its tests run.
  app/desktop/scripts/renderer-bundle.ts
  # The app's refusal of a page that isn't newer than it, which the shell's tests match the served page's check to.
  app/desktop/src/main/renderer-store.ts
  # Connect GitHub's one trip, which `fleetd init` and `fleetd github-app create` run as the desktop app does.
  app/desktop/src/shared/githubTrip.ts
  # The steps the apps show an agent's work as, which an OpenAI agent's recorded calls are read through end to end.
  app/desktop/src/shared/steps.ts
  # The card a new bot is proposed on, and which lines the chat shows: the hub keeps and searches what the apps draw.
  app/desktop/src/shared/proposal.ts app/desktop/src/shared/chatActivity.ts
  # What an approval card shows of a Google call, which a test holds against what the hub sends for the same input.
  app/desktop/src/shared/googleAsk.ts
  # The parts Agent time splits time into, which `fleetd time` prints as the app shows them.
  app/desktop/src/shared/timeParts.ts
  # The one rule for the app icon's number, which the hub's push badge counts by, and the cases every app counts alike.
  app/desktop/src/shared/chatUnseen.ts app/desktop/src/shared/chatUnseenCases.ts
  # Connecting a model, which `fleetd init` does in the terminal with the app's own code.
  app/desktop/src/shared/accountKeys.ts app/desktop/src/shared/companies.ts app/desktop/src/shared/endpointForm.ts
  # How a pick names a model on an added endpoint, which the hub and the apps read alike.
  app/desktop/src/shared/connections.ts
  # What the apps show of a card that didn't, which a test holds against what the hub tells its bot.
  app/desktop/src/shared/blockText.ts
  # Which flags and variables a coding tool may be given, which the apps, the hub and the machines read alike.
  app/desktop/src/shared/toolOptions.ts
)
paths+=("$@")

run=true
if [ "$GITHUB_EVENT_NAME" != push ] && [ "$GITHUB_REF" != refs/heads/main ]; then
  base=$(git rev-parse -q --verify HEAD^1 || true)
  if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ]; then
    base=$(git merge-base origin/main HEAD || true)
  fi
  if [ -n "$base" ] && git diff --quiet "$base" HEAD -- "${paths[@]}"; then
    run=false
    echo "::notice::no fleetd change: this job has no work"
  fi
fi
echo "run=$run" | tee -a "$GITHUB_OUTPUT"
