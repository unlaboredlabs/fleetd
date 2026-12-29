// The review council's verdict on a PR and the choice on one stopped at a limit (the hub's hub/reviews/service.ts
// `refreshSnapshot` and `choose`, and hub/reviews/choose.ts). `review_choose` is a workspace tool for the apps and a
// lead call for the bot's lead: One more round, or Merge as is, which only a person may choose. A
// person may also override the lead's choice while the PR is open. The choice is the Change's gate's to act on, in the
// gate's lock: Merge as is makes the patch it was chosen at ready, whatever its review found (./reviews.ts `gateFor`),
// and its open must-fix findings go to the lead as follow-ups once each; One more round sends the open must-fix
// findings back to the writer once more. Writers hear through the Change's outbox (`train_findings_unsent`),
// sent by the gate's pass as findings are, so a choice made twice tells them once.
import type { AiCompany, Change, PrCouncil, ReviewChoice, ReviewChooseOutput } from "fleetd/contracts";
import { whoOf } from "fleetd/hub/api/grants";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import { buildCouncil, followupTitle, type StoredFinding } from "fleetd/hub/reviews/council_view";
import { where } from "fleetd/hub/reviews/finding_text";
import { findingFingerprint, type LaneVerdict } from "fleetd/hub/reviews/panel_rules";
import { oneLine } from "fleetd/hub/reviews/rules";
import { prKey, type ReviewFinding, type ReviewVerdict } from "fleetd/hub/reviews/verdict_input";
import { clip } from "fleetd/hub/train/text";
import { companyOf, endpointNameOf } from "fleetd/shared/ai_models";
import { isConnectionModel } from "fleetd/shared/connections";
import { endpointNames } from "../projects/connections.ts";
import { prNote } from "fleetd/hub/train/events";
import { BLOCKED_PREFIX } from "fleetd/hub/train/notes";
import { fixYourPr } from "fleetd/hub/train/prompts";
import { TERMINAL_STATES } from "fleetd/hub/train/states";
import { ToolError } from "fleetd/shared/errors";
import { addJob, append, type Caller, isHuman, requireRole, type Service, type Tx } from "../area.ts";
import { isoMs } from "fleetd/hub/store/time";
import { type TrainDeps, update } from "./changes.ts";
import { getCouncil, listFollowups, listRounds, recordChoice, recordFollowup, reviewCommentUrl, setSnapshot } from "./council_store.ts";
import { openFindings, runHeld, runOf } from "./plan.ts";
import { answered } from "./review_lead.ts";
import { lock } from "./locks.ts";
import { orderSender, type OrderSenders } from "../leads/requester.ts";
import { requireReviewOrders } from "./order_account.ts";
import * as prompts from "./prompts.ts";
import * as records from "./records.ts";
import { wake } from "./wake.ts";

/** The hub's hub/reviews/choose.ts words. */
export const MERGE_PERSON_ONLY = "Only a person may choose Merge as is.";
export const MERGE_PERSON_ONLY_FIX = "Ask the person to choose Merge as is on the PR, or pick round.";

/** The verdicts read on a PR for its lanes, as the PR views read them. */
const PR_VERDICTS = 30;
/** The council's lanes, one per company. */
const COUNCIL_LANES = ["claude", "google", "openai", "xai"] as const;

type StoredVerdict = Partial<Pick<ReviewVerdict, "company" | "model" | "findings" | "summary">>;

type Choice = "round" | "merge";
type Actor = { by: string; isPerson: boolean; direct?: OrderSenders; authorize: (owner: Change["projectRef"]) => void };
export type Lane = { company: AiCompany; model: string; verdict: "approved" | "blocked" | "reviewing" };

/**
 * The Change's council verdict, built again from what its council keeps and stored for the PR views: `lanes` as the
 * gate sees them now, else from the verdicts on the PR's newest reviewed head.
 */
