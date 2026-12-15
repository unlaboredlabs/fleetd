// Reading another bot's items (artifact_read, attachment_read) from a lead or task of this bot. A bot is named as in a
// link `artifact:<bot>/<name>`: its bot id, or its title in lowercase hyphen-words (`unlabored-labs`, botSlug in the
// apps' shared artifactTarget.ts, which the chats read links with). It is readable
// when it is on this workspace, not archived, and every person who sees the reading bot sees it too: each live person
// key that reads the reader's machine also reads the source's. Each such read is an audit row (`bot.read`).
import { botSlug } from "../../../../app/desktop/src/shared/artifactTarget.ts";
import type { ProjectRef, ProjectSummary } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { Hub } from "../api/hub.ts";
import { auditLog } from "../audit/store.ts";
import { allows, info, type KeyRow } from "../auth/index.ts";
import type { LeadCaller } from "../lead_calls/types.ts";
import { isProject } from "../project_lead/bridge.ts";
import { store } from "../store/hub_store.ts";

const refOf = (p: ProjectRef): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });
export const sameBot = (a: ProjectRef, b: ProjectRef) => a.machineId === b.machineId && a.projectId === b.projectId;

/** `<bot>/<name>`, split; a bare name has no bot. */
export function splitRef(ref: string): { bot?: string; name: string } {
  const at = ref.lastIndexOf("/");
  return at < 0 ? { name: ref } : { bot: ref.slice(0, at), name: ref.slice(at + 1) };
}

/** The bot `name` names on this workspace, archived ones too (mayRead refuses them): by bot id, else by its link name. */
export function botNamed(hub: Hub, name: string): ProjectSummary {
  const all = store(hub).projectsShown();
  const byId = all.filter((p) => p.projectId === name);
  const found = byId.length > 0 ? byId : all.filter((p) => botSlug(p.title) === name.toLowerCase());
  if (found.length === 0) {
    throw new ToolError("not_found", `No bot ${name} in this workspace.`, "Name it as its links do, or by its bot id from factory_status.");
  }
  if (found.length > 1) throw new ToolError("invalid", `${found.length} bots are called ${name}.`, "Name it by its bot id, from factory_status.");
  return found[0] as ProjectSummary;
}

/** Whether every person who sees `reader` sees `source` too: each live person key reading one machine reads the other. */
export function peopleSee(hub: Hub, reader: ProjectRef, source: ProjectRef): boolean {
  return machineAccess(hub, reader, source.machineId, "read");
}

export function machineAccess(hub: Hub, reader: ProjectRef, machine: string, role: "read" | "operate"): boolean {
  if (reader.machineId === machine) return true;
  const rows = hub.db.conn
    .query<KeyRow, []>(
      `SELECT k.key_id, k.name, k.kind, k.prefix, k.grants, k.created_ms, k.last_used_ms, k.revoked_ms,
         p.person_id, p.name AS person_name, p.role AS person_role, p.removed_ms IS NOT NULL AS person_removed
       FROM agent_keys k LEFT JOIN people p ON p.person_id = k.person_id
       WHERE k.kind = 'human' AND k.revoked_ms IS NULL AND (p.person_id IS NULL OR p.removed_ms IS NULL)`,
    )
    .all();
  return rows.every((row) => {
    const key = info(row);
    if (allows(key, "read", reader.machineId) && !allows(key, "read", machine)) return false;
    return role === "read" || !allows(key, "operate", reader.machineId) || allows(key, "operate", machine);
  });
}

/** Refuses `source` to `reader` when it is archived or the reader's people can't see it. */
export function mayRead(hub: Hub, reader: ProjectRef, source: ProjectRef): void {
  if (isProject(hub.db.conn, source, false) && peopleSee(hub, reader, source)) return;
  const title = store(hub).projectGet(source)?.title ?? source.projectId;
  throw new ToolError(
    "forbidden",
    `${title} is archived, or its people can't see it from this bot: its items aren't readable here.`,
    `Ask its lead with project_message to send what you need.`,
  );
}

/** The audit row of a read of `source`'s `target` (an artifact's name, a file's id) by `caller`. */
export function logRead(hub: Hub, caller: LeadCaller, source: ProjectRef, target: string, data: Record<string, unknown>): void {
  const st = store(hub);
  const reader = st.projectGet(caller.projectRef)?.title ?? caller.projectRef.projectId;
  const title = st.projectGet(source)?.title ?? source.projectId;
  const who = caller.agent.kind === "task" ? `An agent of ${reader}` : `The lead of ${reader}`;
  auditLog(hub).record({
    kind: "bot.read",
    actor: { kind: "agent", name: who },
    bot: { ...refOf(source), name: title },
    target,
    summary: `Read ${target} of ${title} from ${reader}`,
    data: { from: refOf(caller.projectRef), ...data },
  });
}
