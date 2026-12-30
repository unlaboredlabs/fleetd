// The agent's change tool and its older pull_request spelling share the wire call.
import type { Change, ProjectRepo, Task } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { agentRepo } from "../../shared/git_agent.ts";
import { changeLabel, changeRef, prUrl, repoOfKey } from "../../shared/git_host.ts";
import { redact } from "../../shared/redact.ts";
import type { CheckRun } from "../train/checks.ts";
import { heldFor } from "../train/notes.ts";
import { passed } from "./ci_rules.ts";

export type ChangeInput = {
  action?: string;
  change?: string;
  url?: string;
  branch?: string;
  title?: string;
  body?: string;
  draft?: boolean;
  base?: string;
  replyTo?: string;
  job?: string;
};

export const noDirectLanding = () => new ToolError("invalid", "Landing without a pull request isn’t available on a self-hosted workspace yet.");
export const invalid = (fix: string) => new ToolError("invalid", "That change call is incomplete.", fix);

export function targetForChange(task: Task, repos: ProjectRepo[], input: ChangeInput) {
  const { action, change, url } = input;
  if (!action || !["open", "ready", "view", "log", "comment", "edit", "withdraw"].includes(action)) {
    throw invalid("Choose ready, view, log, comment, edit or withdraw.");
  }
  if (task.screens || task.helperOf || (action !== "view" && action !== "log" && task.kind !== "write")) {
    throw new ToolError("forbidden", "Only a writer can hand in, edit, comment on or withdraw a change.");
  }
  if (change && url) throw invalid("Give just one change.");
  const assigned = agentRepo(repos, task);
  if (action === "open" || action === "ready") {
    if (!assigned) throw new ToolError("forbidden", "This task has no repo checkout.");
    if (!input.branch || !input.title?.trim() || !input.body?.trim() || change || url) throw invalid("Give branch, title and body.");
    return { repo: assigned, branch: input.branch, title: input.title, body: input.body };
  }
  const names = repos.flatMap(r => r.repoKey ? repoOfKey(r.repoKey) ?? [] : []);
  const target = changeRef(change ?? url ?? "", names);
  if (!target) throw new ToolError("forbidden", "Name a change in this bot's repos.", "Give its URL or a label such as acme/shop C12.");
  const address = prUrl(target.repo, target.number);
  if (task.kind === "review" && task.pr?.toLowerCase() !== address.toLowerCase())
    throw new ToolError("forbidden", "A reviewer can inspect only the assigned PR or change.");
  return { ...target, url: address };
}

export function handedIn(change: Change, draft?: boolean) {
  const { prUrl: url, prNumber: number, state } = change;
  const next = state === "merged" ? "Merged. Nothing more to do."
    : state === "needs_rebase" ? "Resolve the conflict and push again."
    : state === "ci_failed" ? "Fix the failed checks and push again."
    : state === "refused" || state === "abandoned" ? "Off the train. Check the reason with your lead."
    : draft ? "Draft. Use edit with draft false when ready for review."
    : heldFor(change) ? "On hold. End your turn and wait for the train to resume."
    : "The train handles review, checks and merge. End your turn. It will send back anything to fix.";
  return { url, number, state, next: `${changeLabel(number)} · ${next}` };
}

export function draftMutation(draft: boolean) {
  const operation = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  return `mutation($id:ID!){${operation}(input:{pullRequestId:$id}){pullRequest{id}}}`;
}

export function edits(input: ChangeInput, previous?: string | null) {
  const fields: [string, string][] = [];
  if (input.title !== undefined) fields.push(["title", input.title]);
  if (input.base !== undefined) fields.push(["base", input.base]);
  if (input.draft !== undefined) fields.push(["draft", String(input.draft)]);
  if (input.body !== undefined) {
    const attribution = previous?.match(/^Opened by fleetd(?: for .+)?\.\n\n/)?.[0];
    fields.push(["body", attribution && !input.body.startsWith(attribution) ? attribution + input.body : input.body]);
  }
  if (!fields.length) throw invalid("Give title, body, base or draft. Set draft to false to mark it ready.");
  return fields;
}

// A check id can be the timestamp of an entire run. Only accept a job from this head.
export const handle = (c: CheckRun) => c.job_id ?? `${c.id}:${c.name}`;
export function failedJob(checks: CheckRun[], job?: string) {
  const matches = checks.filter(c => handle(c) === job && c.status === "completed" && c.conclusion && !passed(c.conclusion));
  if (!matches[0] || matches.length !== 1) throw invalid("Use view and give the job value of one failed check on the current head.");
  return matches[0];
}
export const tailOf = (log: string) => redact(Bun.stripANSI(log)).trimEnd().split("\n").slice(-80).join("\n").slice(-8000);
