// A bot made by onboarding (project_add with `intro`) proves itself before the person types anything: its chat says
// who merges its PRs and how to switch, and its lead starts with a turn of its own (prompt lead.intro) that reads the
// repo and says what it found and what it would do first. A lead that can't start now (Claude not set up, a machine
// offline) says why in the chat.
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

/** Starts a new bot's lead on its intro turn. Never throws: the bot is made either way. */
export async function startIntro(hub: Hub, r: ProjectRef): Promise<void> {
  try {
    const project = store(hub).projectGet(r);
    if (project === undefined) return;
    chat(hub).systemLine(r, mergesLine(project.merges));
    const text = prompts(hub.db).current(r).render("lead.intro", { project: project.title });
    const out = await leads(hub).autoStart(r, text);
    if (out.kind === "held") chat(hub).systemLine(r, `The lead couldn't start: ${out.message.replace(/\.+$/, "")}.`);
  } catch (error) {
    console.warn(`the intro of ${r.machineId}/${r.projectId} was not started:`, error);
  }
}
