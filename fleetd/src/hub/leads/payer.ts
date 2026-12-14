// Who pays for a lead's turn: whoever asked for it. A person's message, steer or scheduled wake runs on their own accounts;
// an order's follow-up on its starter's (the person who asked for the order); anything no person asked for (another
// bot's message, a digest, the bot's own housekeeping) on the hub's (the workspace's key, else the owner's accounts).
// It is read from what dispatch bound to the turn's run (leads/inputs.ts `bindInput`), never from the turn's text or the
// model's calls, and decides only the account: what the turn may do is checked as before.
import type { ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { ClaudeAccountStore, type Whose, whoseForTask } from "../claude_accounts/index.ts";
import { getOn } from "../people/store.ts";
import type { LeadInput } from "./inputs.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** A person still on the workspace, as whose work it is; one who left asks for nothing now. */
function personOf(hub: Hub, personId: string | undefined): Whose | undefined {
  if (personId === undefined) return undefined;
  const p = getOn(hub.db.conn, personId);
  return p && !p.removedAt ? { person: personId } : undefined;
}

/** The person whose own message among `ids` (of bot `r`'s chat) this turn answers: the first a person wrote. */
function askerOf(hub: Hub, r: ProjectRef, ids: readonly string[]): Whose | undefined {
  const c = chat(hub);
  for (const id of ids) {
    const m = c.byId(id);
    if (!m || !same(m.projectRef, r) || m.author !== "human" || !m.person || m.history) continue;
    return personOf(hub, m.person.personId);
  }
  return undefined;
}

/** The person who asked for order `id`, or the hub's for a shared one. */
function orderPayer(hub: Hub, id: string): Whose {
  const setup = new ClaudeAccountStore(hub.db).setup();
  const whose = whoseForTask(hub.db, setup, id);
  // An order whose starter left asks for nothing now: no one else's account runs it, the hub's does.
  return "removed" in whose ? { hub: true } : whose;
}

/**
 * Whose a lead's turn of bot `r` is, from its run's bound `input`; undefined when the input says nothing of who asked
 * (a retry, a usage "continue"), and the thread goes on as whose it already is (`current`).
 */
export function turnPayer(hub: Hub, r: ProjectRef, input: LeadInput | undefined): Whose | undefined {
  if (input === undefined) return undefined;
  switch (input.kind) {
    case "chat":
      return askerOf(hub, r, input.messageIds) ?? { hub: true };
    case "steer":
    // A wake a person scheduled on the lead's thread is their ask too: never the workspace's key or the owner's.
    case "wake":
      return personOf(hub, input.personId) ?? { hub: true };
    case "order":
      return orderPayer(hub, input.workstreamId);
    case "background": {
      // A follow-up of one person's orders is theirs; of several people's, or none, the hub's.
      const payers = new Set((input.continuations ?? []).map((id) => JSON.stringify(orderPayer(hub, id))));
      return payers.size === 1 ? (JSON.parse([...payers][0]!) as Whose) : { hub: true };
    }
    case "unknown": {
      // A recovery hands the model the person's messages a restart left open: theirs.
      const open = [...(input.unanswered ?? []), ...(input.cutOff ?? [])];
      return open.length > 0 ? askerOf(hub, r, open) : undefined;
    }
  }
}

/** Whose the turns on `thread` have been so far: the person whose account it runs on, else the hub's. */
export function current(hub: Hub, thread: ThreadRef): Whose {
  const account = new ClaudeAccountStore(hub.db).threadAccount(thread.machineId, thread.threadId);
  return (account?.kind === "person" && personOf(hub, account.personId)) || { hub: true };
}
