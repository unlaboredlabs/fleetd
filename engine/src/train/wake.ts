// The project's lead hears of the train as the hub's train wakes it (its `wakeLead`, a `train` line): a PR merged or
// left the train, a merge refused, a reviewer replaced or given up on. The lines are the hub's (`fleetd/hub/train/events`),
// and the wake is the leads area's, written in the caller's transaction so it goes with what it tells.
import type { ProjectRef } from "fleetd/contracts";
import { trainLine } from "fleetd/hub/api/lead_lines";
import type { Clock } from "fleetd/shared/clock";
import { perInstance, type Service, type Tx } from "../area.ts";
import type { NoLogin } from "../github/login.ts";
import { HEAD_STATES, inTrain, QUEUED_STATES } from "./records.ts";
import { warnHourly } from "./warn.ts";
import { wakeLead } from "../leads/lead_wakes.ts";
import { bySystem, viewing } from "../viewer.ts";

/** Wakes the project's lead with the train's `line`, about the change `about` names when it is about one. */
export const wake = (tx: Tx, clock: Clock, r: ProjectRef, line: string, about?: { workstreamId?: string; changeId?: string; fold?: string }) =>
  wakeLead(tx, clock, r, { ...trainLine(line), ...(about?.fold ? { fold: about.fold } : {}), ...(about?.workstreamId ? { workstreamId: about.workstreamId } : {}), ...(about?.changeId ? { changeId: about.changeId } : {}) });

// Only a self-hosted train uses the computer's login. Check for outstanding notices on its first success after
// startup and after a refusal. A token from gh alone says nothing about whether GitHub takes it.
const login = perInstance(() => ({ working: new Set<string>(), pending: Promise.resolve() }));
const everyWaiting = bySystem("the computer's GitHub sign-in is every bot's, whoever's call finds it changed");

/** One wait per bot, even across repos. The wait and the lead's line commit together, in both directions. */
export async function loginChanged(service: Service, team: string, refusedRepo?: string, failure?: NoLogin): Promise<void> {
  const state = login(service);
  if (!refusedRepo && state.working.has(team)) return;
  if (refusedRepo) state.working.delete(team);
  else state.working.add(team);
  // Several repos can answer at once. A recovery must wait for all the preceding warnings to commit.
  state.pending = state.pending.then(() =>
    viewing(everyWaiting, () => service.db.transaction(team, async (tx) => {
      if (!refusedRepo) {
        const told = await tx<{ ref: ProjectRef }[]>`delete from train_waits where kind = 'gh_login' returning head::jsonb as ref`;
        for (const { ref } of told) await wake(tx, service.clock, ref, "GitHub accepts this computer's sign-in again. The merge train can continue on its own.");
        return;
      }
      const waiting = await inTrain(tx, refusedRepo, [...QUEUED_STATES, ...HEAD_STATES]);
      for (const [bot, changes] of Map.groupBy(waiting, (c) => `${c.projectRef.machineId}/${c.projectRef.projectId}`)) {
        const ref = changes[0]!.projectRef;
        const first = await tx`insert into train_waits (change_id, kind, repo, head, since_ms, state)
          values (${`bot:${bot}`}, 'gh_login', ${refusedRepo}, ${JSON.stringify(ref)}, ${service.clock.now()}, 'told')
          on conflict do nothing returning 1`;
        if (!first.length) continue;
        const prs = changes.map((c) => `#${c.prNumber}`).join(", ");
        const why = failure?.gh === "missing" ? "Install the GitHub CLI (gh)." : "GitHub won't accept this computer's sign-in.";
        const fix = failure?.override ? failure.message
          : `${why} Run \`gh auth login\` on the computer fleetd runs on.`;
        await wake(tx, service.clock, ref, `The merge train has paused for ${refusedRepo} ${prs}. ${fix} The train will continue on its own.`);
      }
    })),
  ).catch((error: unknown) => {
    state.working.delete(team);
    // A missed notice must never turn a successful merge into a refusal.
    warnHourly(service, team, "gh_login", `train: could not report GitHub sign-in: ${(error as Error).message}`);
  });
  return state.pending;
}
