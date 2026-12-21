// The hub call behind a project's DMs between agents, as the desktop makes it: agent_messages, a page at a time,
// newest first, the older ones from before the oldest shown. Read-only: there is no call that changes a DM.
import type { ProjectRef } from "../../desktop";
import type { Hub, Result } from "../manage/api";
import { DM_PAGE, type DmPage } from "./model";

const ref = (p: ProjectRef): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });

const DM_TTL_MS = 10_000;
const firstPageCache = new WeakMap<Hub, Map<string, { value: Result<DmPage>; at: number }>>();
const dmKey = (p: ProjectRef): string => `${p.machineId}/${p.projectId}`;

export const peekDms = (hub: Hub, p: ProjectRef): Result<DmPage> | undefined => {
  const hit = firstPageCache.get(hub)?.get(dmKey(p));
  if (hit === undefined || Date.now() - hit.at > DM_TTL_MS) return undefined;
  return hit.value;
};

export const invalidateDms = (hub: Hub, p: ProjectRef): void => {
  firstPageCache.get(hub)?.delete(dmKey(p));
};

export const readDms = async (hub: Hub, p: ProjectRef, before?: string, limit = DM_PAGE): Promise<Result<DmPage>> => {
  const r = await hub.call("agent_messages", { projectRef: ref(p), limit, ...(before === undefined ? {} : { before }) });
  const out: Result<DmPage> = r.ok ? { ok: true, value: { messages: r.output.messages, more: r.output.more, total: r.output.total } } : r;
  if (before === undefined && limit === DM_PAGE && out.ok) {
    let map = firstPageCache.get(hub);
    if (map === undefined) {
      map = new Map();
      firstPageCache.set(hub, map);
    }
    map.set(dmKey(p), { value: out, at: Date.now() });
  }
  return out;
};
