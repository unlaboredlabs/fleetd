// The hub calls behind a chat's Artifacts, as the desktop makes them: the list with the chat's files (artifacts_list)
// and one artifact at its newest version or another (artifact_get), each read again on artifacts.changed.
import type { HubEvent, ProjectRef } from "../../desktop";
import type { Hub, Result } from "../manage/api";
import type { ArtifactRead, ArtifactSummary, ChatFile } from "./model";

const ref = (p: ProjectRef): ProjectRef => ({ machineId: p.machineId, projectId: p.projectId });
const pkey = (p: ProjectRef): string => `${p.machineId}/${p.projectId}`;
const akey = (p: ProjectRef, name: string, version?: number): string => `${pkey(p)}\0${name}\0${version === undefined ? "cur" : String(version)}`;

const ARTIFACT_TTL_MS = 15_000;

interface CacheEntry<T> {
  readonly value: Result<T>;
  readonly at: number;
}

interface HubArtifactCache {
  readonly list: Map<string, CacheEntry<ArtifactsList>>;
  readonly listPending: Map<string, Promise<Result<ArtifactsList>>>;
  readonly item: Map<string, CacheEntry<ArtifactRead>>;
  readonly itemPending: Map<string, Promise<Result<ArtifactRead>>>;
}

const cacheByHub = new WeakMap<Hub, HubArtifactCache>();
const cacheOf = (hub: Hub): HubArtifactCache => {
  let c = cacheByHub.get(hub);
  if (c === undefined) {
    c = { list: new Map(), listPending: new Map(), item: new Map(), itemPending: new Map() };
    cacheByHub.set(hub, c);
  }
  return c;
};

/** Clears cached artifact lists and reads for a chat (on artifacts.changed, file message, or manual refresh). */
export const invalidateArtifacts = (hub: Hub, p: ProjectRef): void => {
  const c = cacheByHub.get(hub);
  if (c === undefined) return;
  const k = pkey(p);
  c.list.delete(k);
  c.listPending.delete(k);
  const prefix = `${k}\0`;
  for (const key of c.item.keys()) if (key.startsWith(prefix)) c.item.delete(key);
  for (const key of c.itemPending.keys()) if (key.startsWith(prefix)) c.itemPending.delete(key);
};

/** The chat's artifacts and the files sent in it, each newest first. */
export interface ArtifactsList {
  readonly artifacts: readonly ArtifactSummary[];
  readonly files: readonly ChatFile[];
}

export const peekArtifacts = (hub: Hub, p: ProjectRef): Result<ArtifactsList> | undefined => {
  const hit = cacheByHub.get(hub)?.list.get(pkey(p));
  return hit !== undefined && Date.now() - hit.at < ARTIFACT_TTL_MS ? hit.value : undefined;
};

export const listArtifacts = (hub: Hub, p: ProjectRef): Promise<Result<ArtifactsList>> => {
  const c = cacheOf(hub);
  const k = pkey(p);
  const hit = c.list.get(k);
  if (hit !== undefined && Date.now() - hit.at < ARTIFACT_TTL_MS) return Promise.resolve(hit.value);
  const inflight = c.listPending.get(k);
  if (inflight !== undefined) return inflight;
  const run = hub
    .call("artifacts_list", { projectRef: ref(p) })
    .then((r): Result<ArtifactsList> => {
      const res: Result<ArtifactsList> = r.ok ? { ok: true, value: { artifacts: r.output.artifacts, files: r.output.files } } : r;
      if (res.ok) c.list.set(k, { value: res, at: Date.now() });
      return res;
    })
    .finally(() => {
      if (c.listPending.get(k) === run) c.listPending.delete(k);
    });
  c.listPending.set(k, run);
  return run;
};

/** Takes a file out of the chat with its earlier versions, for everyone in it. */
export const removeChatFile = async (hub: Hub, p: ProjectRef, attachmentId: string): Promise<Result<true>> => {
  const r = await hub.call("attachment_remove", { projectRef: ref(p), attachmentId });
  return r.ok ? { ok: true, value: true } : r;
};

export const peekArtifact = (hub: Hub, p: ProjectRef, name: string, version?: number): Result<ArtifactRead> | undefined => {
  const c = cacheByHub.get(hub);
  if (c === undefined) return undefined;
  const hit = c.item.get(akey(p, name, version));
  if (hit !== undefined && (version !== undefined || Date.now() - hit.at < ARTIFACT_TTL_MS)) return hit.value;
  if (version !== undefined) {
    const cur = c.item.get(akey(p, name));
    if (cur !== undefined && cur.value.ok && Date.now() - cur.at < ARTIFACT_TTL_MS && cur.value.value.artifact.version === version) {
      return cur.value;
    }
  }
  return undefined;
};

export const readArtifact = (hub: Hub, p: ProjectRef, name: string, version?: number): Promise<Result<ArtifactRead>> => {
  const cached = peekArtifact(hub, p, name, version);
  if (cached !== undefined) return Promise.resolve(cached);
  const c = cacheOf(hub);
  const k = akey(p, name, version);
  const inflight = c.itemPending.get(k);
  if (inflight !== undefined) return inflight;
  const run = hub
    .call("artifact_get", { projectRef: ref(p), name, ...(version === undefined ? {} : { version }) })
    .then((r): Result<ArtifactRead> => {
      const res: Result<ArtifactRead> = r.ok ? { ok: true, value: { name: r.output.name, artifact: r.output.artifact, content: r.output.content, versions: r.output.versions } } : r;
      if (res.ok) c.item.set(k, { value: res, at: Date.now() });
      return res;
    })
    .finally(() => {
      if (c.itemPending.get(k) === run) c.itemPending.delete(k);
    });
  c.itemPending.set(k, run);
  return run;
};

/** An artifacts.changed for this chat, or a finalized message in it that actually carries a file or artifact. */
export const touchesArtifacts = (event: HubEvent, p: ProjectRef): boolean => {
  if (event.type === "chat.message") {
    const data = event.data as
      | {
          projectRef?: ProjectRef;
          state?: string;
          message?: { attachments?: readonly unknown[]; artifact?: unknown; text?: string };
        }
      | undefined;
    const sameProject =
      event.machineId !== undefined && event.projectId !== undefined
        ? event.machineId === p.machineId && event.projectId === p.projectId
        : data?.projectRef?.machineId === p.machineId && data.projectRef.projectId === p.projectId;
    if (!sameProject) return false;
    // Streaming chunks never add finalized files or artifacts; skip all of them.
    if (data?.state === "streaming") return false;
    const m = data?.message;
    // Oversized messages omit the inline body; reload conservatively on those.
    if (m === undefined) return true;
    if (m.artifact !== undefined) return true;
    if (Array.isArray(m.attachments) && m.attachments.length > 0) return true;
    if (typeof m.text === "string" && m.text.includes("fleetd-block")) return true;
    return false;
  }
  if (event.type !== "artifacts.changed") return false;
  const data = event.data as { projectRef?: ProjectRef } | undefined;
  return data?.projectRef === undefined || (data.projectRef.machineId === p.machineId && data.projectRef.projectId === p.projectId);
};
