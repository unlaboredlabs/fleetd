// A lead whose last turn Claude refused for its sign-in (`signed_out` in ./cut_off.ts) carries on by itself once its
// account changes (Settings › AI: a plan on Claude, OpenAI or Google Antigravity, or a workspace key, saved or removed, which leaves the
// owner's subscription or the machine's own login): a wake, once per change, to each lead whose thread's newest end is
// that refusal. Nothing else wakes it, so a sign-in that stays
// broken never loops.
import type { Hub } from "../api/hub.ts";
import type { Link } from "../link/server.ts";
import { end, SIGNED_IN_LINE } from "./cut_off.ts";
import { leads } from "./index.ts";
import { leadEventsRef, newestFirst } from "./start_retry.ts";
import type { StoredLead } from "./stored.ts";
import { tasks } from "../tasks/index.ts";

/** Whether the newest end of `lead`'s thread is a turn Claude refused for its sign-in. */
export function signedOut(hub: Hub, lead: StoredLead): boolean {
  for (const e of newestFirst(hub, leadEventsRef(hub, lead))) {
    const found = end(e, [lead]);
    if (found) return found.end.kind === "signed_out";
  }
  return false;
}

/** A Claude account was connected again, or one removed: every lead refused for its sign-in carries on, and every task
 * or lead wake waiting for a sign-in (its person's removed) looks again. */
export function signedInAgain(hub: Hub): void {
  // The machines' verdicts hang on which companies the workspace uses (join_uses.ts): one held for Claude's login
  // comes online now that OpenAI or Google runs its bots. Only a link the hub already serves (peek never makes one).
  hub.peek<Link>("link")?.recheckRunners();
  tasks(hub).retrySoon();
  const area = leads(hub);
  for (const lead of area.records.leadsList()) {
    // A wake held for its payer's account (lead_wakes.ts `holdForAccount`) looks again: it runs now, or keeps waiting.
    area.wakes.retryHeld(lead.projectRef);
    if (area.usageCleared(lead.projectRef)) void area.switchIfDue(lead.projectRef).catch((error) => console.warn("lead model switch:", error));
    else if (signedOut(hub, lead)) area.wakes.trigger(lead.projectRef, { kind: "line", line: "cut_off", text: SIGNED_IN_LINE });
  }
}
