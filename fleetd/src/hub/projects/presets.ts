import type { AiPreset, Effort, KnownAiSpeed } from "../../shared/contracts.ts";
import { ToolError } from "../../shared/errors.ts";
import { chipCatalog, chipError } from "../../shared/model_chips.ts";
import { isHuman, requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { offered } from "./picks.ts";
import { refreshServed } from "./served.ts";

function person(caller: Caller, role: "read" | "operate"): string {
  requireRole(caller, role);
  if (!isHuman(caller) || !caller.person) throw new ToolError("forbidden", "Only a person's device can use their model presets.");
  return caller.person.personId;
}

function presetName(value: string): string {
  const name = value.trim();
  if (!name || [...name].length > 64 || /[\r\n]/u.test(name)) throw new ToolError("invalid", "Give the preset a name of 1 to 64 characters on one line.");
  return name;
}

function list(hub: Hub, id: string): { presets: AiPreset[] } {
  const rows = hub.db.all<{ name: string; model: string; effort: Effort | null; speed: KnownAiSpeed | null }>(
    "SELECT name, model, effort, speed FROM ai_presets WHERE person_id = ? ORDER BY name", [id],
  );
  return { presets: rows.map(({ name, model, effort, speed }) => ({ name, model, ...(effort ? { effort } : {}), ...(speed ? { speed } : {}) })) };
}

const taken = () => new ToolError("invalid", "You already have a preset with that name. Choose another name.");
const missing = () => new ToolError("not_found", "You don't have a preset with that name.");

export function register(tools: Registry): void {
  tools.add("ai_chip_catalog", async (hub, caller) => {
    requireRole(caller, "read");
    return { models: chipCatalog(offered(hub, await refreshServed(hub))) };
  });
  tools.add("ai_presets_get", (hub, caller) => list(hub, person(caller, "read")));
  tools.add("ai_preset_add", async (hub, caller, input) => {
    const id = person(caller, "operate");
    const name = presetName(input.name);
    const problem = chipError(input, chipCatalog(offered(hub, await refreshServed(hub))));
    if (problem) throw new ToolError("invalid", problem);
    const added = hub.db.conn.query("INSERT OR IGNORE INTO ai_presets (person_id, name, model, effort, speed) VALUES (?, ?, ?, ?, ?)")
      .run(id, name, input.model, input.effort ?? null, input.speed ?? null);
    if (!added.changes) throw taken();
    return list(hub, id);
  });
  tools.add("ai_preset_rename", (hub, caller, input) => {
    const id = person(caller, "operate");
    const name = presetName(input.name);
    const renamed = hub.db.conn.query("UPDATE OR IGNORE ai_presets SET name = ? WHERE person_id = ? AND name = ?")
      .run(presetName(input.newName), id, name);
    if (!renamed.changes) throw list(hub, id).presets.some(preset => preset.name === name) ? taken() : missing();
    return list(hub, id);
  });
  tools.add("ai_preset_delete", (hub, caller, input) => {
    const id = person(caller, "operate");
    if (!hub.db.conn.query("DELETE FROM ai_presets WHERE person_id = ? AND name = ?").run(id, presetName(input.name)).changes) throw missing();
    return list(hub, id);
  });
}
