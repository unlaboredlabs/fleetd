// A person's actions from the change page. The train and these calls take the same step lock
// when deciding who goes first. No transaction waits on GitHub.
import type { Change, ChangeAct, ChangeWho, PersonRef, PrRow, PrWithdrawInput, ProjectRef } from "fleetd/contracts";
import { whoOf } from "fleetd/hub/api/grants";
import { isoMs } from "fleetd/hub/store/time";
import { HELD } from "fleetd/hub/train/notes";
import { ToolError } from "fleetd/shared/errors";
import { isGitHubRepo, isOwn } from "fleetd/shared/git_host";
import { redact } from "fleetd/shared/redact";
import { type Call, type Caller, isHuman, requireRole, type Tx } from "../area.ts";
import { closedQueued, mayMerge, type TrainDeps } from "./changes.ts";
import { remember } from "./history.ts";
import { take } from "./lease.ts";
import { activeBatch, markedBatch } from "./batch_runs.ts";
import { actionKey, lock, stopping } from "./locks.ts";
import { backInLine, scheduleStep } from "./merge.ts";
import { sayHeld } from "./note.ts";
import * as records from "./records.ts";
import type { AfterDeps } from "./watched.ts";
import { draftLink } from "./draft.ts";
import { canonical, openThread } from "./own.ts";
import { previousUndo, undo } from "./undo.ts";

type Outside = Omit<Call, "tx">;
export type Action = { repo: string; number: number; project: ProjectRef; person: PersonRef; change?: Change };
const busy = () => new ToolError("failed", "This change is being updated. Refresh it and try again.");

export async function actions(tx: Tx, caller: Caller, project: ProjectRef, pr: PrRow, change: Change | undefined, hasThreads: boolean, body?: string): Promise<ChangeAct[]> {
  const { repo, number } = pr;
  if (!mayMerge(caller, change?.projectRef ?? project)) return [];
  const can: ChangeAct[] = [];
  if (isGitHubRepo(repo) && (!isOwn(number) || hasThreads)) can.push("comment");
  if (await stopping(tx, repo, number)) return can;
  if (!isOwn(number) && (markedBatch(pr.branch, body) || await activeBatch(tx, repo, number))) return can;
  if (isGitHubRepo(repo) && change?.state !== "merging" && (!isOwn(number) || pr.hostPr || pr.state === "open" || pr.state === "draft")) can.push("open_on_host");
  if (pr.state === "merged") {
    if (isGitHubRepo(repo) && !(await previousUndo(tx, repo, number))?.queued) can.push("undo");
  } else if (pr.state !== "closed" && change?.state !== "merging") {
    if (isGitHubRepo(repo)) can.push(pr.hold ? "release" : "hold", "withdraw");
    if (change && !records.TERMINAL_STATES.includes(change.state)) {
      if (pr.queue?.canMerge && !pr.hold && !await openThread(tx, repo, number)) can.push("merge");
      const train = await records.train(tx, repo);
      if (!train || mayMerge(caller, train.projectRef)) can.push("urgent");
    }
  }
  return can;
}

async function act<T>(call: Outside, input: PrWithdrawInput, work: (a: Action) => Promise<T>): Promise<T> {
  const { caller, service, team } = call;
  if (!isHuman(caller) || !caller.person) throw new ToolError("forbidden", "Only a signed-in person may do that.");
  const person = { personId: caller.person.personId, name: whoOf(caller) };
  if (!isGitHubRepo(input.repo)) throw new ToolError("invalid", "This action needs a GitHub repository.");
  return withChange(service, team, input, (project) => requireRole(caller, "operate", project.machineId), (action) => work({ ...action, person }));
}