export async function refresh(tx: Tx, nowMs: number, change: Change, settled: boolean, lanes?: readonly Lane[], currentFindings?: readonly StoredFinding[]): Promise<PrCouncil> {
  const rec = await getCouncil(tx, change.changeId);
  const rounds = await listRounds(tx, change.changeId);
  const run = await runOf(tx, change.changeId);
  const commentUrl = await reviewCommentUrl(tx, change.repo, change.prNumber, prKey(change.prUrl));
  const read = lanes ?? (await lanesOf(tx, change.prUrl))?.lanes ?? [];
  const names = await endpointNames(tx, read.map((lane) => lane.model));
  const council = buildCouncil({
    round: Math.max(rec?.round ?? 1, rounds.length, 1),
    extraRounds: rec?.extraRounds ?? 0,
    lanes: names.size ? read.map((lane) => ({ ...lane, companyName: names.get(companyOf(lane.model)) ?? (isConnectionModel(lane.model) ? endpointNameOf(lane.model) : undefined) })) : read,
    rounds,
    ...(run?.retained ? { retained: run.retained } : {}),
    ...(currentFindings ? { currentFindings } : {}),
    settled,
    mergedAsIs: rec?.choice?.choice === "merge" && rec.choice.isPerson && rec.choice.patchId === change.patchId && rec.choice.headSha === change.headSha,
    ...(rec?.needsYou !== undefined ? { needsYou: rec.needsYou } : {}),
    followups: await listFollowups(tx, change.changeId),
    ...(commentUrl !== undefined ? { commentUrl } : {}),
    repo: change.repo,
    headSha: change.headSha,
  });
  if (council.ask && run?.generation) Object.assign(council.ask, { revision: run.generation });
  if (run?.pending && !rec?.needsYou) {
    council.line = "Waiting for the lead to answer a review question.";
    council.short = "Waiting for lead";
  } else if (run?.sent && !change.taskId && council.verdict === "fixing") {
    council.line = "The lead is arranging a fix for the open findings.";
  }
  await setSnapshot(tx, change.changeId, council, nowMs);
  return council;
}

/**
 * The company and model a review task ran on (the hub's verdicts.ts `taskMeta`): its lane's, as the gate recorded them,
 * else its profile's model (the default profile's, for a task that names none, as its machine runs it). A verdict
 * that names neither is stamped with these.
 */
export async function taskMeta(tx: Tx, taskId: string): Promise<{ company?: AiCompany; model?: string }> {
  const [row] = await tx<{ company: string | null; model: string | null; lane: string | null; profile_model: string | null }[]>`
    select r.company, r.model, r.lane, p.model as profile_model from (select ${taskId}::text as task_id) k
    left join review_tasks r on r.task_id = k.task_id
    left join tasks t on t.n = (case when k.task_id ~ '^T[0-9]{1,15}$' then substr(k.task_id, 2)::bigint end)
    left join lateral (select model from profiles where name = t.data ->> 'profile' or is_default = 1 order by (name = t.data ->> 'profile') desc nulls last limit 1) p on true`;
  const model = row?.model ?? row?.profile_model ?? undefined;
  const named = [row?.company, row?.lane].find((c) => c === "claude" || c === "google" || c === "openai" || c === "xai");
  const company = named ?? (model !== undefined ? companyOf(model) : undefined);
  return { ...(company !== undefined ? { company } : {}), ...(model !== undefined ? { model } : {}) };
}

/** A council lane's verdict from a review verdict: blocked by any blocking finding. */
const laneVerdict = (blocking: number) => (blocking > 0 ? "blocked" : "approved");

type VerdictRow = {
  pr_key: string;
  task_id: string;
  sha: string;
  blocking: string;
  data: StoredVerdict;
  company: string | null;
  lane: string | null;
  role: string | null;
  model: string | null;
  profile_model: string | null;
};

/** The newest verdicts on each of `keys`' PRs, newest first, with the lane, company and model each task ran on. */
async function verdictRows(tx: Tx, keys: string[]): Promise<VerdictRow[]> {
  if (keys.length === 0) return [];
  return await tx<VerdictRow[]>`
    select k.key as pr_key, v.task_id, v.sha, v.blocking, v.data, r.company, r.lane, r.role, r.model, p.model as profile_model
    from unnest(${tx.array(keys, "text")}::text[]) as k(key)
    cross join lateral (select n, task_id, sha, blocking, data from review_verdicts where pr_key = k.key order by n desc limit ${PR_VERDICTS}) v
    left join review_tasks r on r.task_id = v.task_id
    left join tasks t on t.n = (case when v.task_id ~ '^T[0-9]{1,15}$' then substr(v.task_id, 2)::bigint end)
    left join lateral (select model from profiles where name = t.data ->> 'profile' or is_default = 1 order by (name = t.data ->> 'profile') desc nulls last limit 1) p on true
    order by k.key, v.n desc`;
}

/** What the PR views read of a head's verdicts: each lane, the verdicts merged, and the reviewer's own tasks. */
type Read = { lanes: Lane[]; verdicts: LaneVerdict[]; sha: string; reviewers: Set<string> };

