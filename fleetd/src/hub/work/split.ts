import type { Task } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { glob, sharedPaths } from "./matcher.ts";
import { isLine, isWorkPath } from "./view.ts";

type Input = { kind: string; prompt: string; paths?: string[]; pr?: string; split?: string };
type Lane = { requires: string; accept: string };
type Partner = { title: string; prompt: string; paths: string[] };
type Estimate = { independent: number; integration: number; probability: number; repair: number };
type Proposal = Estimate & Lane & { seam: string; partner: Partner & Lane };
type Plan = { prompt: string; paths?: string[]; partner?: Partner; note?: string };

export const DISPATCH = "For large changes with two equal independent lanes, give spawn_agent the integration owner's paths and prompt plus split as a JSON string: {independent,integration,probability,repair,seam,requires,accept,partner:{title,prompt,paths,requires,accept}}. Estimate independent total minutes, integration minutes, extra return probability (0–1) and repair minutes. Name the shared interface, prerequisites and acceptance tests. It starts one or two writers; only the owner submits.";

const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const validLane = (lane: Lane) => text(lane.requires) && text(lane.accept);
const minutes = (value: number) => Number.isFinite(value) && value >= 0;
const scope = (path: string) => typeof path === "string" && isWorkPath(path) && path.trim() === path && !path.includes("\\") &&
  !path.replace(/\/$/, "").split("/").some((part) => !part || part === "." || part === "..");

function parse(input: Input, json: string): Proposal {
  const invalid = new ToolError("invalid", "Invalid split. Use two nonempty, repo-relative path lists and complete lane estimates.", DISPATCH);
  let proposal: Proposal;
  try {
    proposal = JSON.parse(json);
  } catch {
    throw invalid;
  }
  if (!proposal || input.kind !== "write" || input.pr !== undefined || !input.paths?.length || !input.paths.every(scope)) throw invalid;
  const { independent, integration, probability, repair, seam, partner } = proposal;
  if (!minutes(independent) || !minutes(integration) || !minutes(repair) || !minutes(probability) || probability > 1 ||
      !text(seam) || !validLane(proposal) || !partner || !validLane(partner) || !text(partner.title) || !isLine(partner.title, 80) ||
      !text(partner.prompt) || !Array.isArray(partner.paths) || !partner.paths.length || !partner.paths.every(scope) ||
      input.paths.length + partner.paths.length > 50) throw invalid;
  return proposal;
}

export function pays({ independent, integration, probability, repair }: Estimate): boolean {
  return independent / 2 > integration + probability * repair;
}

function brief(lane: Lane, paths: string[], prompt: string) {
  return `${prompt}\nScope: ${paths.join(", ")}. Requires: ${lane.requires}. Acceptance tests: ${lane.accept}.`;
}

export function planSplit(input: Input, enabled: boolean): Plan {
  if (input.split === undefined) return { prompt: input.prompt, ...(input.paths && { paths: input.paths }) };
  const proposal = parse(input, input.split);
  const { partner, seam, independent } = proposal;
  const paths = input.paths!;
  const other = brief(partner, partner.paths, partner.prompt);
  const both = `${brief(proposal, paths, input.prompt)}\nShared interface: ${seam}\n${partner.title}: ${other}`;
  const solo = !enabled ? "split disabled or at capacity" : !pays(proposal) ? "integration and expected repair cost at least half the independent work" :
    sharedPaths(paths, partner.paths)[0].length ? "scopes intersect" : undefined;
  const prompt = solo ? `Own both parts.\n${both}` : `You alone integrate and submit one head. Implement the first part; ${partner.title} supplies the second. Stop at scope drift and request their partial handoff. Before submitting, inspect their patch (attachment_read), acknowledge what you kept in your result and integrate without overwriting existing work. Finish gaps, run both acceptance tests and all required checks together. If the handoff is missing ask_lead before proceeding.\n${both}`;
  const handoff = `Shared interface: ${seam}\n${other}\nStop at scope drift, missing prerequisites or ${(independent * 0.55).toFixed(1)} active minutes; hand off even partial work.`;
  if (Math.max(prompt.length, handoff.length) > 8000) throw new ToolError("invalid", "Shorten the combined split briefs to fit 8000 characters.");
  if (solo) return { prompt, paths: [...new Set([...paths, ...partner.paths])], note: `One writer: ${solo}.` };
  return {
    prompt, paths, partner: { title: partner.title, paths: partner.paths, prompt: handoff },
    note: "Two writers, one integration owner. If the partner fails, recover its partial work for the owner before continuing solo.",
  };
}

export function splitFallback(task: Task, ours: string[], owner: Task | undefined, theirs: string[] | undefined): string | undefined {
  if (!task.integrationOwner) return;
  const inLane = (path: string) => task.paths?.some((pattern) => glob(pattern.replace(/\/$/, "/**"), path));
  if (!owner || owner.taskId !== task.integrationOwner || owner.state === "failed" || owner.state === "cancelled" || !theirs ||
      ours.some((path) => !inLane(path)) || theirs.some(inLane)) {
    return "Stop: scopes collided or ownership cannot be verified. Hand off all partial work now; the integration owner finishes alone. Notify the lead if unreachable.";
  }
}
