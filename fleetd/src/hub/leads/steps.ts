// Proof by use, its first part: the user steps a lead writes into an order's brief, in the person's words, while its
// bot checks changes on screens (`proofByUse`, off by default). Writers and reviewers get the visible ones; a hidden one
// stays in the hub, so no agent of the order, no PR, commit or repo ever holds it. Only the proof run reads them all,
// through `proofSteps`.
import type { ProjectRef, UserStep, WorkstreamId } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { workstreamGet } from "../orders/workstreams.ts";
import { proofByUseOn } from "../project_lead/store.ts";

export { agentBrief, briefSteps, HIDDEN_MAX, stepsLines, STEPS_HEADING, visibleSteps } from "./steps_text.ts";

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