/** Serialize a person's or the assigned writer's change with the train's final merge decision. */
export async function withChange<T>(
  service: Outside["service"], team: string, input: PrWithdrawInput,
  authorize: (project: ProjectRef, change: Change | undefined, tx: Tx) => void | Promise<void>,
  work: (a: Omit<Action, "person">) => Promise<T>,
): Promise<T> {
  const repo = input.repo.toLowerCase();
  const { lease, project, change, number } = await service.db.transaction(team, async (tx) => {
    await lock(tx, `step:${repo}`);
    const number = await canonical(tx, repo, input.number);
    const change = await records.openFor(tx, repo, number) ?? await records.latestFor(tx, repo, number);
    const project = change?.projectRef ?? (await records.train(tx, repo))?.projectRef ?? (await records.list(tx, { repo, limit: 1 }))[0]?.projectRef;
    if (!project) throw new ToolError("not_found", "No bot of this workspace has that repository.");
    await authorize(project, change, tx);
    if (change?.state === "merging") throw busy();
    if (!isOwn(number) && await activeBatch(tx, repo, number)) {
      throw new ToolError("invalid", "Use the individual changes in this batch.");
    }
    const lease = await take(tx, service, team, actionKey(repo, number));
    if (!lease) throw busy();
    return { lease, project, change, number };
  });
  lease.start();
  try {
    return await work({ repo, number, project, ...(change && { change }) });
  } finally {
    await lease.release();
  }
}

export function openOnHost(deps: TrainDeps, call: Outside, input: PrWithdrawInput) {
  return act(call, input, (action) => draftLink(deps.github, call, action));
}

export function stopChange(deps: TrainDeps, call: Outside, input: PrWithdrawInput, what: "held" | "released" | "withdrawn") {
  return act(call, input, action => stop(deps, call, action, what, { person: action.person }, input.why));
}

export function withdrawByWriter(deps: TrainDeps, call: Outside, action: Omit<Action, "person">, agent: ChangeWho["agent"]) {
  return stop(deps, call, action, "withdrawn", { agent });
}

async function stop(deps: TrainDeps, call: Outside, { repo, number, change }: Omit<Action, "person">, what: "held" | "released" | "withdrawn", who: ChangeWho, reason?: string) {
    const { service, team, clock } = call;
    const { github } = deps;
    const why = redact(reason?.trim() ?? "");
    const text = what === "held" ? "Put on hold" : what === "released" ? "Released" : "Withdrawn";
    // A GitHub issue can have a label too. Only write after confirming this is an open PR.
    // For C numbers the host checks canStop and writes the stop together, under the landing lock.
    const pull = await github.pull(service, team, repo, number);
    if (!isOwn(number) && markedBatch(pull.head.ref, pull.body)) throw new ToolError("invalid", "Hold or withdraw the individual changes in this batch.");
    if (change?.state === "merged" || pull.state !== "open") {
      throw new ToolError("invalid", "This change is no longer open.");
    }
    if (what === "withdrawn") await github.close(service, team, repo, number, "Withdrawn in fleetd.");
    else if (what === "held") await github.addLabel(service, team, repo, number, "hold");
    else await github.removeLabel(service, team, repo, number, "hold");
    await service.db.transaction(team, async (tx) => {
      await lock(tx, `step:${repo}`);
      const open = await records.openFor(tx, repo, number);
      if (open?.state === "merging" || (!open && (await records.latestFor(tx, repo, number))?.state === "merged")) throw busy();
      await remember(tx, repo, number, { at: isoMs(clock.now()), what, who, text: why ? `${text} · ${why}` : text, ...(why && { why }) });
      if (!open) return;
      requireRole(call.caller, "operate", open.projectRef.machineId);
      await lock(tx, `gate:${open.changeId}`);
      // A batch may have read the PR just before the hold. Remove its clearance even
      // if the lease is released before that batch tries to enter merging.
      if (what === "withdrawn") {
        await closedQueued(tx, clock, open, undefined, [...records.QUEUED_STATES, "needs_rebase", "ci_failed", "rebasing", "ci"]);
      } else if (what === "held" && records.HEAD_STATES.includes(open.state)) {
        await backInLine({ tx, team, service, deps }, open, HELD);
      } else {
        await sayHeld(tx, clock, open, what === "held" ? "hold" : undefined);
      }
      await scheduleStep(tx, repo, clock.now());
    });
    return { ok: true };
}

export function undoChange(deps: TrainDeps, after: AfterDeps, call: Outside, input: PrWithdrawInput) {
  return act(call, input, (action) => undo(deps, after, call, action));
}
