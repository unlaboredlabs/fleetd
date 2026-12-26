// The account a thread's event counts for: the one on record for the thread (`thread_accounts`, written where its turns
// are sent), else its model's own login on the machine. A turn still under way as its thread moves to another account
// ends on the one it began on, which its event names: that one counts when its row says the event's machine holds it
// (`sealedOn`). Any other account an event names counts for none, the thread's own neither.
import type { Hub } from "../api/hub.ts";
import { ClaudeAccountStore } from "../claude_accounts/index.ts";
import { ModelAccountStore, providerFor } from "../model_accounts/index.ts";

/** `named`: the account the event names; `recorded`: the one on record (none: the machine's own login); `held`: whether
 * an account's row says the event's machine holds it. `null`: the event counts for none. */
export function ranOn(named: unknown, recorded: string | undefined, held: (key: string) => boolean): string | undefined | null {
  if (typeof named !== "string" || named === recorded) return recorded;
  return held(named) ? named : null;
}

/** Whether the row of the account `key` (thread_accounts') says `machineId` holds it. A machine's own login and an
 * added endpoint have no row. */
export function heldOn(hub: Hub, key: string, machineId: string): boolean {
  const [name, person] = key.split(":");
  const personal = person !== undefined && person !== "hub";
  const provider = personal ? providerFor(name!) : undefined;
  if (personal && !provider) return false;
  const sealedOn = provider ? new ModelAccountStore(hub.db, provider).subscription(person!)?.sealedOn : new ClaudeAccountStore(hub.db).sealedOn(key);
  return sealedOn?.some((s) => s.machineId === machineId) === true;
}
