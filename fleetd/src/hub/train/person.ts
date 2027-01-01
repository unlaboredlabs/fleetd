// Ready PRs that wait on a person: one whose base requires an approving review on GitHub, which the train merges by
// itself once it is approved, and one a person merges: every PR of a bot whose people merge its PRs (its Who merges),
// and one with the `hold` label. The train never approves a PR and never goes around a rule: it reads GitHub's own
// answer on the PR's reviews, waits, and says so once.
import type { Change } from "../../shared/contracts.ts";
import { HELD, ownCiRed, reviewed, tellOwnRed } from "./batch.ts";
import { hostOf } from "../../shared/git_host.ts";
import { prNote } from "./events.ts";
import type { Pull } from "./github.ts";
import { hostApi, supported } from "./host_api.ts";
import { holdsForApproval, holdsForRules, provesApproval, rebasesWithGit } from "./host_rules.ts";
import { lineStopped } from "./landing.ts";
import { approvalNote, askedToMerge, peopleNote, RULES_HELD } from "./notes.ts";
import { READY_TO_MERGE, WAIT_PERSON, WAIT_RULES, WAITING } from "./records.ts";
import { updateWithGit } from "./regen.ts";
import { short } from "./rules.ts";
import type { Train } from "./service.ts";

export { APPROVAL } from "./notes.ts";

/** How often at most the train brings one PR a person merges up to date with its base: each update runs its CI again. */
const HELD_UPDATE_EVERY_MS = 60 * 60_000;

/** Its host can't say whether the PR has the approval its base requires (host_api.ts): the PR waits, never passes. */
const CANT_SAY = "unsupported";
const baseKey = (repo: string, base: string) => `${repo}\u0000${base}`;

/**
 * GitHub's answer on the Change's reviews, read at most every `readyEveryMs` per head; undefined where it gives none.
 * A base it answers for requires an approval, whatever its rules read (`approvalBases`); no answer unlearns nothing,
 * as GitHub also gives none while another rule holds the PR. Throws when GitHub doesn't answer.
 */
async function decision(t: Train, change: Change, base: string, fresh = false): Promise<string | undefined> {
  const now = t.nowMs();
  const cached = t.decisions.get(change.changeId);
  if (!fresh && cached && cached[1] === change.headSha && now - cached[0] < t.options.readyEveryMs) return cached[2];
  const said = await hostApi(t, change.repo).reviewDecision(change.repo, change.prNumber);
  const d = typeof said === "object" ? CANT_SAY : said;
  t.decisions.set(change.changeId, [now, change.headSha, d]);
  // Where only a proven approval counts, the base's rules are read in full or hold the PR, and say it themselves.
  if (d !== undefined && d !== CANT_SAY && !provesApproval(change.repo)) t.approvalBases.add(baseKey(change.repo, base));
  return d;
}

function unread(t: Train, change: Change, error: unknown): void {
  const message = (error as Error).message;
  const then = provesApproval(change.repo) ? "it waits" : "it goes as if approved";
  t.warnHourly([`train: reviews of ${change.changeId} not read`], message, `train: reviews of ${change.changeId} not read, so ${then}: ${message}`);
}

/**
 * Whether a ready Change waits for a person's approval: its base requires one, and its host says it has none yet. One
 * whose reviews can't be read goes on as before the train read them, and GitHub refuses its merge if it must; where
 * only a proven approval counts, it waits.
 */
export async function awaitsApproval(t: Train, change: Change, base: string, fresh = false): Promise<boolean> {
  const { repo } = change;
  // One that waits for it already is asked about whatever the rules read: a restart forgets a base a refusal taught.
  if (!(await t.rules(repo, base)).approval && (provesApproval(repo) || change.lastError !== approvalNote(repo))) return false;
  try {
    return holdsForApproval(repo, await decision(t, change, base, fresh));
  } catch (error) {
    unread(t, change, error);
    return provesApproval(repo);
  }
}

