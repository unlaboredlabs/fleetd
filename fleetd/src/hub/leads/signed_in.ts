// A lead whose last turn Claude refused for its sign-in (`signed_out` in ./cut_off.ts) carries on by itself once its
// account changes (Settings › AI: a plan on Claude, OpenAI or Google Antigravity, or a workspace key, saved or removed, which leaves the
// owner's subscription or the machine's own login): a wake, once per change, to each lead whose thread's newest end is
// that refusal. Nothing else wakes it, so a sign-in that stays
// broken never loops. Work a refused key stopped mid-way is the usage layer's (hub/usage), which tries it again then too.
import type { Hub } from "../api/hub.ts";
import type { Link } from "../link/server.ts";
import { end, SIGNED_IN_LINE } from "./cut_off.ts";
import { leads } from "./index.ts";
import { leadEndsNewestFirst } from "./start_retry.ts";
import type { StoredLead } from "./stored.ts";
import { threadOf } from "./records.ts";
import { events } from "../store/events.ts";
import type { Usage } from "../usage/service.ts";
import { tasks } from "../tasks/index.ts";

/** Whether the newest end of `lead`'s thread is a turn Claude refused for its sign-in. */
export function signedOut(hub: Hub, lead: StoredLead): boolean {
  for (const e of leadEndsNewestFirst(hub, lead)) {
    const found = end(e, [lead]);
    if (!found) continue;
    if (found.end.kind !== "signed_out") return false;
    // Refused again since, in a turn the usage layer holds (hub/usage): that goes on from there, never twice.
    const held = events(hub).latestOf("thread.usage_limited", threadOf(lead));
    return held === undefined || held.seq < e.seq;
  }
  return false;
}

/** A Claude account was connected again, or one removed: every lead refused for its sign-in carries on, and every task
 * or order waiting for a sign-in (its person's removed) looks again. */
export function signedInAgain(hub: Hub): void {
  // The machines' verdicts hang on which companies the workspace uses (join_uses.ts): one held for Claude's login
  // comes online now that OpenAI or Google runs its bots. Only a link the hub already serves (peek never makes one).
  hub.peek<Link>("link")?.recheckRunners();
  tasks(hub).retrySoon();
  // What a key without credit or one refused stopped is tried again at once (hub/usage/stop.ts).
  void hub.peek<Usage>("usage")?.stopsAgain().catch((error) => console.warn("usage: stopped work wasn't tried again:", error));
  const area = leads(hub);
  for (const lead of area.records.leadsList()) {
    // An order waiting for its payer's account (lead_wakes.ts `wakeOwed`) looks again: it runs now, or keeps waiting.
    area.wakes.wakeOwed(lead.projectRef);
    if (area.usageCleared(lead.projectRef)) void area.switchIfDue(lead.projectRef).catch((error) => console.warn("lead model switch:", error));
    else if (signedOut(hub, lead)) area.wakes.trigger(lead.projectRef, { kind: "line", line: "cut_off", text: SIGNED_IN_LINE });
  }
}
