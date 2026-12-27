// The grant checks handlers share, with the same words.
import { type AgentKeyInfo as Caller, type MachineId, OTHER_MEMBER, type PersonId, type Role } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { settingsPath } from "../../shared/settings_path.ts";
import { allows } from "../auth/allows.ts";

/** The fix for a person's device refused an admin write. */
export const REPAIR_FIX =
  `Only the workspace's owners and admins can do this: ask one to do it, or to make you an admin in ${settingsPath()} › ` +
  "People. An admin whose app was paired with less pairs it again with a code from `fleetd pair`.";

export const isHuman = (caller: Caller) => caller.kind === "human";

/** Who a change is by, as the log names them: the person, else the key's name. */
export const whoOf = (caller: Caller): string => caller.person?.name ?? caller.name;

export function forbidden(role: Role, machine?: MachineId): ToolError {
  const message = machine === undefined ? `This key lacks the ${role} role.` : `This key has no ${role} grant on machine ${machine}.`;
  return new ToolError(
    "forbidden",
    message,
    "Ask the workspace admin for a key with that grant (fleetd workspace key create --role … --machines …).",
  );
}

/** `forbidden`, with the re-pair fix when a person's device lacks admin. */
export function refused(caller: Caller, role: Role, machine?: MachineId): ToolError {
  const refusal = forbidden(role, machine);
  return role === "admin" && isHuman(caller) ? new ToolError(refusal.code, refusal.message, REPAIR_FIX) : refusal;
}

/** Throws unless some grant of the caller's gives at least `role` (on `machine`, when named). */
export function requireRole(caller: Caller, role: Role, machine?: MachineId): void {
  if (!allows(caller, role, machine)) throw refused(caller, role, machine);
}

/** Whether the key may read `machine`: the per-item filter for fleet-wide lists. */
export const readable = (caller: Caller, machine: MachineId) => allows(caller, "read", machine);

/** Refuses a message or file its app wrote for `by` when the key is anyone else's; one that names nobody goes as the key's. */
export function requireWriter(caller: Pick<Caller, "person">, by: PersonId | undefined): void {
  if (by === undefined || caller.person?.personId === by) return;
  throw new ToolError("forbidden", "Another member wrote this, so it wasn't sent.", "Sign in as the member who wrote it, then send it again.", OTHER_MEMBER);
}
