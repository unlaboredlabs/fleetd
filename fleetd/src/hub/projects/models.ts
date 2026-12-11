// Settings › AI's models (W1552): every model each company offers, which are on, and the model IDs a person added
// (`ai_models`, migration 202612111530). A company's list is what its workspace key's live list serves, else fleetd's
// own (shared/ai_models.ts `catalogOf`); a model with no row is on when it starts on (`defaultEnabled`: the newest
// Opus, Fable and Gemini Neon). Only models that are on feed the pickers, the lead's Models list and Auto
// (projects/picks.ts); a pick on a model switched off keeps running on it. Owners and admins switch models and add or
// remove IDs; everyone reads them (`ai_models_get`). An added ID is saved at once when the key's models list names it,
// else only after one tiny call on it worked (`model_test` on a machine that can call it).
import type { Database } from "bun:sqlite";
import type { AiCompany, AiModelsEntry, AiModelsGetOutput } from "../../shared/contracts.ts";
import {
  aiModel,
  type AiCatalogModel,
  catalogOf,
  COMPANIES,
  companyOf,
  enabledOf,
  modelKey,
  type ServedModels,
  shortName,
  unlisted,
  validModelId,
} from "../../shared/ai_models.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_MODEL_TEST } from "../../shared/node_link.ts";
import { requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { executors } from "../executor/index.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import { AI_PAGE, connectedCompanies, refusedModels, ultrafastRuns } from "./picks.ts";
import { administrator } from "./profiles.ts";
import { cachedServed, chatListed, invalidateServed, keyHolder, refreshServed } from "./served.ts";

type Row = { model: string; fast: number; company: string; enabled: number; custom: number };

/** The `ai_models` rows: a person's switches and added IDs. */
export class ModelSwitches {
  /** `changed`: told of each switch or ID, so every device reads the lists again. */
  constructor(
    private readonly db: Database,
    private readonly changed?: (model: string) => void,
  ) {}

  private rows(): Row[] {
    return this.db.query<Row, []>("SELECT model, fast, company, enabled, custom FROM ai_models").all();
  }

  /**
   * Each switched model's key (`modelKey`) and whether it is on. A switch is the model's, whatever speed a pick runs it
   * at; a fast mode's own switch from before speeds (`fast` 1) no longer counts.
   */
  overrides(): Map<string, boolean> {
    return new Map(this.rows().filter((r) => r.fast === 0).map((r) => [modelKey(r.model), r.enabled === 1]));
  }

  /** The IDs a person added, oldest first. */
  custom(): string[] {
    return this.db.query<{ model: string }, []>("SELECT model FROM ai_models WHERE custom = 1 AND fast = 0 ORDER BY rowid").all().map((r) => r.model);
  }

  /** Switches a model on or off. */
  set(model: string, enabled: boolean): void {
    this.db
      .query(
        `INSERT INTO ai_models (model, fast, company, enabled, custom) VALUES (?, ?, ?, ?, 0)
           ON CONFLICT (model, fast) DO UPDATE SET enabled = excluded.enabled`,
      )
      .run(model, 0, companyOf(model), enabled ? 1 : 0);
    this.changed?.(model);
  }

  /** Adds `model` as an ID a person added, on. */
  add(model: string): void {
    this.db
      .query(
        `INSERT INTO ai_models (model, fast, company, enabled, custom) VALUES (?, 0, ?, 1, 1)
           ON CONFLICT (model, fast) DO UPDATE SET enabled = 1, custom = 1`,
      )
      .run(model, companyOf(model));
    this.changed?.(model);
  }

  /** Removes an added ID; false when `model` is none. */
  remove(model: string): boolean {
    const gone = this.db.query("DELETE FROM ai_models WHERE model = ? AND custom = 1").run(model).changes > 0;
    if (gone) this.changed?.(model);
    return gone;
  }
}

const now = (hub: Hub) => isoMs(hub.clock.now());

export const switches = (hub: Hub) =>
  new ModelSwitches(hub.db.conn, (model) =>
    events(hub).append({ at: now(hub), type: "ai_models.changed", summary: `Settings › AI's models changed (${shortName(model)})`, data: { model } }),
  );

/** Every company's whole list now: what its live list serves, else fleetd's own, and the IDs a person added. */
export function allModels(hub: Hub, served: ServedModels = cachedServed(hub)): AiCatalogModel[] {
  const custom = switches(hub).custom();
  return COMPANIES.flatMap((c) => {
    const set = served[c];
    return catalogOf(c, set === undefined ? undefined : [...set], custom);
  });
}

/** What the pickers, the lead's Models list and Auto may use now: the keys (`modelKey`) of the models that are on. */
export type ModelsOn = { enabled: Set<string>; custom: string[]; keys: Set<string> };

export function modelsOn(hub: Hub, served: ServedModels = cachedServed(hub)): ModelsOn {
  const s = switches(hub);
  const all = allModels(hub, served);
  return { enabled: enabledOf(all, s.overrides()), custom: s.custom(), keys: new Set(all.map((m) => modelKey(m.id))) };
}

/** The keys of the models a workspace's or a bot's pick names. */
export function pinnedKeys(db: Database): Set<string> {
  return new Set(
    db
      .query<{ model: string }, []>("SELECT DISTINCT model FROM ai_picks WHERE model IS NOT NULL")
      .all()
      .map((r) => modelKey(r.model)),
  );
}

/** The models a workspace's or a bot's pick names at Ultrafast (`ai_picks.fast` 2). */
function ultrafastPinned(db: Database): Set<string> {
  return new Set(
    db
      .query<{ model: string }, []>("SELECT DISTINCT model FROM ai_picks WHERE model IS NOT NULL AND fast = 2")
      .all()
      .map((r) => r.model),
  );
}

/** What `ai_models_get` answers: each company's list, which are on, which a pick names, and whether `caller` may edit. */
export function modelsView(hub: Hub, caller: Caller, served: ServedModels = cachedServed(hub)): AiModelsGetOutput {
  const s = switches(hub);
  const custom = new Set(s.custom());
  const all = allModels(hub, served);
  const enabled = enabledOf(all, s.overrides());
  const pins = pinnedKeys(hub.db.conn);
  const refused = refusedModels(hub.db.conn);
  const connected = connectedCompanies(hub);
  const ultrafast = ultrafastRuns(hub);
  // An Ultrafast pin where Ultrafast doesn't run (no workspace OpenAI key) runs in Fast: its row says so.
  const asFast = ultrafast ? new Set<string>() : ultrafastPinned(hub.db.conn);
  return {
    canEdit: administrator(hub, caller),
    companies: COMPANIES.map((company) => ({
      company,
      connected: connected.includes(company),
      source: served[company] === undefined ? "fallback" : "live",
      models: all
        .filter((m) => m.company === company)
        .map((m): AiModelsEntry => {
          const { company: _c, ...model } = aiModel(m, refused, ultrafast);
          const key = modelKey(m.id);
          return {
            ...model,
            enabled: enabled.has(key),
            ...(custom.has(m.id) ? { custom: true as const } : {}),
            ...(pins.has(key) ? { pinned: true as const } : {}),
            ...(asFast.has(m.id) && m.speeds?.includes("ultrafast") === true ? { ultrafastAsFast: true as const } : {}),
          };
        }),
    })),
  };
}

/** Only owners and admins change which models are on. */
function requireAdmin(hub: Hub, caller: Caller): void {
  if (administrator(hub, caller)) return;
  throw new ToolError("forbidden", "Only the workspace's owners and admins change which models are on.", `Ask an owner or admin; they change it on ${AI_PAGE}.`);
}

const COMPANY_NAME: Record<string, string> = { claude: "Claude", google: "Google", openai: "OpenAI" };

/**
 * A machine that can make Add a model ID's call for `company`: one holding the workspace's key for it, else for
 * Claude one whose own Claude login runs (logged in, or not said). Undefined with why not.
 */
function testerFor(hub: Hub, company: AiCompany): { machine: string } | { why: string } {
  const holder = keyHolder(hub, company, CAP_MODEL_TEST);
  if (holder.machine !== undefined) return { machine: holder.machine };
  const name = COMPANY_NAME[company] ?? company;
  if (company === "claude") {
    const machines = hub.db.conn.query<{ machine_id: string }, []>("SELECT machine_id FROM machines ORDER BY machine_id").all();
    const able = machines.map((m) => m.machine_id).filter((m) => linked(hub, m) && nodeCan(hub, m, CAP_MODEL_TEST));
    const login = (m: string) => executors(hub).cachedRunner(m)?.login;
    const found = able.find((m) => login(m) === "logged_in") ?? able.find((m) => login(m) !== "logged_out");
    if (found !== undefined) return { machine: found };
  }
  if (holder.key) return { why: `No machine holding the workspace's ${name} key is online with a fleetd new enough to test a model ID.` };
  return company === "claude"
    ? { why: "No machine with a Claude login or the workspace's Claude key is online to test it." }
    : { why: `Testing a ${name} model ID needs the workspace's ${name} key: add it under ${name} first.` };
}

/** A refusal for the account's money, not the ID: no credit, a spent quota, billing to fix. */
const BILLING = /credit balance|out of credits?|no credits?|insufficient[_ ]quota|exceeded your current quota|billing|payment required|HTTP 402/iu;

/**
 * One tiny call on `model` through a machine that can make it: throws the provider's words when it refuses, and says
 * plainly when it refused for the account's credit or billing rather than the ID.
 */
async function tryModel(hub: Hub, company: AiCompany, model: string): Promise<void> {
  const tester = testerFor(hub, company);
  if ("why" in tester) throw new ToolError("machine_offline", `Not added: ${tester.why}`, "Try again once one is online.");
  const out = await sessionCall(hub, tester.machine, { op: "model_test", provider: company, model });
  if (out.kind !== "model_test") throw new ToolError("failed", `Not added: ${tester.machine} answered ${String(out.kind)}.`, "Try again.");
  if (out.ok !== true) {
    const said = typeof out.error === "string" && out.error.trim() !== "" ? out.error.trim() : "the call failed and said nothing";
    if (BILLING.test(said)) {
      const name = COMPANY_NAME[company] ?? company;
      throw new ToolError(
        "invalid",
        `Not added: ${name} turned down the test call for credit or billing, not for the ID (${said.replace(/\.$/u, "")}).`,
        `Add credit or fix billing on the ${name} account the test ran on, then try again.`,
      );
    }
    throw new ToolError("invalid", `Not added: ${said.replace(/\.$/u, "")}.`, "Check the ID against the provider's model list.");
  }
}

/**
 * Why a model fleetd knows but no longer lists can't be picked or switched on, in the same words from both: an older
 * model has no switch, but Add a model ID brings it back.
 */
export function notListed(model: string): ToolError | undefined {
  if (!unlisted(model)) return undefined;
  return new ToolError(
    "invalid",
    `${shortName(model)} isn't listed in ${AI_PAGE} any more; add it there with Add a model ID.`,
    `Type ${model} under Add a model ID in ${AI_PAGE} (ai_model_add); it's on once its test call works.`,
  );
}

export function register(tools: Registry): void {
  tools.add("ai_models_get", async (hub, caller) => {
    requireRole(caller, "read");
    return modelsView(hub, caller, await refreshServed(hub));
  });

  tools.add("ai_model_set", async (hub, caller, input) => {
    requireRole(caller, "operate");
    requireAdmin(hub, caller);
    const served = await refreshServed(hub);
    // An app from before speeds sends `fast` for a fast mode's own row: the switch is the model's.
    const key = modelKey(input.model);
    if (!modelsOn(hub, served).keys.has(key)) {
      throw (
        notListed(input.model) ??
        new ToolError("invalid", `${shortName(input.model)} is not in this workspace's model lists.`, "Pick one of ai_models_get's models, or add its ID.")
      );
    }
    switches(hub).set(input.model, input.enabled);
    const name = shortName(input.model);
    const pinned = pinnedKeys(hub.db.conn).has(key);
    const next = input.enabled
      ? `${name} is on: the pickers, the lead's Models list and Auto may use it.`
      : `${name} is off: the pickers, the lead's Models list and Auto skip it${pinned ? "; the picks that name it keep running on it" : ""}.`;
    return { ...modelsView(hub, caller, served), next };
  });

  tools.add("ai_model_add", async (hub, caller, input) => {
    requireRole(caller, "operate");
    requireAdmin(hub, caller);
    const company = input.company;
    if (!COMPANIES.includes(company)) throw new ToolError("invalid", `${String(company)} is not a company fleetd runs.`, "Use claude, google or openai.");
    const model = input.model;
    const why = validModelId(company, model);
    if (why !== undefined) throw new ToolError("invalid", `Not added: ${why}`, "Type the provider's own model ID.");
    const served = await refreshServed(hub);
    const listed = allModels(hub, served).find((m) => m.id === model);
    if (listed !== undefined && listed.custom !== true) {
      switches(hub).set(model, true);
      return { ...modelsView(hub, caller, served), next: `${listed.name} was already listed; it is on now.` };
    }
    // On the key's own models list as a chat model, it's real, this key reaches it and it answers a turn: no call
    // needed, so none paid for. Anything else (an image or embedding model, a list that doesn't say which are chat
    // models such as OpenAI's or a proxy's, an ID behind a routing prefix the list leaves out, no list at all) gets one
    // tiny call to decide. Only the exact ID counts: a dated snapshot or a reasoning-level variant on the list says
    // nothing of whether the ID as typed is served.
    const onList = chatListed(hub, company)?.has(model) === true;
    if (!onList) await tryModel(hub, company, model);
    switches(hub).add(model);
    // A key's live list may name it from now on.
    invalidateServed(hub, company);
    const said = onList ? `Added ${shortName(model)} from ${COMPANY_NAME[company] ?? company}'s models list` : `${shortName(model)} worked and is on`;
    return { ...modelsView(hub, caller, served), next: `${said}: the pickers, the lead's Models list and Auto may use it.` };
  });

  tools.add("ai_model_remove", async (hub, caller, input) => {
    requireRole(caller, "operate");
    requireAdmin(hub, caller);
    if (!switches(hub).remove(input.model)) {
      throw new ToolError("invalid", `${input.model} is not a model ID a person added.`, "Switch fleetd's own models off instead.");
    }
    const pinned = pinnedKeys(hub.db.conn).has(modelKey(input.model));
    return {
      ...modelsView(hub, caller, await refreshServed(hub)),
      next: `${shortName(input.model)} is removed${pinned ? "; the picks that name it keep running on it" : ""}.`,
    };
  });
}
