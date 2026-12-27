// `people.changed` (the hub's people/events.ts): a row of the transaction that made the change, so the change and
// its event commit together. Its NOTIFY is what makes every instance read the team's people again: an app goes
// back to hub_info and people_list, and an instance checks the keys of its own sockets of that team.
import type { PeopleChange, PeopleChangedData, PersonRef, ProjectRef } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { append, type Tx } from "../area.ts";
import { eventLine } from "../audit/events.ts";

/** `people.changed` about `person`, by `by`. */
export const change = (change: PeopleChange, person: PersonRef, by: PersonRef | undefined): PeopleChangedData => ({
  ...(by === undefined ? {} : { by }),
  change,
  person,
});

/** Appends `people.changed`, its data's keys in the hub's order: change, person, by, inviteId, keyId. */
export async function announce(tx: Tx, now: number, data: PeopleChangedData, summary: string): Promise<void> {
  const ordered: Record<string, unknown> = { change: data.change, person: data.person };
  if (data.by !== undefined) ordered.by = data.by;
  if (data.inviteId !== undefined) ordered.inviteId = data.inviteId;
  if (data.keyId !== undefined) ordered.keyId = data.keyId;
  const event = { at: isoMs(now), type: "people.changed", summary, data: ordered };
  await append(tx, { now: () => now }, event);
  // Joining is a line of the audit log (the rest are their tools' lines).
  await eventLine(tx, { now: () => now }, event);
}

/**
 * Appends `project.access`: who may see the bot changed (it was limited, opened to everyone, or a person was put on it
 * or taken off). Written in the transaction of that change, after it. Every instance then reads what each of its
 * sockets may see, and sends a fresh snapshot to those it changed for. It says neither who nor by whom.
 */
export async function accessChanged(tx: Tx, now: number, r: ProjectRef, limited: boolean): Promise<void> {
  const projectRef = { machineId: r.machineId, projectId: r.projectId };
  await append(tx, { now: () => now }, { at: isoMs(now), type: "project.access", ...projectRef, summary: limited ? "The bot is for chosen people" : "The bot is open to everyone", data: { projectRef, limited } });
}
