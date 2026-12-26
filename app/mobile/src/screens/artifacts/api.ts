// The hub calls behind a chat's Artifacts, as the desktop makes them: the list with the chat's files (artifacts_list)
// and one artifact at its newest version or another (artifact_get), each read again on artifacts.changed.
import type { HubEvent, ProjectRef } from "../../desktop";
import type { Hub, Result } from "../manage/api";
import { ProjectReads, ref, sameProject } from "../manage/projectReads";
import type { ArtifactRead, ArtifactSummary, ChatFile } from "./model";

const lists = new ProjectReads<Result<ArtifactsList>>();
const items = new ProjectReads<Result<ArtifactRead>>((r) => (r.ok ? r.value.artifact.version : undefined));

/** Clears cached artifact lists and reads for a chat (on artifacts.changed, file message, or manual refresh). */
export const invalidateArtifacts = (hub: Hub, p: ProjectRef): void => {
  lists.drop(hub, p);
  items.drop(hub, p);
};

/** The chat's artifacts and the files sent in it, each newest first. */
export interface ArtifactsList {
  readonly artifacts: readonly ArtifactSummary[];
  readonly files: readonly ChatFile[];
}

export const peekArtifacts = (hub: Hub, p: ProjectRef): Result<ArtifactsList> | undefined => lists.peek(hub, p);

export const listArtifacts = (hub: Hub, p: ProjectRef): Promise<Result<ArtifactsList>> =>
  lists.read(hub, p, async () => {
    const r = await hub.call("artifacts_list", { projectRef: ref(p) });
    return r.ok ? { ok: true, value: { artifacts: r.output.artifacts, files: r.output.files } } : r;
  });

/** Takes a file out of the chat with its earlier versions, for everyone in it. */
export const removeChatFile = async (hub: Hub, p: ProjectRef, attachmentId: string): Promise<Result<true>> => {
  const r = await hub.call("attachment_remove", { projectRef: ref(p), attachmentId });
  return r.ok ? { ok: true, value: true } : r;
};

export const peekArtifact = (hub: Hub, p: ProjectRef, name: string, version?: number): Result<ArtifactRead> | undefined => items.peek(hub, p, name, version);

export const readArtifact = (hub: Hub, p: ProjectRef, name: string, version?: number): Promise<Result<ArtifactRead>> => {
  const ask = async (): Promise<Result<ArtifactRead>> => {
    const r = await hub.call("artifact_get", { projectRef: ref(p), name, ...(version === undefined ? {} : { version }) });
    return r.ok ? { ok: true, value: { name: r.output.name, artifact: r.output.artifact, content: r.output.content, versions: r.output.versions } } : r;
  };
  return items.read(hub, p, ask, { item: name, version });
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
    const mine =
      event.machineId !== undefined && event.projectId !== undefined
        ? event.machineId === p.machineId && event.projectId === p.projectId
        : sameProject(data?.projectRef, p);
    if (!mine) return false;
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
  return data?.projectRef === undefined || sameProject(data.projectRef, p);
};

/** What useProjectRead needs of the chat's artifacts. */
export const artifactsOf = { touches: touchesArtifacts, invalidate: invalidateArtifacts };
