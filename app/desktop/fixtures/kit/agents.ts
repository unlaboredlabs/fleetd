// One count of agents per project, so every place a shot shows it agrees: the panel's Agents tab ("4 working · max
// 6") and Settings' Max agents read the slot state; the strip and the sidebar read the orders' lanes merged with the live
// feed; Status reads its rows. `pnpm fixtures` runs this on every fixture last, after the groups have added theirs.
//
// The lanes are the truth: the slot state and the Status rows are derived from them. A fixture whose point is a
// slot state (Settings' Max agents) sets `agentsFromSlots`, and gets lanes made to match its slots instead.
import { agentsAt } from "./chat.ts";
import type { Fixture } from "./fixture.ts";
import { asText, isObject, type JsonObject, type JsonValue } from "./json.ts";
import { arr, obj } from "./stress.ts";

type Ref = { machineId: string; projectId: string };
const keyOf = (ref: JsonValue | undefined) => `${asText(obj(ref)["machineId"])}/${asText(obj(ref)["projectId"])}`;
const ACTIVE = new Set(["working", "starting"]);

/** Each lane's status as the app ends up holding it: the card's, then every live frame's in order (a full one resets). */
const laneStatuses = (f: Fixture): Map<string, string> => {
  const live = new Map<string, string>();
  for (const frame of f.live) {
    if (frame["full"] === true) live.clear();
    for (const lane of arr(frame["lanes"]).filter(isObject)) live.set(asText(lane["laneId"]), asText(lane["status"]));
  }
  return live;
};

/** Running and queued agents per project key (the lead not counted), from the board's cards and the live feed. */
export const agentsByProject = (f: Fixture): Map<string, { running: number; queued: number }> => {
  const live = laneStatuses(f);
  const board = f.output("orders_board", {}) ?? f.answers("orders_board")[0]?.output;
  const out = new Map<string, { running: number; queued: number }>();
  const seen = new Set<string>();
  for (const card of arr(obj(board)["orders"]).filter(isObject)) {
    const key = keyOf(card["projectRef"]);
    const counts = out.get(key) ?? { running: 0, queued: 0 };
    for (const lane of arr(card["lanes"]).filter(isObject)) {
      const id = asText(lane["laneId"]);
      if (lane["role"] === "lead" || seen.has(id)) continue;
      seen.add(id);
      const status = live.get(id) ?? asText(lane["status"]);
      if (ACTIVE.has(status)) counts.running++;
      else if (status === "queued") counts.queued++;
    }
    out.set(key, counts);
  }
  return out;
};

/** A max that reads as someone's setting: 6, 12, then steps of 6, never under what runs. */
const plausibleMax = (running: number) => (running <= 6 ? 6 : running <= 12 ? 12 : Math.ceil(running / 6) * 6);

export const syncAgents = (f: Fixture): void => {
  if (f.snapshot === undefined) return;
  const projects = arr(f.snapshot["projects"]).filter(isObject);
  const refOf = (p: JsonObject): Ref => ({ machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) });
  const set = obj(f.snapshot["slots"]);
  if (f.agentsFromSlots) {
    // Lanes made to the slot state: each project runs what its row says.
    const rows = arr(set["perProject"]).filter(isObject);
    agentsAt(
      f,
      rows.flatMap((r) => (typeof r["running"] === "number" && r["running"] > 0 ? [{ ref: refOf(obj(r["projectRef"])), n: r["running"] }] : [])),
      true,
    );
  }
  const agents = agentsByProject(f);
  const counts = (ref: Ref) => agents.get(`${ref.machineId}/${ref.projectId}`) ?? { running: 0, queued: 0 };
  const before = new Map(arr(set["perProject"]).filter(isObject).map((r) => [keyOf(r["projectRef"]), r]));
  const perProject = projects.slice(0, 50).map((p): JsonObject => {
    const ref = refOf(p);
    const { running, queued } = counts(ref);
    const row = before.get(keyOf(ref));
    // A recording's max (the lab runs 40) reads as no setting at all: only a fixture about the slot state keeps its own,
    // and there a project without one follows the default, the fleet cap.
    const own = f.agentsFromSlots && row?.["own"] === true;
    const fallback = f.agentsFromSlots && typeof set["cap"] === "number" ? set["cap"] : plausibleMax(running);
    const kept = f.agentsFromSlots && typeof row?.["maxAgents"] === "number" && row["maxAgents"] >= running ? row["maxAgents"] : fallback;
    const waiting = f.agentsFromSlots && typeof row?.["queued"] === "number" ? row["queued"] : queued;
    return { projectRef: ref, maxAgents: own ? kept : fallback, ...(f.agentsFromSlots ? { own } : {}), running, queued: waiting };
  });
  const used = perProject.reduce((n, r) => n + (r["running"] as number), 0);
  const queued = perProject.reduce((n, r) => n + (r["queued"] as number), 0);
  const largest = Math.max(0, ...perProject.map((r) => r["maxAgents"] as number));
  const cap = f.agentsFromSlots && typeof set["cap"] === "number" ? set["cap"] : Math.max(12, largest, Math.ceil(used / 6) * 6);
  // A fixture about the slot state keeps its machines as it set them.
  const machines = f.agentsFromSlots && Array.isArray(set["perMachine"]) ? { perMachine: set["perMachine"] } : {};
  // The hosted providers' live count and trouble aren't the lanes' to remake: kept as the fixture set them.
  const hosted = Array.isArray(set["hosted"]) ? { hosted: set["hosted"] } : {};
  const slots: JsonObject = { cap, ...(f.agentsFromSlots && typeof set["fleetCap"] === "number" ? { fleetCap: set["fleetCap"] } : {}), used, queued, ...machines, ...hosted, perProject };
  f.snapshot["slots"] = slots;
  for (const frame of f.live) if (frame["slots"] !== undefined || frame["full"] === true) frame["slots"] = structuredClone(slots);

  // Status: the same counts, and a state word that never says working with nothing at work.
  const chats = new Map(arr(f.snapshot["chats"]).filter(isObject).map((c) => [keyOf(c["projectRef"]), c]));
  f.update("status_get", (out, input) => input?.["projectRef"] !== undefined ? out : ({
    ...obj(out),
    rows: arr(obj(out)["rows"])
      .filter(isObject)
      .map((row) => {
        const ref = refOf(obj(row["projectRef"]));
        const { running } = counts(ref);
        const leadWorking = chats.get(keyOf(row["projectRef"]))?.["leadWorking"] === true;
        const state = row["state"] === "working" && running === 0 && !leadWorking ? "idle" : running > 0 && row["state"] === "idle" ? "working" : row["state"];
        return { ...row, agentsRunning: running, state: state ?? "idle" };
      }),
  }));
};

