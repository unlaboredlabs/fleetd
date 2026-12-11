// Proof by use, its first part: the user steps a lead writes into an order's brief, in the person's words, while its
// bot checks changes on screens (`proofByUse`, off by default). Writers and reviewers get the visible ones; a hidden one
// stays in the hub, so no agent of the order, no PR, commit or repo ever holds it. Only the proof run reads them all,
// through `proofSteps`.
import type { Brief, ProjectRef, UserStep, WorkstreamId } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { proofByUseOn } from "../project_lead/store.ts";

/** The most steps a brief may hide from its writers and reviewers. */
export const HIDDEN_MAX = 2;

/** The heading the visible steps go under, in a task's or a reviewer's prompt. */
export const STEPS_HEADING = "A user will try this before it merges:";

/** The steps a writer and reviewers see: every one not hidden, as its text. */
export const visibleSteps = (brief: Brief | undefined | null): string[] => (brief?.steps ?? []).filter((s) => s.hidden !== true).map((s) => s.text);

/** The brief as its order's agents get it: without its hidden steps, so no prompt, PR or repo ever holds one. */
export function agentBrief(brief: Brief): Brief {
  if (brief.steps === undefined) return brief;
  const { steps, ...rest } = brief;
  const shown = steps.filter((s) => s.hidden !== true);
  return shown.length === 0 ? rest : { ...rest, steps: shown };
}

/** The visible steps as a prompt's lines under `STEPS_HEADING`, numbered; none without any. */
export function stepsLines(brief: Brief | undefined | null): string[] {
  const shown = visibleSteps(brief);
  return shown.length === 0 ? [] : [STEPS_HEADING, ...shown.map((t, i) => `${i + 1}. ${t.trim()}`)];
}

/** What a brief's tool call keeps: its steps trimmed, `hidden: false` dropped, none at all while the bot's switch is off. */
export function briefSteps(brief: Brief, on: boolean): { brief: Brief; dropped: boolean } {
  const { steps, ...rest } = brief;
  if (steps === undefined) return { brief, dropped: false };
  if (!on) return { brief: rest, dropped: true };
  const kept: UserStep[] = steps.map((s) => (s.hidden === true ? { text: s.text.trim(), hidden: true } : { text: s.text.trim() }));
  const hidden = kept.filter((s) => s.hidden).length;
  if (hidden > HIDDEN_MAX) throw new ToolError("invalid", `${hidden} steps are hidden; hide ${HIDDEN_MAX} at most, so writers see what a user will try.`);
  if (kept.some((s) => s.text === "")) throw new ToolError("invalid", "A step has no words.");
  return { brief: { ...rest, steps: kept }, dropped: false };
}

/** Whether the bot's changes are checked on screens before they merge. */
export const proofOn = (hub: Hub, r: ProjectRef) => proofByUseOn(hub.db.conn, r);

/**
 * Every step of an order, hidden ones too, for the proof run alone: null while its bot's switch is off, or when it
 * has none. Never put what this returns in a task's prompt, a PR or a commit.
 */
export function proofSteps(hub: Hub, workstreamId: WorkstreamId): UserStep[] | null {
  const w = workstreamGet(hub.db.conn, workstreamId);
  const steps = w?.brief?.steps;
  if (!w || !steps || steps.length === 0 || !proofOn(hub, w.projectRef)) return null;
  return steps.map((s) => ({ ...s }));
}
