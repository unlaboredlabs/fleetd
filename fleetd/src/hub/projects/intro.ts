// A bot made by onboarding (project_add with `intro`) proves itself before the person types anything: its chat says
// who merges its PRs and how to switch, and its lead starts with a turn of its own (prompt lead.intro) that reads the
// repo and says what it found and what it would do first. A lead that can't start now (Claude not logged in, its
// machine offline) waits, saying so once in the chat: its bot's `project.added` keeps `intro`, and the intro starts by
// itself when the machine comes online able to run it (`resumeIntros`), a workspace key tests well (`resumeAllIntros`),
// or its first repo comes in (`resumeIntro`), unless the person wrote first.
import type { Merger, ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { chat } from "../chat/index.ts";
import { leads } from "../leads/index.ts";
import { prompts } from "../prompts/store.ts";
import { store } from "../store/hub_store.ts";

/** Who merges a new bot's PRs, and how to switch, in one line (D828): You unless the bot was set otherwise. */
export const mergesLine = (merges: Merger | undefined): string =>
  merges === "fleetd"
    ? "fleetd merges this bot's PRs once they're reviewed and green. To merge them yourself, switch Who merges in the bot's settings."
    : "You merge this bot's PRs on GitHub once they're reviewed and green. To let fleetd merge them, switch Who merges in the bot's settings.";

/** The line a held intro leaves, once: what the lead does as soon as it can; `noModel`, what it waits on is a model. */
export const waitingLine = (title: string, noModel = false): string =>
  noModel ? "Connect a model and I’ll start." : `The lead reads ${title} and writes here first as soon as it can start on this bot's machine.`;

/** Starts a new bot's lead on its intro turn; `again`, a held one retried. Never throws: the bot is made either way. */
export async function startIntro(hub: Hub, r: ProjectRef, again = false): Promise<void> {
  try {
    const project = store(hub).projectGet(r);
    if (project === undefined) return;
    if (!again) {
      chat(hub).activity(r, {
        kind: "info",
        label: project.merges === "fleetd" ? "fleetd merges PRs" : "You merge PRs on GitHub",
        detail: mergesLine(project.merges),
      });
    }
    // A bot whose repo is still being cloned in (New bot and Get started make the bot first): it reads it once it's in.
    if ((project.repos ?? []).length === 0) return;
    const text = prompts(hub.db).current(r).render("lead.intro", { project: project.title });
    const out = await leads(hub).autoStart(r, text);
    if (out.kind === "held" && !again) {
      chat(hub).activity(r, { kind: "lead", label: "Waiting to start intro", detail: waitingLine(project.title, leads(hub).blocker() === "model") });
    }
  } catch (error) {
    console.warn(`the intro of ${r.machineId}/${r.projectId} was not started:`, error);
  }
}

/** The bots on `machineId` made with an intro whose lead never started: no lead yet, so nobody wrote either. */
export function introsWaiting(hub: Hub, machineId: string): ProjectRef[] {
  const rows = hub.db.all<{ project_id: string }>(
    `SELECT DISTINCT json_extract(data, '$.projectId') AS project_id FROM events
     WHERE type = 'project.added' AND machine_id = ?1 AND json_extract(data, '$.data.intro') = 1`,
    [machineId],
  );
  return rows
    .map((row) => ({ machineId, projectId: row.project_id }))
    .filter((r) => store(hub).projectGet(r) !== undefined && leads(hub).get(r) === undefined);
}

/** Starts `r`'s intro if it waits: its first repo just came in. */
export async function resumeIntro(hub: Hub, r: ProjectRef): Promise<void> {
  if (introsWaiting(hub, r.machineId).some((w) => w.projectId === r.projectId)) await startIntro(hub, r, true);
}

/** Starts the intros held on `machineId`, now that it is online. */
export async function resumeIntros(hub: Hub, machineId: string): Promise<void> {
  for (const r of introsWaiting(hub, machineId)) await startIntro(hub, r, true);
}

/** Starts the intros held on every machine online: a workspace key (Claude's or Gemini's) just tested well. */
export async function resumeAllIntros(hub: Hub): Promise<void> {
  for (const m of store(hub).machinesList()) if (m.status !== "offline") await resumeIntros(hub, m.machineId);
}