/**
 * The agents view's list (agents_list), from the same lanes: every lane on the board's cards that hasn't finished,
 * with its project, and each project's lead, working when its chat says so. The hub's contract for it is still on its
 * branch, so its answers are marked pending until the generated schema has it.
 */
/** The short name of the model each fixture profile runs on, as the hub sends it beside the profile. */
const MODEL_NAME: Readonly<Record<string, string>> = { high: "Opus 5.5", medium: "Sonnet 5.5", quick: "Haiku 5.5" };

/**
 * Every lane on the boards says its task profile and its model's short name, as a hub with model picks does: high
 * (Opus 5.5) unless a fixture chose.
 */
export const syncProfiles = (f: Fixture): void => {
  const mark = (out: JsonValue): JsonValue => {
    for (const card of [...arr(obj(out)["orders"]), obj(out)["order"]].filter(isObject)) {
      for (const lane of arr(card["lanes"]).filter(isObject)) {
        if (lane["profile"] === undefined) lane["profile"] = "high";
        const name = MODEL_NAME[asText(lane["profile"])];
        if (lane["modelName"] === undefined && name !== undefined) lane["modelName"] = name;
      }
    }
    return out;
  };
  f.update("orders_board", mark);
  f.update("order_get", mark);
};

export const syncAgentsList = (f: Fixture): void => {
  if (f.snapshot === undefined) return;
  const titles = new Map(arr(f.snapshot["projects"]).filter(isObject).map((p) => [keyOf(p), asText(p["title"])]));
  const chats = new Map(arr(f.snapshot["chats"]).filter(isObject).map((c) => [keyOf(c["projectRef"]), c]));
  const live = laneStatuses(f);
  const board = f.output("orders_board", {}) ?? f.answers("orders_board")[0]?.output;
  const seen = new Set<string>();
  const agents: JsonObject[] = [];
  for (const p of arr(f.snapshot["projects"]).filter(isObject)) {
    const ref = { machineId: asText(p["machineId"]), projectId: asText(p["projectId"]) };
    const working = chats.get(keyOf(ref))?.["leadWorking"] === true;
    // A lead runs on the profile leads start on: the default, high (Opus 5.5), in every fixture, as the hub sends it.
    agents.push({ laneId: `lead:${keyOf(ref)}`, role: "lead", title: "Lead", status: working ? "working" : "idle", profile: "high", modelName: "Opus 5.5", projectRef: ref, projectTitle: titles.get(keyOf(ref)) ?? "" });
  }
  for (const card of arr(obj(board)["orders"]).filter(isObject)) {
    for (const lane of arr(card["lanes"]).filter(isObject)) {
      const id = asText(lane["laneId"]);
      const status = live.get(id) ?? asText(lane["status"]);
      if (lane["role"] === "lead" || seen.has(id) || status === "done" || status === "failed" || status === "cancelled") continue;
      seen.add(id);
      const ref = obj(card["projectRef"]);
      const workstreamId = card["workstreamId"];
      agents.push({ ...lane, projectRef: ref, projectTitle: titles.get(keyOf(ref)) ?? "", ...(typeof workstreamId === "string" ? { workstreamId } : {}) });
    }
  }
  f.answer("agents_list", {}, { agents: agents.slice(0, 100), at: f.now });
};
