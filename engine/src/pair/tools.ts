// Pair a phone (the hub's pair/tools.ts `pair_code_create`): a one-time code for one more device of the caller's
// person, with the link its QR holds.
import type { PairCodeCreateInput, Role } from "fleetd/contracts";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { allowsEverywhere, type Caller, isHuman, type Tx } from "../area.ts";
import { createFor } from "./codes.ts";

/** `url::form_urlencoded::byte_serialize`: space as `+`, `*-._` and alphanumerics kept, the rest `%XX`. */
function formEncode(text: string): string {
  let out = "";
  for (const byte of Buffer.from(text, "utf8")) {
    const c = String.fromCharCode(byte);
    if (/[A-Za-z0-9*\-._]/.test(c)) out += c;
    else if (c === " ") out += "+";
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** `fleetd://pair?hub=<hub, URL-encoded>&code=<code>`: what the QR of Pair a phone holds. */
export const deepLink = (hub: string, code: string) => `fleetd://pair?hub=${formEncode(hub)}&code=${code}`;

/** Where the call came in: the team's own address, `https://<team>.<base>`. */
type At = { hubUrl: string };

/** The most the caller's key may do on every machine: the paired device gets no more. */
const roleEverywhere = (caller: Caller): Role | undefined => (["admin", "operate", "read"] as const).find((role) => allowsEverywhere(caller, role));

/**
 * The app's Pair a phone. The hub checks that a phone can reach the address it hands out; a team's address is
 * public, so here it is always that one, whatever the app sends.
 */
export async function pairCodeCreate(tx: Tx, caller: Caller, _input: PairCodeCreateInput, clock: Clock, at: At) {
  const person = isHuman(caller) ? caller.person : undefined;
  if (!person) throw new ToolError("forbidden", "Only a person's own device pairs a phone.", "Open Pair a phone in the fleetd app.");
  const role = roleEverywhere(caller);
  if (!role) {
    throw new ToolError(
      "forbidden",
      "This device's key reaches only some machines, and a phone paired from it would reach them all.",
      "Pair the phone from a device with a key for every machine.",
    );
  }
  const minted = await createFor(tx, clock.now(), person.personId, role);
  return {
    code: minted.code,
    expiresAt: minted.expiresAt,
    hubUrl: at.hubUrl,
    link: deepLink(at.hubUrl, minted.code),
    next: "Scan the QR with the fleetd app on the phone. The code works once, for 15 minutes.",
  };
}