/**
 * Each lane of the newest reviewed head among `rows` (one PR's, newest first), once (the hub's `fillCouncils`); a
 * task the lead resolved, or that a later one replaced, no longer counts, as the gate counts it.
 */
function lanesFrom(rows: VerdictRow[]): Read | undefined {
  const current = rows.filter((r) => r.lane !== "check" && !["resolved", "superseded", "dropped"].includes(r.role ?? ""));
  const newest = current[0]?.sha;
  if (newest === undefined) return undefined;
  const seen = new Set<string>();
  const lanes: Lane[] = [];
  const verdicts: LaneVerdict[] = [];
  const reviewers = new Set<string>();
  for (const r of current) {
    if (r.sha !== newest || seen.has(r.task_id)) continue;
    seen.add(r.task_id);
    if (r.lane === null || r.lane === "reviewer") reviewers.add(r.task_id);
    const model = r.data.model ?? r.model ?? r.profile_model ?? "Unknown";
    const named = [r.data.company, r.company, r.lane].find((c) => c === "claude" || c === "google" || c === "openai" || c === "xai");
    const company: AiCompany = named ?? companyOf(model);
    const blocking = Number(r.blocking);
    const findings: ReviewFinding[] = Array.isArray(r.data.findings)
      ? r.data.findings
      : blocking > 0
        ? [{ severity: "blocking", claim: clip(r.data.summary ?? "", 500) }]
        : [];
    // The failing-test lane's verdict counts in the merge, as the gate's does, but the apps show no lane for it.
    if (r.lane === "breaker") {
      verdicts.push({ taskId: r.task_id, lane: "breaker", company, model, findings });
      continue;
    }
    verdicts.push({ taskId: r.task_id, lane: COUNCIL_LANES.find((l) => l === company) ?? "reviewer", company, model, findings });
    lanes.push({ company, model, verdict: laneVerdict(blocking) });
  }
  // Nothing on the newest head counts any more (a push replaced it): no council until its new review lands.
  if (lanes.length === 0) return undefined;
  return { lanes, verdicts, sha: newest, reviewers };
}

/** Each lane of the PR's newest reviewed head, once, from the verdicts recorded on it. */
export async function lanesOf(tx: Tx, prUrl: string): Promise<Read | undefined> {
  return lanesFrom(await verdictRows(tx, [prKey(prUrl)]));
}

/** Whether a person chose Merge as is at `patchId`: the gate takes that patch as reviewed clean. */
export async function mergedAsIs(tx: Tx, change: Change): Promise<boolean> {
  const choice = (await getCouncil(tx, change.changeId))?.choice;
  return choice?.choice === "merge" && choice.isPerson && choice.patchId === change.patchId && choice.headSha === change.headSha;
}

function parseChoice(raw: unknown): Choice {
  if (raw === "round" || raw === "merge") return raw;
  throw new ToolError("invalid", `choice: expected round or merge, got ${String(raw)}`, "Pass choice: 'round' or 'merge'.");
}

function nextLine(choice: Choice, repo: string, number: number): string {
  if (choice === "round") return `Granted one more review round on ${repo}#${number}.`;
  return `Accepted open findings as follow-up tasks; ${repo}#${number} is moving to merge.`;
}

/** A message for the writer, sent by the gate's pass through the Change's outbox, as findings are. */
async function toWriter(tx: Tx, nowMs: number, change: Change, author: string, waiting: string, text: string): Promise<void> {
  await tx`insert into train_findings_unsent (change_id, author, waiting, text, tries, next_ms) values (${change.changeId}, ${author}, ${waiting}, ${text}, 0, ${nowMs})
    on conflict (team_id, change_id) do update set author = excluded.author, waiting = excluded.waiting, text = excluded.text, tries = 0, next_ms = excluded.next_ms`;
}

/** The gate's next look at the Change, now. Its pass job (./reviews.ts) acts on the choice. */
type Look = (tx: Tx, change: Change, atMs: number) => Promise<void>;
/** Asks for a reviewer of the patch, as the gate does (./reviews.ts). */
type Ask = (tx: Tx, change: Change, patchId: string) => Promise<void>;
export type Gate = { look: Look; ask: Ask; reviewing: (tx: Tx, changeId: string, patchId: string) => Promise<boolean> };

