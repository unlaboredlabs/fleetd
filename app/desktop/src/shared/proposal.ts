// A lead's proposal for a new project (`project_propose`), read from what its approval card shows: all that approving
// it makes. Pure, and shared with the phone: both cards say the same.
import { repoText } from "./gitHost";
import type { ChatItem, CloneProgressData, ToolPreview } from "./contracts";

export type Proposal = {
  readonly title: string;
  /** The GitHub repo it is cloned from; undefined for a project with none. */
  readonly repo: string | undefined;
  readonly machineId: string;
  readonly path: string;
  /** The id the new bot will have, which its shape and color come from (botLookOf); undefined from an older hub. */
  readonly projectId: string | undefined;
};

/** Undefined for any other card, and for one that can't be read, which shows as any change does. */
export const proposal = (p: ToolPreview): Proposal | undefined => {
  if (p.server !== "fleetd" || p.tool !== "project_propose") return undefined;
  try {
    const input = JSON.parse(p.input) as { title?: unknown; repo?: unknown; machineId?: unknown; path?: unknown; projectId?: unknown } | null;
    if (typeof input?.title !== "string" || typeof input.machineId !== "string" || typeof input.path !== "string") return undefined;
    return { title: input.title, repo: typeof input.repo === "string" ? input.repo : undefined, machineId: input.machineId, path: input.path, projectId: typeof input.projectId === "string" ? input.projectId : undefined };
  } catch {
    return undefined;
  }
};

/**
 * Whether a chat item is the card of a bot whose id is reserved: answered, it stays in the chat and becomes the bot. A
 * card from before that is hidden once answered, as any other. The hub's `visibleChatSql` says the same in SQL.
 */
export const isBotCard = (item: ChatItem): boolean => {
  const shown = item.kind === "command_approval" ? item.permission?.preview : undefined;
  return shown !== undefined && shown.server === "fleetd" && shown.tool === "project_propose" && shown.input.indexOf('"projectId":') >= 0;
};

/**
 * Where a proposed bot is: waiting for the person's answer; approved and being made (its repo may be cloning); there;
 * refused, taken back by the lead, or its turn over; or approved and not made. `approved` is a card from before bots'
 * ids were reserved: nothing says when its bot is there.
 */
export type BotStage = "waiting" | "creating" | "created" | "declined" | "withdrawn" | "expired" | "failed" | "approved";

/** `state` and `by` are the request's (its chat item's); `exists`, whether the bots' list has the reserved id. */
export const botStage = (at: { readonly state: string; readonly by?: string | undefined; readonly reserved: boolean; readonly exists: boolean }): BotStage => {
  if (at.state === "ran") return "created";
  if (at.state === "open") return "waiting";
  if (at.state === "failed") return "failed";
  if (at.state === "approved") return !at.reserved ? "approved" : at.exists ? "created" : "creating";
  if (at.by === "hub") return "expired";
  return at.by === undefined || at.by.startsWith("human:") ? "declined" : "withdrawn";
};

/** The card's word for its stage, where its buttons were; empty while it waits. `percent`: how far a clone is; `who`: the person who answered, on a workspace of several. */
export const botStageWords = (stage: BotStage, repo: string | undefined, percent?: number, who?: string): string => {
  if (stage === "creating") return repo === undefined ? "Creating" : percent === undefined ? "Cloning" : `Cloning ${String(Math.floor(percent))}%`;
  const by = who === undefined ? "" : ` by ${who}`;
  return { waiting: "", created: `Created${by}`, declined: `Declined${by}`, withdrawn: "Withdrawn", expired: "Expired", failed: "Not created", approved: `Approved${by}` }[stage];
};

/** Git counts each part of a clone from 0 again; these are each part's share of the whole. */
const CLONE_SHARES: Partial<Record<CloneProgressData["phase"], readonly [from: number, to: number]>> = { receiving: [0, 80], resolving: [80, 92], checking_out: [92, 99], inspecting: [99, 99] };

/** How far the whole clone is, never less than `seen`, the farthest so far; undefined until git counts. */
export const clonePercent = (at: Pick<CloneProgressData, "phase" | "percent">, seen?: number): number | undefined => {
  const share = CLONE_SHARES[at.phase];
  if (share === undefined) return seen;
  return Math.max(seen ?? 0, Math.floor(share[0] + ((share[1] - share[0]) * Math.min(Math.max(at.percent ?? 0, 0), 100)) / 100));
};

/**
 * What the card's Details list: why the bot wasn't made, if it wasn't, then all that Create makes. `computer`: its name,
 * for its id. While it waits that is where it would start now; Create takes another when that one is offline, and the
 * card then has it.
 */
export const botDetails = (made: Proposal, computer: string, stage: BotStage, why?: string): readonly { readonly label: string; readonly value: string; readonly code?: true }[] => [
  ...(why === undefined || why === "" ? [] : [{ label: "Problem", value: why }]),
  { label: "Name", value: made.title },
  ...(made.repo === undefined ? [] : [{ label: "Repository", value: repoText(made.repo) }]),
  { label: "Folder", value: made.path, code: true as const },
  { label: stage === "waiting" ? "Starts on" : "Computer", value: computer },
  { label: "Open to", value: "Everyone in this workspace" },
];

/** The chats list's line for a chat whose newest message is the card, `item`: its word once it is answered, "Created: Garden". */
export const botLine = (made: Proposal, item: { readonly state: string; readonly by?: string | undefined }): string => {
  const stage = botStage({ state: item.state, by: item.by, reserved: made.projectId !== undefined, exists: false });
  return stage === "waiting" ? "Asks for your approval" : `${botStageWords(stage, made.repo)}: ${made.title}`;
};

/** The buttons, and what the card says to someone who may not answer it. */
export const botCardWords = { yes: "Create", no: "Not now", open: "Open", details: "Details", forbidden: "You can't create bots" } as const;