/**
 * What holds a ready Change by its base, as its `lastError` says it: its repo's line stopped, a rule it can't meet, or
 * its approval. Asked for its place in line and, where the host leaves that to the train, right before its merge.
 */
export async function ruled(t: Train, change: Change, base: string, fresh = false): Promise<string | undefined> {
  const stopped = lineStopped(t, change.repo, fresh);
  if (stopped !== undefined) return stopped;
  const rule = holdsForRules(change.repo, (await t.rules(change.repo, base)).unread);
  if (rule !== undefined) return RULES_HELD + rule;
  t.records.endWait(change.changeId, WAIT_RULES);
  return (await awaitsApproval(t, change, base, fresh)) ? approvalNote(change.repo) : undefined;
}

/** A Change held by a rule of its base (`note`) for a while: the lead hears which, once per head. */
export async function ruleWaits(t: Train, change: Change, note: string): Promise<void> {
  const now = t.nowMs();
  t.records.startWait(change, WAIT_RULES, change.headSha, now, WAITING);
  const wait = t.records.wait(change.changeId, WAIT_RULES);
  // A read that failed once is no news.
  if (wait?.state !== WAITING || now - wait.sinceMs < t.options.checksStartWaitMs) return;
  t.records.setWait(change.changeId, WAIT_RULES, change.headSha, "told");
  await t.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, `${note}. It merges by itself once a repo admin changes that rule; fleetd never goes around one. Tell the human, this once`), change.workstreamId);
}

/**
 * A merge GitHub refused: whether for an approval the PR doesn't have, by GitHub's own answer. Then the Change waits
 * in line for it, and the lead hears of it again.
 */
export async function refusedUnapproved(t: Train, merging: Change, base: string): Promise<boolean> {
  try {
    const lacks = provesApproval(merging.repo) ? await awaitsApproval(t, merging, base, true) : holdsForApproval(merging.repo, await decision(t, merging, base, true));
    if (!lacks) return false;
  } catch (error) {
    unread(t, merging, error);
    return false;
  }
  t.records.endWait(merging.changeId, WAIT_PERSON);
  t.update(merging.changeId, ["merging"], (c) => ({ ...c, state: "ready", lastError: approvalNote(c.repo) }));
  return true;
}

/**
 * A ready Change that waits on a person, for the reason in `note` (`peopleNote`, `HELD` or `approvalNote`), looked at every
 * `readyEveryMs`: its author hears of red CI on its own head, once per head, and the lead hears that it is reviewed
 * and green, once per patch. One a person merges is first brought up to date with its base (`keepCurrent`); one held by
 * its label is left at its head, as each update runs all its checks: the train updates and tests it once the label is off.
 */
export async function waits(t: Train, change: Change, pull: Pull, note: string): Promise<void> {
  if (change.state !== "ready" || !reviewed(change) || change.patchId === undefined) return;
  const now = t.nowMs();
  const last = t.personChecks.get(change.changeId);
  if (last !== undefined && now - last < t.options.readyEveryMs) return;
  t.personChecks.set(change.changeId, now);
  const base = pull.base.ref;
  const host = hostOf(change.repo).name;
  const own = await ownCiRed(t, change.repo, change, base);
  if (own.red.length > 0) return tellOwnRed(t, change, own.red, "it waits for a person, and no one merges it red");
  // A PR no CI runs on is ready on its review alone.
  const unchecked = own.empty === true && (await t.withoutCi(change, base));
  if (own.why !== undefined && !unchecked) return;
  if (note === peopleNote(change.repo) && (await keepCurrent(t, change, pull))) return;
  const as = note === peopleNote(change.repo) ? READY_TO_MERGE : note === HELD ? "hold" : "approval";
  const was = t.records.wait(change.changeId, WAIT_PERSON);
  if (was?.head === change.patchId) {
    // Told already: that it is theirs to merge says it all, unless they pressed Merge and its base wants an approval too.
    if (was.state === as || (was.state === READY_TO_MERGE && !askedToMerge(t.records.get(change.changeId) ?? change))) return;
    t.records.endWait(change.changeId, WAIT_PERSON);
  }
  t.records.startWait(change, WAIT_PERSON, change.patchId, now, as);
  // From now it can be merged in the app: a PR page already open reads it again on this.
  if (as === READY_TO_MERGE) t.sayHeld(change, "person");
  const inChat = as === READY_TO_MERGE && t.host.readyToMerge?.(change, pull.title, !unchecked, pull.body) === true;
  const at = unchecked ? `reviewed at ${short(change.headSha)} (no checks run on it: never say its tests or checks passed)` : `reviewed and green at ${short(change.headSha)}`;
  const text =
    as === READY_TO_MERGE
      ? inChat
        ? `${at}, and the human's to merge. fleetd told them in the chat, with a button that merges it there: don't repeat it. Take back anything you said that no longer holds ("not yet", "hold off") in one line, else say nothing`
        : `${at}, and ready for a person to merge. Tell the human it is ready, this once, with its link: ${change.prUrl}`
      : note === HELD
        ? `${at}, and held by its \`hold\` label. If a person merges it, tell them it is ready, this once`
        : `${at}, and waiting for a person's approval on ${host}, which its base requires: tell them, this once. The train merges it by itself once it is approved`;
  await t.wakeLead(change.projectRef, prNote(change.changeId, change.prUrl, text), change.workstreamId);
}

