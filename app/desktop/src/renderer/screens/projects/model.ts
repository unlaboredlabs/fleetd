// Projects as plain view data, shared with the phone: whether it is archived, the sidebar's default rows, a name the
// hub would take, a delete's words, and the hub tools the project calls go by. Pure, so it is unit-tested.
import type { HubEvent, PersonRef, ProjectSummary } from "../../../shared/contracts";

/** The hub's names for a project's own calls, in one place. */
export const PROJECT_TOOLS = {
  archive: "project_archive",
  approvals: "project_approvals",
  approvalsSet: "project_approvals_set",
  purchases: "project_purchases",
  cardSet: "project_card_set",
  signinsForget: "project_signins_forget",
  asks: "project_asks",
} as const;

/** An archived project keeps its chat, memory and folder; its lead doesn't start until it is brought back. */
export const isArchived = (p: Pick<ProjectSummary, "archivedAt">): boolean => p.archivedAt !== undefined;

/** Who did it, as `me` reads it: "You", or their name. */
const whoDid = (by: Partial<PersonRef>, me: string | undefined): string => (by.personId !== undefined && by.personId === me ? "You" : (by.name ?? ""));

/** What an archived bot's chat says in place of the message field; its lead archives with no person to name. */
export const archivedWords = (p: Pick<ProjectSummary, "archivedBy">, me: string | undefined): string =>
  p.archivedBy === undefined ? "This bot is archived" : `${whoDid(p.archivedBy, me)} archived this bot`;

/** Who deleted a bot, as its project.removed says: a person, or a script's key by its name alone. `bot`: what the bot was called. */
export type Deleter = Pick<PersonRef, "name"> & Partial<PersonRef> & { readonly bot?: string };

/** The person a project.removed names; undefined for a folder that only left its machine. */
export const deleterOf = (event: HubEvent): Deleter | undefined => {
  const { by, title } = (event.data ?? {}) as { by?: Partial<PersonRef>; title?: unknown };
  if (event.type !== "project.removed" || typeof by?.name !== "string" || by.name === "") return undefined;
  return { name: by.name, ...(typeof by.personId === "string" ? { personId: by.personId } : {}), ...(typeof title === "string" ? { bot: title } : {}) };
};

/** What a deleted bot's open chat says in place of the message field. */
export const deletedWords = (by: Deleter | undefined, me: string | undefined): string => (by === undefined ? "This bot was deleted" : `${whoDid(by, me)} deleted this bot`);

/**
 * The sidebar's rows: archived ones left out unless a card in one waits on you (`waits`), the rest in the order they
 * came. The sidebar's order (shell/pins.ts: your pins, then by activity) goes over this.
 */
export const sidebarOrder = <R extends { readonly project: ProjectSummary }>(rows: ReadonlyArray<R>, waits: (row: R) => boolean = () => false): R[] =>
  rows.filter((r) => !isArchived(r.project) || waits(r));

/** As the hub takes a project's name: 1 to 80 characters on one line. */
export const NAME_MAX = 80;

/** Why the hub wouldn't take `name`, in a few words; undefined when it would. An empty box says nothing yet. */
export const nameProblem = (name: string): string | undefined => {
  const t = name.trim();
  if (t.length > NAME_MAX) return `Keep it under ${String(NAME_MAX)} characters`;
  if (/[\r\n]/u.test(name)) return "One line";
  return undefined;
};

/**
 * A project's delete (D287), the same for every project and word for word on the desktop's dialog and the phone's
 * sheet: what is erased, its variables that other bots get included, and the tickbox, off by default, that deletes its
 * folder too. On fleetd's computers (`hosted`) nothing of the bot stays, so there is no box: its folder always goes,
 * and the message says so.
 * `everyone`: who loses it, in a workspace of more than one person (shared/team.ts).
 */
export const deleteWords = (title: string, hosted: boolean, folder: string, everyone?: string): { readonly message: string; readonly folder?: { readonly label: string; readonly note: string } } => {
  const erased = `${everyone === undefined ? `${title}'s` : `${everyone} loses it: its`} chats, agents and settings are deleted, with everything else fleetd keeps for it. Any variables it shares with other bots go with it.`;
  if (hosted) return { message: `${erased} Its folder is deleted too, with every file in it, uncommitted work included. This can't be undone.` };
  return {
    message: `${erased} Its folder stays unless you tick below. This can't be undone.`,
    folder: { label: `Also delete its folder, ${folder}`, note: "Every file in it goes, uncommitted work included." },
  };
};
