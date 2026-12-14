// Who pays for a lead's turn: whoever asked for it. A person's message, steer or scheduled wake runs on their own accounts;
// an order's follow-up on its starter's (the person who asked for the order); anything no person asked for (another
// bot's message, a digest, the bot's own housekeeping) on the hub's (the workspace's key, else the owner's accounts).
// It is read from what dispatch bound to the turn's run (leads/inputs.ts `bindInput`), never from the turn's text or the
// model's calls, and decides only the account: what the turn may do is checked as before.
import type { ProjectRef, ThreadRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { accountFromKey } from "../../shared/account_key.ts";
import { ClaudeAccountStore, type Whose, whoseForTask } from "../claude_accounts/index.ts";
import type { Refusal } from "../claude_accounts/setup.ts";
import { ModelAccountStore, providerOf } from "../model_accounts/index.ts";
import { getOn } from "../people/store.ts";
import type { LeadInput } from "./inputs.ts";

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** A person still on the workspace, as whose work it is; one who left asks for nothing now. */
function personOf(hub: Hub, personId: string | undefined): Whose | undefined {
  if (personId === undefined) return undefined;
  const p = getOn(hub.db.conn, personId);
  return p && !p.removedAt ? { person: personId } : undefined;
}

/** The people who wrote the messages among `ids` of bot `r`'s chat, in order: a person's own, not another bot's. */
function authorsOf(hub: Hub, r: ProjectRef, ids: readonly string[]): string[] {
  const c = chat(hub);
  const people: string[] = [];
  for (const id of ids) {
    const m = c.byId(id);
    if (!m || !same(m.projectRef, r) || m.author !== "human" || !m.person || m.history) continue;
    if (!people.includes(m.person.personId)) people.push(m.person.personId);
  }
  return people;
}

/**
 * Messages `ids` of bot `r`'s chat split by who asked, so each turn answers one person: `now`, the first asker's (with
 * what no person wrote, another bot's, riding along), and `later`, everyone else's, each asked for in a turn of their
 * own, on their own accounts. Every reminder and recovery goes through it. A person's message with no person on it, one
 * the hub's own token wrote (its owner's desktop or CLI), is an asker of its own: its turn is the hub's, as a live one's.
 */
export function byAsker(hub: Hub, r: ProjectRef, ids: readonly string[]): { now: string[]; later: string[]; unnamed: boolean } {
  const c = chat(hub);
  const now: string[] = [];
  const later: string[] = [];
  let first: string | undefined;
  for (const id of ids) {
    const m = c.byId(id);
    const who = m && same(m.projectRef, r) && m.author === "human" && !m.history ? m.person?.personId ?? UNNAMED : undefined;
    if (who !== undefined) first ??= who;
    (who === undefined || who === first ? now : later).push(id);
  }
  return { now, later, unnamed: first === UNNAMED };
}

const UNNAMED = "";

/** The person whose own message among `ids` (of bot `r`'s chat) this turn answers: the first a person wrote. */
function askerOf(hub: Hub, r: ProjectRef, ids: readonly string[]): Whose | undefined {
  return personOf(hub, authorsOf(hub, r, ids)[0]);
}

/** The person who asked for order `id`, or the hub's for a shared one. One whose starter left waits: no one else pays. */
export function orderPayer(hub: Hub, id: string): Whose {
  return whoseForTask(hub.db, new ClaudeAccountStore(hub.db).setup(), id);
}

/** Whether two payers are the same one: a person and the same person, or the hub's and the hub's. */
export const samePayer = (a: Whose, b: Whose) => JSON.stringify(a) === JSON.stringify(b);

/** Why `payer`'s turn can't run on `model` on `machine` now (no account of theirs to run on), or undefined. */
export function payerRefusal(hub: Hub, payer: Whose, model: string | undefined, machine: string): Refusal | undefined {
  try {
    const provider = providerOf(model);
    const setup = provider ? new ModelAccountStore(hub.db, provider).setup() : new ClaudeAccountStore(hub.db).setup();
    const on = setup.runsOn(payer, machine);
    return on.kind === "refused" ? { message: on.message, fix: on.fix } : undefined;
  } catch {
    return undefined;
  }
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
      // A recovery hands the model the person's messages a restart left open: theirs, one person's a turn (`byAsker`).
      // Never another person's: several people's waits. The hub's own token's (no person on it) is the hub's, as in chat.
      const open = [...(input.unanswered ?? []), ...(input.cutOff ?? []), ...(input.asked ?? [])];
      if (open.length === 0) return undefined;
      const { now, later, unnamed } = byAsker(hub, r, open);
      if (later.length > 0) return { removed: true, why: SEVERAL };
      if (unnamed) return { hub: true };
      return askerOf(hub, r, now);
    }
  }
}

const SEVERAL = { message: "Waiting: this turn holds several people's messages, and each runs on its own asker's accounts.", fix: "It goes again one person's at a time." };

/** Whose the turns on `thread` have been so far: the person whose account it runs on, else the hub's. */
export function current(hub: Hub, thread: ThreadRef): Whose {
  const key = new ClaudeAccountStore(hub.db).threadAccountKey(thread.machineId, thread.threadId);
  const account = key && accountFromKey(key.slice(key.indexOf(":") + 1));
  if (account && account.kind === "person") return personOf(hub, account.personId) ?? { removed: true };
  return { hub: true };
}
