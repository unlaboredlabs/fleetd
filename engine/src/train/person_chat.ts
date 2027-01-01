// What the merge train writes in a bot's chat for the person who merges its PRs (the hub's hub/train/hub_host.ts
// `readyToMerge` and `mergeOver`): the moment a Change is theirs to merge, once, as the lead's message with the PR's card,
// whose button merges it; and, once a PR merged or closed, nothing it asked about merging it waits any more.
import type { Change, ProjectRef } from "fleetd/contracts";
import { readySource, readyText } from "fleetd/hub/train/ready_text";
import type { Clock } from "fleetd/shared/clock";
import type { Service, Tx } from "../area.ts";
import { ensureChat } from "../chat/flow.ts";
import * as messages from "../chat/messages.ts";
import { ports } from "../chat/ports.ts";
import { leadWorking } from "../leads/mirror.ts";

/** Says the Change is ready and the person's to merge; the same patch is said once. `checked`: checks ran on it and passed; `body`: its description. */
export async function sayReady(tx: Tx, service: Service, change: Change, title: string, checked: boolean, body: string | null | undefined): Promise<void> {
  const { clock } = service;
  await ensureChat(tx, clock, change.projectRef);
  const text = readyText(change.repo, change.prNumber, title, checked, body);
  // With the chat's attachments, as a lead's own message has them: its parts carry the card the apps draw the button on.
  await messages.add(tx, clock, change.projectRef, { author: "lead", text, source: readySource(change) }, ports(service).attachments);
}

/** A PR merged, by whoever, or closed: what its chat still asks about merging it is over, and the chat waits on no one for it. */
export async function mergeOver(tx: Tx, clock: Clock, r: ProjectRef, prNumber: number, prUrl: string): Promise<void> {
  if (!(await messages.mergeOver(tx, clock, r, prNumber, prUrl))) return;
  await messages.tellState(tx, clock, await messages.state(tx, clock, r, await leadWorking(tx, r)));
}