/**
 * Brings a PR a person merges up to date with its base, at most every `HELD_UPDATE_EVERY_MS`: true when it pushed.
 * Never at the cost of an approval: where the base drops approvals on new commits, an approved PR is left as it is,
 * and any other gets the base merged into it, which rewrites none of its commits. Not while the rules can't be read.
 */
async function keepCurrent(t: Train, change: Change, pull: Pull): Promise<boolean> {
  const repo = change.repo;
  const base = pull.base.ref;
  const now = t.nowMs();
  const last = t.heldUpdates.get(change.changeId);
  if (last !== undefined && now - last < HELD_UPDATE_EVERY_MS) return false;
  try {
    const rules = await t.rules(repo, base);
    if (rules.unread.length > 0) return false;
    const baseSha = await hostApi(t, repo).branchSha(repo, base);
    const range = await hostApi(t, repo).range(repo, baseSha, change.headSha);
    if (!range || range.base === baseSha) return false;
    const fragile = rules.approval && rules.dismissStale;
    // Git only rebases, which a base that drops approvals on a push would answer by dropping one.
    if (fragile && (rebasesWithGit(repo) || !holdsForApproval(repo, await decision(t, change, base)))) return false;
    t.heldUpdates.set(change.changeId, now);
    if (rebasesWithGit(repo)) {
      const own = await updateWithGit(t, change, pull);
      if (typeof own === "object") throw new Error(own.why);
      return own === "rebased";
    }
    const update = supported(await hostApi(t, repo).updateBranch(repo, change.prNumber, !fragile), "bring a PR's branch up to date");
    if (update === "rebased") console.info(`train: ${change.changeId}, which a person merges, brought up to date with ${base}`);
    return update === "rebased";
  } catch (error) {
    const message = (error as Error).message;
    t.warnHourly([`train: ${change.changeId} not brought up to date`], message, `train: ${change.changeId}, which a person merges, not brought up to date with ${base}: ${message}`);
    return false;
  }
}

/**
 * Forgets what is kept in memory for `repo`'s Changes that left the line (`waiting`). Of one the train has in CI
 * (`taken`) it keeps what its patch was read against: without it, a PR of a batch given up after a long CI is read
 * again where it should go alone, and rides in the next batch instead.
 */
export function forget(t: Train, repo: string, waiting: Set<string>, taken: Set<string>): void {
  const gone = (id: string) => !waiting.has(id) && (t.records.get(id)?.repo ?? repo) === repo;
  for (const map of [t.decisions, t.personChecks, t.heldUpdates, t.pullFiles]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
  for (const id of [...t.patchBases.keys()]) if (gone(id) && !taken.has(id)) t.patchBases.delete(id);
}
