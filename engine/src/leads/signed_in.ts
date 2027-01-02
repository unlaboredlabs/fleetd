// A lead whose last turn its model's provider refused for a reason only a person can end (no credit, a key revoked, a
// sign-in gone: src/vault/account_stop.ts; ./follow.ts posts the chat's line and keeps the stop on it) carries on by
// itself once the account answers again: a key or a sign-in saved or removed (src/vault/*_tools.ts), a Test or fleetd's
// own look that passes (src/vault/account_look.ts), or another turn on it that completes (./follow.ts). One wake per
// stop, taken by whichever instance marks its row gone on (`takeStop`). Nothing else wakes it, so an account that stays
// refused never loops: its next refusal is a stop again.
import type { Task } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { eventsFirst, failure, type Service, type Tx } from "../area.ts";
import { stopOf, takeStop } from "../chat/activity.ts";
import { saidStop, state, tellState } from "../chat/messages.ts";
import { forEveryBot } from "../hidden.ts";
import { stoppedOn, waitsOnStop } from "../vault/account_stop.ts";
import type { StoredLead } from "./lead_wakes.ts";
import { leadEnd, leadsList, threadEnds, wakeLead } from "./lead_wakes.ts";
import { leadWorking } from "./mirror.ts";

/** The wake's line of a lead whose account answers again: the refused turn's own input is in its conversation. */
export const ANSWERS_LINE =
  "- The account you run on works again. Your last turn was refused before it could finish, so what is above has no answer yet: answer it, tell the person what came in meanwhile, and carry on from where you were.";

/** Whether the newest end of `lead`'s thread is a turn Claude refused for its sign-in. */
export async function signedOut(tx: Tx, lead: StoredLead): Promise<boolean> {
  for (const e of await threadEnds(tx, lead)) {
    // Matched on the machine its thread runs on: a lead moved off its bot's machine too.
    const found = leadEnd(e, [lead]);
    if (found) return found.end.kind === "signed_out";
  }
  return false;
}

/**
 * Every lead stopped on an account that takes work again carries on, each stop once, and what waits for a model on
 * fleetd's computers looks again, once `tx` commits. `account`: only what stopped on that one, just seen to answer.
 */
export const wakeSignedOut = (tx: Tx, clock: Clock, account?: string): Promise<void> =>
  forEveryBot(tx, "an account that works again is every bot's that runs on it", () => wakeStopped(tx, clock, account));

async function wakeStopped(tx: Tx, clock: Clock, account?: string): Promise<void> {
  for (const lead of await leadsList(tx)) {
    const r = lead.projectRef;
    const stop = await stopOf(tx, r);
    if (!stop) continue;
    const on = stop.stopped?.account;
    if (account !== undefined ? on !== account : on !== undefined && (await stoppedOn(tx, on))) continue;
    // A row from before a stop was kept on it says only that the lead was refused once: its thread's newest end decides.
    if (!stop.stopped && !(await signedOut(tx, lead))) continue;
    await goesOn(tx, clock, r, stop.n);
  }
  // The agents that wait for it in the queue (src/tasks/follow.ts), tried once; the bots stopped by them alone say so.
  for (const r of await saidStop(tx)) await tellState(tx, clock, await state(tx, clock, r, await leadWorking(tx, r)));
  const { retryDue } = await import("../tasks/tasks.ts");
  await retryDue(tx);
  // Now that fleetd's computers hold it: a message, a new bot's intro, or waiting mail held on a model refusal goes in.
  // Read lazily: the chat's area loads this module.
  const [{ sendHeldLater }, { resumeLater }, { wakeMail }] = await Promise.all([
    import("../chat/follow.ts"),
    import("../projects/intro.ts"),
    import("../automations/mail.ts"),
  ]);
  await sendHeldLater(tx, RUNNER_ID);
  await resumeLater(tx);
  await wakeMail(tx, clock);
}

/** The lead of `r` goes on after its stop `n`: one wake, unless another transaction took it, or a turn of it runs, which
 * has what the refused one had. */
export async function goesOn(tx: Tx, clock: Clock, r: StoredLead["projectRef"], n: number): Promise<void> {
  // The team's event counter first: the wake and the state's event take it after the stop's row otherwise.
  await eventsFirst(tx);
  if (!(await takeStop(tx, n))) return;
  const working = await leadWorking(tx, r);
  if (!working) await wakeLead(tx, clock, r, { kind: "line", line: "cut_off", text: ANSWERS_LINE });
  await tellState(tx, clock, await state(tx, clock, r, working));
}

/** Tells the apps of `task`'s bot, when it stopped or goes on with it (`stoppedAgents`). */
export async function tellAgents(tx: Tx, clock: Clock, task: Pick<Task, "projectRef" | "queuedReason">): Promise<void> {
  const r = task.projectRef;
  if (!waitsOnStop(task) && (await saidStop(tx, r)).length === 0) return;
  await tellState(tx, clock, await state(tx, clock, r, await leadWorking(tx, r)));
}

/** An account was connected again, or one removed: the computers without a Claude login wait for one only while
 * it is needed, then `wakeSignedOut`, in a transaction of its own. It never throws. */
export async function signedInAgain(o: { service: Service; team: string; clock: Clock }): Promise<void> {
  try {
    await o.service.db.transaction(o.team, async (tx) => {
      // Read lazily: the link area loads the chat that reads this.
      await (await import("../link/rows.ts")).loginNeeded(tx, o.clock);
      await wakeSignedOut(tx, o.clock);
    });
  } catch (e) {
    console.error(`leads: the leads stopped on their account weren't woken: ${failure(e)}`);
  }
}
