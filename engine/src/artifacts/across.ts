// Reads of another bot's artifacts and files (the hub's artifacts/across.ts): a lead or agent of one bot reads a
// report or file of another bot of the same workspace, as a hand-off between their leads points to it
// (`artifact:<bot>/<name>`, or the file's own id `F12`). Only the team's own rows: another team's bot or file is never
// found, by row security. A bot is readable from another when it is shown (not archived, not a checkout another bot
// holds) and every person who reads the reader's machine reads its machine too (`peopleSee`). One hidden from whoever is
// looking (src/viewer.ts) is answered as one that doesn't exist, by its name and its id alike. Each such read is a line
// of the workspace's audit log, `bot.read`.
import type { ProjectRef } from "fleetd/contracts";
import { slugOr } from "fleetd/hub/projects/adding";
import type { LeadCaller } from "fleetd/hub/lead_calls/types";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import type { Tx } from "../area.ts";
import { audit } from "../audit/record.ts";
import { hiddenHere, sees } from "../hidden.ts";
import { peopleSee } from "../keys/index.ts";
import { kept, projectTitle, shownTitles } from "../projects/store.ts";
import { botKey } from "../viewer.ts";

export type Bot = ProjectRef & { title: string };

const same = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** An artifact_read name, `<bot>/<name>` or `<name>`: the bot it names, if any, and the artifact's own name. */
export function splitRef(ref: string): { bot?: string; name: string } {
  const at = ref.indexOf("/");
  return at < 0 ? { name: ref } : { bot: ref.slice(0, at), name: ref.slice(at + 1) };
}

const noAccess = (title: string) =>
  new ToolError("forbidden", `${title} is archived, or its people can't see it from this bot: its items aren't readable here.`, "Ask its lead with project_message to send what you need.");

const noBot = (name: string) => new ToolError("not_found", `No bot ${name} in this workspace.`, NAME_IT);
const NAME_IT = "Name it by its id, from factory_status.";

/** The bot `name` names in this workspace, by its id or its title as lowercase hyphen-words (`acme-tools`). */
export async function botNamed(tx: Tx, name: string): Promise<Bot> {
  const hidden = await hiddenHere(tx);
  const all = (await shownTitles(tx)).filter((p) => !hidden.bots.has(botKey(p)));
  const byId = all.filter((p) => p.projectId === name);
  const found = byId.length > 0 ? byId : all.filter((p) => slugOr(p.title ?? "", "") === name.toLowerCase());
  if (found.length === 0) throw noBot(name);
  if (found.length > 1) throw new ToolError("invalid", `${found.length} bots are called ${name}.`, NAME_IT);
  const p = found[0] as Bot;
  return { machineId: p.machineId, projectId: p.projectId, title: p.title ?? p.projectId };
}

/** Refuses `source` to a reader of bot `reader` unless it is shown and its people may see it from there. */
export async function mayRead(tx: Tx, reader: ProjectRef, source: ProjectRef): Promise<Bot> {
  if (!(await sees(tx, source))) throw noBot(source.projectId);
  const title = (await projectTitle(tx, source)) ?? source.projectId;
  const shown = (await shownTitles(tx)).some((p) => same(p, source));
  if (!shown || (await kept(tx, source))?.archivedAt !== undefined || !(await peopleSee(tx, reader.machineId, source.machineId))) throw noAccess(title);
  return { ...source, title };
}

/** Who read it, as the log names them: a task by its title, a lead as its bot's lead. */
async function reader(tx: Tx, caller: LeadCaller, botTitle: string): Promise<string> {
  if (caller.agent.kind === "task") {
    const n = Number.parseInt(caller.agent.taskId.slice(1), 10) || 0;
    const [row] = await tx<{ title: string | null }[]>`select data ->> 'title' as title from tasks where n = ${n}`;
    if (row?.title) return row.title;
  }
  return `${botTitle}'s lead`;
}

/** The audit line of one cross-bot read: `target` is the artifact's name or the file's id. */
export async function logRead(
  tx: Tx,
  clock: Clock,
  caller: LeadCaller,
  source: Bot,
  target: string,
  data: { artifact?: string; version?: number; attachmentId?: string },
): Promise<void> {
  const from = caller.projectRef;
  const fromTitle = (await projectTitle(tx, from)) ?? from.projectId;
  await audit(tx, clock, {
    kind: "bot.read",
    actor: { kind: "agent", name: await reader(tx, caller, fromTitle) },
    bot: source,
    target,
    summary: `Read ${target} of ${source.title} from ${fromTitle}`,
    data: { fromMachineId: from.machineId, fromProjectId: from.projectId, ...data },
  });
}
