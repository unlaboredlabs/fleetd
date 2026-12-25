// Whether a bot is stopped until a person acts: its lead, or an agent of its, has work waiting on a login the model
// provider refused for something only they can end (./stop.ts). Read off the usage layer as it stands, never kept: it is
// over the moment that login is taken again. A bot with nothing waiting isn't stopped, whatever its login's state.
import { accountFromKey } from "../../shared/account_key.ts";
import type { ModelStop, ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { leads } from "../leads/index.ts";
import { signedOut } from "../leads/signed_in.ts";
import { threadOf } from "../leads/stored.ts";
import { runningLogin } from "../leads/usage.ts";
import { TaskRecords } from "../tasks/records.ts";
import { tasks } from "../tasks/index.ts";
import type { Usage } from "./service.ts";
import { stopLine } from "./stop.ts";

/** `label` is the chat's whole sentence. `person` is whose own sign-in it is; without one it is the workspace's to fix. */
export type Stopped = { stop: ModelStop; since: string; label: string; person?: string };

/** What a chat keeps of a refusal the usage layer doesn't hold: a run that never started for its sign-in. */
export type Kept = { stop: ModelStop; at: string; label: string };

/** How many waiting agents a bot are looked through for one that is stopped. */
const AGENTS = 50;

const ownerOf = (account: string | undefined) => account?.slice(account.indexOf(":") + 1);
/** Of any of a person's accounts: a second one's key has its own ending. */
const personOf = (account: string | undefined) => {
  const owner = accountFromKey(ownerOf(account) ?? "");
  return owner?.kind === "person" ? { person: owner.personId } : {};
};
const stopped = (found: { stop: ModelStop; since: string }, account: string | undefined): Stopped => ({
  ...found,
  label: stopLine(found.stop, ownerOf(account) === "hub"),
  ...personOf(account),
});

export function stoppedNow(hub: Hub, r: ProjectRef, kept?: Kept): Stopped | undefined {
  const lead = kept && leads(hub).records.leadGet(r);
  if (kept && lead && !lead.removed && signedOut(hub, lead)) {
    return { stop: kept.stop, since: kept.at, label: kept.label, ...personOf(runningLogin(hub, threadOf(lead)).account) };
  }
  return onStoppedLogin(hub, r);
}

function onStoppedLogin(hub: Hub, r: ProjectRef): Stopped | undefined {
  const usage = hub.peek<Usage>("usage");
  if (!usage?.anyStop()) return undefined;
  const lead = leads(hub).records.leadGet(r);
  if (lead && !lead.removed) {
    const thread = threadOf(lead);
    const { account } = runningLogin(hub, thread);
    const found = usage.stopOn(thread.machineId, account);
    if (found && (usage.parkedOf(thread)?.stop || usage.isProbe(thread, account) || leads(hub).wakes.waitsOnLogin(r))) return stopped(found, account);
  }
  for (const state of ["idle", "queued", "running"] as const) {
    for (const task of TaskRecords.list(hub.db.conn, { projectRef: r, state, limit: AGENTS })) {
      const on = tasks(hub).stoppedOn(task);
      if (on) return stopped(on.found, on.account);
    }
  }
  return undefined;
}
