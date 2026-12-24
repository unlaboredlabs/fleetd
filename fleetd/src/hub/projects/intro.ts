import type { ProjectAddedData, ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { ensure } from "../chat/flow.ts";
import { chat } from "../chat/index.ts";
import { leads } from "../leads/index.ts";
import { prompts } from "../prompts/store.ts";
import { store } from "../store/hub_store.ts";
import { saysHello } from "./hello.ts";

type Hello = NonNullable<ProjectAddedData["hello"]>;

const pendingRepos = (hub: Hub) => hub.area("intro_pending_repos", () => new Map<string, number>());
const botKey = (r: ProjectRef) => `${r.machineId}/${r.projectId}`;

export async function trackRepoAdd<Result>(hub: Hub, r: ProjectRef, work: Promise<Result>): Promise<Result> {
  const pending = pendingRepos(hub);
  const key = botKey(r);
  pending.set(key, (pending.get(key) ?? 0) + 1);
  try {
    return await work;
  } finally {
    const remaining = pending.get(key)! - 1;
    if (remaining) pending.set(key, remaining);
    else {
      pending.delete(key);
      if (!store(hub).projectGet(r)?.repos?.length) void resumeIntro(hub, r);
    }
  }
}

function repoFailed(hub: Hub, r: ProjectRef): boolean {
  if (pendingRepos(hub).has(botKey(r))) return false;
  return !!hub.db.conn.query(
    `SELECT 1 FROM events WHERE machine_id = ?1 AND json_extract(data, '$.projectId') = ?2
     AND type = 'chat.activity' AND json_extract(data, '$.data.kind') = 'repo'
     AND json_extract(data, '$.data.tone') = 'warning' LIMIT 1`,
  ).get(r.machineId, r.projectId);
}

export async function startIntro(hub: Hub, r: ProjectRef, hello: Hello, waitForRepo = false, again = false): Promise<void> {
  try {
    const project = store(hub).projectGet(r);
    if (!project || (waitForRepo && !project.repos?.length && !repoFailed(hub, r))) return;
    await ensure(hub, r);
    if (chat(hub).held(r).length) return;
    const text = prompts(hub.db).current(r).render("lead.intro", {
      project: project.title,
      which: hello === "first" ? "the first bot in this workspace" : "a later bot in this workspace",
    });
    const out = await leads(hub).autoStart(r, text);
    if (out.kind === "started") saysHello(hub, r, out.lead.threadId);
    if (out.kind === "held" && !again) {
      const detail = leads(hub).noModel(r) ? "Switch on a model and I’ll start." : leads(hub).blocker() === "model" ? "Connect a model and I’ll start." : "The lead will say hello as soon as it can start.";
      chat(hub).activity(r, { kind: "lead", label: "Waiting to start intro", detail });
    }
  } catch (error) {
    console.warn(`the intro of ${r.machineId}/${r.projectId} was not started:`, error);
  }
}

function introsWaiting(hub: Hub, machineId: string, projectId?: string) {
  const rows = hub.db.all<{ projectId: string; hello: Hello | null; intro: number | null }>(
    `SELECT json_extract(data, '$.projectId') AS projectId, json_extract(data, '$.data.hello') AS hello,
            json_extract(data, '$.data.intro') AS intro FROM events INDEXED BY events_by_type
     WHERE type = 'project.added' AND machine_id = ?1 AND (hello IS NOT NULL OR intro = 1)
       AND (?2 IS NULL OR projectId = ?2)
       AND NOT EXISTS (SELECT 1 FROM leads WHERE machine_id = ?1 AND project_id = json_extract(events.data, '$.projectId'))`,
    [machineId, projectId ?? null],
  );
  return rows.map(({ projectId, hello, intro }) => ({ ref: { machineId, projectId }, hello: hello ?? "first", waitForRepo: intro === 1 }));
}

/** Starts `r`'s intro if it waits: its first repo was added or failed. */
export async function resumeIntro(hub: Hub, r: ProjectRef): Promise<void> {
  const [waiting] = introsWaiting(hub, r.machineId, r.projectId);
  if (waiting) await startIntro(hub, r, waiting.hello, waiting.waitForRepo, true);
}

/** Starts the intros held on `machineId`, now that it is online. */
export async function resumeIntros(hub: Hub, machineId: string): Promise<void> {
  for (const { ref, hello, waitForRepo } of introsWaiting(hub, machineId)) await startIntro(hub, ref, hello, waitForRepo, true);
}

/** Starts the intros held on every machine online: a workspace key (Claude's or Gemini's) just tested well. */
export async function resumeAllIntros(hub: Hub): Promise<void> {
  for (const m of store(hub).machinesList()) if (m.status !== "offline") await resumeIntros(hub, m.machineId);
}
