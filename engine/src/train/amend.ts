import type { Change } from "fleetd/contracts";
import { reviewerError, type Reviewer } from "fleetd/hub/reviews/plan";
import { heldFor, NEEDS_YOU_PREFIX, ROUND_LIMIT_PREFIX } from "fleetd/hub/train/notes";
import { companyOf } from "fleetd/shared/ai_models";
import { ToolError } from "fleetd/shared/errors";
import { allowsEverywhere, type Call, isHuman, type Tx } from "../area.ts";
import { audit } from "../audit/record.ts";
import { getKey, sha256 } from "../keys/index.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { cachedServed, servedModels } from "../projects/models.ts";
import { type TrainDeps, update } from "./changes.ts";
import { refresh } from "./council.ts";
import { getCouncil } from "./council_store.ts";
import { lock } from "./locks.ts";
import { BATCH_WAIT } from "./merge.ts";
import { requireReviewOrders } from "./order_account.ts";
import { remaining, replacements, retire } from "./panel.ts";
import { reviewModels } from "./picked.ts";
import { chipReviewers, roster, type Run, runOf, saveRun } from "./plan.ts";
import * as records from "./records.ts";
import { clearReviewWaits, schedulePass } from "./reviews.ts";

type Outside = Omit<Call, "tx">;
type Target = { repo: string; number: number; headSha: string };
type Amendment = Target & { revision: string; reviewers: Reviewer[]; confirm: true };

const stale = () => new ToolError("invalid", "This assignment cannot be changed now. Reload the open PR and check its reviewers.");
const denied = () => new ToolError("forbidden", "Only a workspace owner authorized for this work can change its reviewers.");
const picks = (slots: Reviewer[]) => JSON.stringify(slots.map(({ model, effort, speed }) => JSON.stringify([model, effort, speed])).sort());
const label = (slots: Reviewer[]) => slots.map(({ model, effort, speed }) => `${model} (${effort}${speed ? ` ${speed}` : ""})`).join(", ");

async function owner(tx: Tx, { caller }: Outside, writing: boolean) {
  if (!isHuman(caller) || !caller.person || !allowsEverywhere(caller, "admin")) throw denied();
  const { personId } = caller.person;
  const [live] = await tx`select 1 from people p join agent_keys k on k.team_id = p.team_id and k.person_id = p.person_id
    where p.person_id = ${personId} and p.removed_ms is null and p.role = 'owner' and k.key_id = ${caller.keyId}
      and k.kind = 'human' and k.revoked_ms is null ${writing ? tx`for share of p, k` : tx``}`;
  const key = live && await getKey(tx, caller.keyId);
  if (!key || !allowsEverywhere(key, "admin")) throw denied();
  return personId;
}

async function current(tx: Tx, call: Outside, target: Target, writing = false) {
  const { headSha, number } = target;
  const repo = target.repo.toLowerCase();
  if (writing) {
    await lock(tx, `step:${repo}`);
    await lock(tx, `enqueue:${repo}#${number}`);
  }
  const personId = await owner(tx, call, writing);
  const latest = await records.latestFor(tx, repo, number);
  if (!latest || (await workstreamGet(tx, latest.workstreamId, writing))?.state !== "open") throw stale();
  const id = latest.changeId;
  if (writing) await lock(tx, `gate:${id}`);
  const change = writing ? await records.get(tx, id, true) : latest;
  if (!change || change.repo !== repo || change.prNumber !== number || change.workstreamId !== latest.workstreamId ||
      change.headSha !== headSha || records.isDraft(change) ||
      (change.state !== "reviewing" && change.state !== "ready") || change.lastError?.startsWith(ROUND_LIMIT_PREFIX) ||
      (change.state === "ready" && heldFor(change))) throw stale();
  const run = await runOf(tx, id);
  const council = await getCouncil(tx, id);
  if (!run?.slots.length || !change.patchId || run.headSha !== headSha || run.patchId !== change.patchId || !council || council.needsYou ||
      (council.choice?.choice === "merge" && council.choice.patchId === change.patchId && council.choice.headSha === headSha)) throw stale();
  if ((await tx`select 1 from train_waits where change_id = ${id} and kind = ${BATCH_WAIT}`).length) throw stale();
  if (writing && (await tx`select 1 from leases where name = ${`train.step:${repo}`} and expires_at > now()`).length) throw stale();
  const { assigned } = await requireReviewOrders(tx, change.projectRef, change, personId).catch((error) => {
    if (error instanceof ToolError) throw denied();
    throw error;
  });
  const revision = sha256(JSON.stringify([call.team, id, repo, number, change.projectRef, change.workstreamId, change.taskId, change.state, run]));
  return { change, run, personId, revision, choice: council.choice, chips: run.chips ?? assigned };
}