/** Carries out a choice on the PR's open Change (the hub's Reviews `choose`), in the gate's lock. */
async function choose(service: Service, team: string, gate: Gate, repo: string, number: number, choice: Choice, revision: string | undefined, actor: Actor): Promise<PrCouncil> {
  if (choice === "merge" && !actor.isPerson) throw new ToolError("forbidden", MERGE_PERSON_ONLY, MERGE_PERSON_ONLY_FIX);
  const { clock } = service;
  return await service.db.transaction(team, async (tx) => {
    const found = await records.openFor(tx, repo, number);
    if (!found) throw new ToolError("not_found", `No open PR ${repo}#${number} on the merge train.`, "pr_list shows the bot's open PRs.");
    await lock(tx, `gate:${found.changeId}`);
    const change = await records.get(tx, found.changeId, true);
    if (!change || TERMINAL_STATES.includes(change.state)) throw new ToolError("invalid", "This PR is no longer waiting for a review choice.");
    // A shared repository can have several bots. Use the locked Change's owner, not the train's.
    actor.authorize(change.projectRef);
    if (choice === "round") await requireReviewOrders(tx, change.projectRef, change, actor.direct);
    const nowMs = clock.now();
    const rec = await getCouncil(tx, change.changeId);
    const run = await runOf(tx, change.changeId);
    if ((revision !== undefined && revision !== run?.generation) ||
        (run?.amended && ((actor.isPerson && !revision) || runHeld(run)))) {
      throw new ToolError("invalid", "This review decision is no longer available. Reload the PR and check its findings.");
    }
    // A push while held may need a new round, but never inherits the authority to merge as is.
    const target = rec?.needsYou ?? rec?.choice;
    const moved = target && (target.patchId !== change.patchId || target.headSha !== change.headSha);
    if (choice === "merge") {
      if (moved || !run?.settled || run.pending || run.headSha !== change.headSha || run.patchId !== change.patchId || !openFindings(run).length) {
        throw new ToolError("invalid", "A complete review of this head is required.");
      }
    }
    // A person may override the lead's choice; one made already isn't made again (a call run twice).
    const override = rec?.needsYou === undefined && actor.isPerson && rec?.choice !== undefined && !rec.choice.isPerson;
    if (rec?.needsYou === undefined && !override) {
      if (rec?.choice?.choice === choice && rec.choice.by === actor.by) return rec.snapshot ?? (await refresh(tx, nowMs, change, choice === "merge"));
      throw new ToolError("invalid", `${repo}#${number} isn't waiting on a review choice.`, "Only a PR stopped at a review limit takes review_choose.");
    }
    const patchId = rec?.needsYou?.patchId ?? change.patchId ?? "";
    await answered(tx, change.changeId);
    await recordChoice(tx, change.changeId, { choice, by: actor.by, isPerson: actor.isPerson, patchId, headSha: rec?.needsYou?.headSha ?? change.headSha, atMs: nowMs });
    const r = change.projectRef;
    await append(tx, clock, {
      at: isoMs(nowMs),
      type: "review.choice",
      machineId: r.machineId,
      projectId: r.projectId,
      summary: `${change.changeId} review choice: ${choice} by ${actor.by}`,
      data: { changeId: change.changeId, workstreamId: change.workstreamId, repo: change.repo, prNumber: change.prNumber, choice, by: actor.by, isPerson: actor.isPerson, override },
    });
    // A person overriding the lead's choice stops the reviewers that choice started.
    if (override && !moved) await stopReviewers(tx, change, `Overridden by ${actor.by} (${choice})`);
    const musts = (await listRounds(tx, change.changeId)).at(-1)?.findings.filter((f) => f.bucket === "must") ?? [];

    if (choice === "merge") {
      const fresh: string[] = [];
      for (const f of musts) {
        const title = followupTitle(f.claim);
        if (await recordFollowup(tx, change.changeId, findingFingerprint(f), title, nowMs)) {
          const at = where(f);
          fresh.push(`- start a task: ${title}${at ? ` (\`${at}\`)` : ""} — ${oneLine(f.claim, 300)}`);
        }
      }
      if (fresh.length > 0) await wake(tx, clock, r, prNote(change.changeId, change.prUrl, `${actor.by} chose Merge as is; open must-fix became follow-up:\n${fresh.join("\n")}`), change);
      await clearHold(tx, service, change);
      const council = await refresh(tx, nowMs, change, true);
      await gate.look(tx, change, nowMs);
      return council;
    }

    // One more round.
    const waiting = `${BLOCKED_PREFIX}one more round granted by ${actor.by}`;
    await update(tx, clock, change.changeId, ["reviewing"], (c) => ({ ...c, lastError: waiting }));
    const author = change.taskId;
    if (!moved && author !== undefined && musts.length > 0) {
      const lines = musts.map((f, i) => `${i + 1}. ${where(f) ? `\`${where(f)}\`: ` : ""}${f.claim} (${f.by})`).join("\n");
      const problem = `${actor.by} granted one more review round (${musts.length} must-fix remaining)`;
      await toWriter(tx, nowMs, change, author, waiting, fixYourPr(await prompts.forTask(tx, r, author), change, problem, `${lines}\n\nThis is the extra round; the limit will hit again after it.`));
    } else if (!moved && patchId !== "" && !(await gate.reviewing(tx, change.changeId, patchId))) await gate.ask(tx, change, patchId);
    await gate.look(tx, change, nowMs);
    return await refresh(tx, nowMs, change, false);
  });
}

/** The Change's hold at a limit goes: its note is cleared while it is in review. */
async function clearHold(tx: Tx, service: Service, change: Change): Promise<void> {
  await update(tx, service.clock, change.changeId, ["reviewing"], (c) => {
    const { lastError: _, ...rest } = c;
    return rest;
  });
}

/** The Change's reviewers at work count no more, and each is stopped by a job of its own (./reviews.ts `train.cancel`). */
async function stopReviewers(tx: Tx, change: Change, reason: string): Promise<void> {
  const stopped = await tx<{ task_id: string }[]>`
    update review_tasks set role = 'superseded' where change_id = ${change.changeId} and role in ('reviewer', 'panel', 'panel_limited') returning task_id`;
  for (const { task_id: taskId } of stopped) await addJob(tx, "train.cancel", { taskId, projectRef: change.projectRef, reason });
}

const read = (input: Record<string, unknown>) => {
  const repo = typeof input.repo === "string" ? input.repo.trim() : "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ToolError("invalid", "repo: expected owner/name", "Pass the PR's repo as owner/name.");
  const number = input.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) throw new ToolError("invalid", "number: expected a positive integer", "Pass the PR's number.");
  const revision = input.revision;
  if (revision !== undefined && (typeof revision !== "string" || !revision || revision.length > 256)) throw new ToolError("invalid", "Invalid review revision.");
  return { repo, number, choice: parseChoice(input.choice), revision };
};

/** The workspace tool `review_choose`: a person or a key with `operate` on the bot's machine; only a person merges as is. */
export async function toolChoose(service: Service, team: string, gate: Gate, caller: Caller, input: Record<string, unknown>): Promise<ReviewChooseOutput> {
  const { repo, number, choice, revision } = read(input);
  const person = isHuman(caller);
  if (choice === "merge" && !person) throw new ToolError("forbidden", MERGE_PERSON_ONLY, MERGE_PERSON_ONLY_FIX);
  const council = await choose(service, team, gate, repo, number, choice, revision, { by: whoOf(caller), isPerson: person, direct: caller.person?.personId ?? null, authorize: (r) => requireRole(caller, "operate", r.machineId) });
  return { choice, council, next: nextLine(choice, repo, number) };
}

/** The lead call `review_choose`: the bot's lead, on its own bot's PRs, splits or grants a round; never merges as is. */
export async function leadChoose(service: Service, team: string, gate: Gate, caller: LeadCaller, call: Record<string, unknown>): Promise<{ choice: ReviewChoice; council: PrCouncil; next: string }> {
  const { repo, number, choice, revision } = read(call);
  const isPerson = caller.agent.kind === "person";
  if (choice === "merge" && !isPerson) throw new ToolError("forbidden", MERGE_PERSON_ONLY, MERGE_PERSON_ONLY_FIX);
  const council = await choose(service, team, gate, repo, number, choice, revision, {
    by: caller.by, isPerson, direct: choice === "round" ? await service.db.transaction(team, tx => orderSender(tx, caller)) : undefined,
    authorize: (r) => {
      if ((!isPerson && caller.agent.kind !== "lead") || r.machineId !== caller.projectRef.machineId || r.projectId !== caller.projectRef.projectId) {
        throw new ToolError("forbidden", `${repo}#${number} is not one of this bot's PRs.`, "Only choose on PRs of your own bot.");
      }
    },
  });
  return { choice, council, next: nextLine(choice, repo, number) };
}
