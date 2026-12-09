// `review_choose`: answers a PR whose review stopped at a limit (round limit, size budget, or same must-fix back
// after two fixes). Exposed both as an MCP hub tool (for desktop/phone apps) and as a lead call (for the bot's lead).
//
// Permissions:
// - Hub MCP tool: any person with `operate` on the bot's machine may choose "split", "round", or "merge".
//   Non-human keys are refused "merge".
// - Lead call: leads may choose "split" or "round"; "merge" is ALWAYS refused ("Only a person may choose Merge as is.").
// - Person override: if the lead already chose "split" or "round" on a limit, a person may still override while the PR
//   is open.
import type { PrCouncil, ReviewChoice, ReviewChooseOutput } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { isHuman, requireRole, whoOf } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller } from "../api/registry.ts";
import type { LeadCall, LeadCaller } from "../lead_calls/index.ts";
import { ownerOf } from "../prs/index.ts";
import { trainArea } from "../train/index.ts";
import { positive, repo as repoInput } from "../train/input.ts";

export const MERGE_PERSON_ONLY = "Only a person may choose Merge as is.";
export const MERGE_PERSON_ONLY_FIX = "Ask the person to choose Merge as is on the PR, or pick split or round.";

function parseChoice(raw: unknown): "split" | "round" | "merge" {
  if (raw === "split" || raw === "round" || raw === "merge") return raw;
  throw new ToolError("invalid", `choice: expected split, round or merge, got ${String(raw)}`, "Pass choice: 'split', 'round' or 'merge'.");
}

function nextLine(choice: "split" | "round" | "merge", repo: string, number: number): string {
  if (choice === "split") return `Asked the writer to split extra work off ${repo}#${number}; review continues once it pushes the trimmed PR.`;
  if (choice === "round") return `Granted one more review round on ${repo}#${number}.`;
  return `Accepted open findings as follow-up tasks; ${repo}#${number} is moving to merge.`;
}

/** Hub MCP tool `review_choose`: called by desktop/phone apps or CLI keys. */
export async function hubReviewChoose(hub: Hub, caller: Caller, input: Record<string, unknown>): Promise<ReviewChooseOutput> {
  const repo = repoInput(input, "repo");
  const number = positive(input, "number");
  const choice = parseChoice(input.choice);
  const project = ownerOf(hub, repo);
  if (!project) {
    throw new ToolError("not_found", `No bot of this workspace lands PRs on ${repo}.`, "pr_list shows a bot's PRs.");
  }
  requireRole(caller, "operate", project.machineId);
  const person = isHuman(caller);
  if (choice === "merge" && !person) {
    throw new ToolError("forbidden", MERGE_PERSON_ONLY, MERGE_PERSON_ONLY_FIX);
  }
  const council = await trainArea(hub).reviews.choose(repo, number, choice, { by: whoOf(caller), isPerson: person });
  return { choice, council, next: nextLine(choice, repo, number) };
}

/** Lead call `review_choose`: called by a bot's lead via agent-mcp. */
export async function leadReviewChoose(hub: Hub, caller: LeadCaller, call: LeadCall): Promise<{ choice: ReviewChoice; council: PrCouncil; next: string }> {
  const repo = repoInput(call as Record<string, unknown>, "repo");
  const number = positive(call as Record<string, unknown>, "number");
  const choice = parseChoice(call.choice);
  const isPerson = caller.agent.kind === "person";
  if (choice === "merge" && !isPerson) {
    throw new ToolError("forbidden", MERGE_PERSON_ONLY, MERGE_PERSON_ONLY_FIX);
  }
  const project = ownerOf(hub, repo);
  if (!project || project.machineId !== caller.projectRef.machineId || project.projectId !== caller.projectRef.projectId) {
    throw new ToolError("forbidden", `${repo}#${number} is not one of this bot's PRs.`, "Only choose on PRs of your own bot.");
  }
  const council = await trainArea(hub).reviews.choose(repo, number, choice, { by: caller.by, isPerson });
  return { choice, council, next: nextLine(choice, repo, number) };
}