export async function reviewAssignment(tx: Tx, call: Outside, change: Change) {
  try {
    const { run, revision, change: found } = await current(tx, call, { repo: change.repo, number: change.prNumber, headSha: change.headSha });
    if (found.changeId !== change.changeId) return;
    const models = await reviewModels(tx, found, cachedServed(call.service, call.team));
    if (!models.length) return;
    return { headSha: run.headSha, revision, reviewers: roster(run.slots), models };
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
  }
}

export async function reviewAmend(deps: TrainDeps, call: Outside, input: Amendment) {
  const { service, clock, team } = call;
  if (input.confirm !== true) throw stale();
  const before = await service.db.transaction(team, (tx) => current(tx, call, input));
  if (before.revision !== input.revision) throw stale();
  const served = await servedModels(service, team, { checked: true });
  const pull = await deps.github.pull(service, team, before.change.repo, input.number).catch(() => {
    throw new ToolError("failed", "Could not verify the current PR head. Reload the PR and try again.");
  });
  if (pull.number !== input.number || pull.state !== "open" || pull.draft || pull.merged || pull.head.sha.toLowerCase() !== input.headSha) throw stale();
  return service.db.transaction(team, async (tx) => {
    const { change, run, revision, personId, choice, chips } = await current(tx, call, input, true);
    if (revision !== input.revision) throw stale();
    const why = reviewerError(input.reviewers, await reviewModels(tx, change, served));
    if (why) throw new ToolError("invalid", why);
    if (picks(input.reviewers) === picks(run.slots)) throw new ToolError("invalid", "Choose a different reviewer or effort.");
    const reviewers = chipReviewers(chips, input.reviewers).map((reviewer) => ({ ...reviewer, mandate: "exact" as const }));
    const slots = replacements(run, reviewers);
    const retained = [...(run.retained ?? []), ...(run.settled?.filter((finding) => finding.bucket === "note") ?? [])];
    const earlier = await remaining(tx, change, run, retained);
    const previous = !run.settled ? run.previous : earlier.length ? run.headSha : undefined;
    const next: Run = { patchId: run.patchId, headSha: run.headSha, previous, writer: run.writer ?? change.taskId, chips: run.chips, slots, earlier, retained, amended: true };
    const id = change.changeId;
    await retire(tx, change, run.slots.flatMap((slot) => slot.taskId ? [slot.taskId] : []));
    await clearReviewWaits(tx, id);
    if (choice) await tx`update review_councils set choice = null where change_id = ${id}`;
    await saveRun(tx, id, next, clock.now());
    const reviewing = await update(tx, clock, id, [change.state], (stored) => {
      if (stored.lastError?.startsWith(NEEDS_YOU_PREFIX)) delete stored.lastError;
      return { ...stored, state: "reviewing", reviews: [] };
    });
    if (!reviewing) throw stale();
    await refresh(tx, clock.now(), reviewing, false, reviewers.map(({ model }) => ({ model, company: companyOf(model), verdict: "reviewing" })), earlier);
    await schedulePass(tx, reviewing, clock.now(), 0);
    const target = `${change.repo}#${change.prNumber}`;
    await audit(tx, clock, { kind: "review.amended", actor: { kind: "person", personId }, bot: change.projectRef, target,
      summary: `Changed reviewers on ${target} from ${label(run.slots)} to ${label(reviewers)}.`,
      data: { changeId: id, headSha: run.headSha, revision, before: JSON.stringify(roster(run.slots)), after: JSON.stringify(reviewers),
        ...(choice ? { supersededChoice: JSON.stringify(choice) } : {}) } });
    return { next: "Reviewers changed. Fresh independent review is required before this PR can pass." };
  });
}
