// A person's plan hit its usage limit and their work went on on the workspace's key (the node's, or fleetd's computers',
// SessionSummary.keyFallback; the hub's executor `recordKeyFallback`): the thread's account moves to the key, so a
// later limit pauses the key and not the plan, and Usage gets one line saying so, a `usage.key_fallback` event
// (../status/workspace_usage reads them). The move and its words are the hub's (`keyFallbackMove`, imported); once
// recorded, a node's later summaries of the session add nothing. On a team's own machine a thread moves from
// that person's own sign-in, where the machine holds the key.
import { keyFallbackMove } from "fleetd/hub/claude_accounts/fallback";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { SessionSummary } from "fleetd/shared/sessions";
import { jsPrefix } from "fleetd/shared/text";
import type { Clock } from "fleetd/shared/clock";
import { append, type Tx } from "../area.ts";
import { accountOf, heldOn } from "./account_stop.ts";
import { type KeyFallback, signedOutText } from "./signed_out_words.ts";
import { setThreadAccountKey } from "./thread_accounts.ts";

/** Records a session's move to the workspace's key, once; nothing for a session that didn't move. */
export async function recordKeyFallback(tx: Tx, clock: Clock, machineId: string, s: Pick<SessionSummary, "sessionId" | "projectId" | "keyFallback">): Promise<void> {
  const fallback = s.keyFallback;
  if (fallback === undefined) return;
  const [row] = await tx<{ account: string }[]>`select account from thread_accounts where machine_id = ${machineId} and thread_id = ${s.sessionId}`;
  const [person] = await tx<{ name: string }[]>`select name from people where person_id = ${fallback.personId}`;
  const name = person?.name ?? "A member";
  const moved = keyFallbackMove(row?.account, fallback, name);
  if (moved === undefined) return;
  // A team's own machine says so of a thread on that person's own sign-in, and where the key's row says the machine
  // holds the key, as an account an event names counts (./account_stop.ts `ranOn`). On fleetd's computers the move is
  // the service's own.
  if (machineId !== RUNNER_ID) {
    const was = accountOf(row?.account);
    if (was?.person !== fallback.personId || was.provider !== fallback.provider || !(await heldOn(tx, moved.account, machineId))) return;
  }
  // A sign-in removed under running work says so (the hub's words for `why: "signed_out"`).
  const move = (fallback as KeyFallback).why === "signed_out" ? { ...moved, data: { ...moved.data, text: signedOutText(fallback.provider, name) } } : moved;
  await setThreadAccountKey(tx, machineId, s.sessionId, move.account);
  await append(tx, clock, {
    at: fallback.at,
    type: "usage.key_fallback",
    machineId,
    projectId: s.projectId,
    threadId: s.sessionId,
    summary: jsPrefix(move.data.text, 200),
    data: move.data,
  });
}
