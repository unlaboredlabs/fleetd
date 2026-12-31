// Settings › AI's models (W1552): every model each company offers, which are on, and the model IDs a person added
// (`ai_models`, migration 202612111530). A company's list is what its workspace key's live list serves, else fleetd's
// own (shared/ai_models.ts `catalogOf`); a model with no row is on when it starts on (`defaultEnabled`: the newest
// Opus, Fable and Gemini Neon). Only models that are on feed the pickers, the lead's Models list and Auto
// (projects/picks.ts); a pick on a model switched off keeps running on it. Owners and admins switch models and add or
// remove IDs; everyone reads them (`ai_models_get`). An added ID is saved at once when the key's models list names it,
// else only after one tiny call on it worked (`model_test` on a machine that can call it: on the workspace's key, else
// for OpenAI on a person's ChatGPT sign-in).
import type { Database } from "bun:sqlite";
import type { AiCompany, AiModel, AiModelsEntry, AiModelsGetOutput, AiPickPart } from "../../shared/contracts.ts";
import {
  aiModel,
  type AiCatalogModel,
  antigravityRefusal,
  catalogs,
  COMPANIES,
  companyOf,
  enabledOf,
  modelKey,
  type PickUse,
  type ServedModels,
  shortName,
  testRefusal,
  testRefusalOf,
  unlisted,
  usedBy,
  validModelId,
} from "../../shared/ai_models.ts";
import { accountKey } from "../../shared/account_key.ts";
import { isConnectionModel } from "../../shared/connections.ts";
import { ToolError } from "../../shared/errors.ts";
import { CAP_CODEX, CAP_MODEL_TEST, CAP_MODEL_TEST_SIGNIN, CAP_OPENCODE } from "../../shared/node_link.ts";
import { readable, requireRole } from "../api/grants.ts";
import type { Hub } from "../api/hub.ts";
import type { Caller, Registry } from "../api/registry.ts";
import { ConnectionStore } from "../connections/store.ts";
import { executors } from "../executor/index.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";
import { ModelAccountStore, providerFor } from "../model_accounts/index.ts";
import { events } from "../store/events.ts";
import { store } from "../store/hub_store.ts";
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
    events(hub).append({ at: now(hub), type: "ai_models.changed", summary: `Models changed in Settings › AI & models (${shortName(model)})`, data: { model } }),
  );

/** Every company's whole list now: what its live list serves, else fleetd's own, and the IDs a person added. */
export function allModels(hub: Hub, served: ServedModels = cachedServed(hub)): AiCatalogModel[] {
  const custom = switches(hub).custom();
  return catalogs(COMPANIES, served, custom);
}

/** The added endpoints' models that are on (../connections), as the pickers and Auto may use them: none unless a machine
 * online has a fleetd that can run one. `refused` as `ConnectionStore.on`. */
export function addedOn(hub: Hub, refused?: ReadonlyMap<string, string>): AiModel[] {
  const on = new ConnectionStore(hub.db.conn).on(refused);
  if (on.length === 0) return on;
  const runs = store(hub)
    .machinesList()
    .some((m) => m.agentsMac !== true && linked(hub, m.machineId) && nodeCan(hub, m.machineId, CAP_OPENCODE));
  return runs ? on : [];
}

/** What the pickers, the lead's Models list and Auto may use now: the keys (`modelKey`) of the models that are on. */
export type ModelsOn = { enabled: Set<string>; custom: string[]; keys: Set<string> };

export function modelsOn(hub: Hub, served: ServedModels = cachedServed(hub)): ModelsOn {
  const s = switches(hub);
  const all = allModels(hub, served);
  const added = addedOn(hub).map((m) => m.id);
  return { enabled: new Set([...enabledOf(all, s.overrides()), ...added]), custom: s.custom(), keys: new Set([...all.map((m) => modelKey(m.id)), ...added]) };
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

/** Every saved pick on a model, with its bot's name (`usedBy`) and machine. */
export function pickUses(db: Database): (PickUse & { machine: string })[] {
  return db
    .query<{ model: string; part: AiPickPart; m: string; p: string; title: string | null }, []>(
      `SELECT a.model, a.part, a.machine_id AS m, a.project_id AS p, json_extract(j.data, '$.title') AS title
       FROM ai_picks a LEFT JOIN projects j ON j.machine_id = a.machine_id AND j.project_id = a.project_id
       WHERE a.model IS NOT NULL`,
    )
    .all()
    .map((r) => ({ model: r.model, part: r.part, machine: r.m, ...(r.p === "" ? {} : { bot: { key: `${r.m}/${r.p}`, name: r.title ?? r.p } }) }));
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

/** What `ai_models_get` answers: each company's list, which are on, whose picks name them, and whether `caller` may edit. */
export function modelsView(hub: Hub, caller: Caller, served: ServedModels = cachedServed(hub)): AiModelsGetOutput {
  const s = switches(hub);
  const custom = new Set(s.custom());
  const all = allModels(hub, served);
  const enabled = enabledOf(all, s.overrides());
  const uses = pickUses(hub.db.conn);
  const pins = new Set(uses.map((u) => modelKey(u.model)));
  // A bot's name and picks only to a caller who may read its machine; its pick still marks the model pinned.
  const users = usedBy(uses.filter((u) => u.bot === undefined || readable(caller, u.machine)));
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
          const used = users.get(key);
          return {
            ...model,
            enabled: enabled.has(key),
            ...(custom.has(m.id) ? { custom: true as const } : {}),
            ...(pins.has(key) ? { pinned: true as const } : {}),
            ...(asFast.has(m.id) && m.speeds?.includes("ultrafast") === true ? { ultrafastAsFast: true as const } : {}),
            ...(used !== undefined ? { usedBy: used } : {}),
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

const COMPANY_NAME: Record<string, string> = { claude: "Claude", google: "Google", openai: "OpenAI", xai: "Grok Build" };

/** A machine that can make Add a model ID's call, and the ChatGPT sign-in it makes it on (`personId`, OpenAI's). */
type Tester = { machine: string; personId?: string };

function signinTester(hub: Hub, caller: Caller): { tester?: Tester; held: boolean } {
  const provider = providerFor("openai");
  const mine = caller.kind === "human" ? caller.person?.personId : undefined;
  if (!provider || !mine) return { held: false };
  const setup = new ModelAccountStore(hub.db, provider).setup();
  const signins = setup.accountsOf(mine);
  for (const account of signins) {
    const personId = accountKey(account);
    const machine = setup.subscriptions.get(personId)!.sealedOn.map((x) => x.machineId).find((m) => linked(hub, m) && nodeCan(hub, m, CAP_MODEL_TEST_SIGNIN) && nodeCan(hub, m, CAP_CODEX));
    if (machine !== undefined) return { tester: { machine, personId }, held: true };
  }
  return { held: signins.length > 0 };
}

/**
 * The machines that can make Add a model ID's call for `company`, in the order to try them: one holding the
 * workspace's key for it; for OpenAI then one holding a person's ChatGPT sign-in, so a workspace on ChatGPT with no key
 * it can use still tests; for Claude one whose own Claude login runs (logged in, or not said). None: why not and what
 * to do, in plain words (`none`: no login to test it on at all, rather than none online).
 */
function testersFor(hub: Hub, company: AiCompany, caller: Caller): Tester[] | { why: string; next: string; none?: true } {
  const out: Tester[] = [];
  const holder = keyHolder(hub, company, company === "openai" ? CAP_CODEX : CAP_MODEL_TEST);
  if (holder.machine !== undefined) out.push({ machine: holder.machine });
  const name = COMPANY_NAME[company] ?? company;
  if (company === "openai") {
    const signin = signinTester(hub, caller);
    if (signin.tester !== undefined) out.push(signin.tester);
    if (out.length > 0) return out;
    if (!holder.key && !signin.held) {
      return { why: "Not added: this workspace has no OpenAI login to test it with.", next: "Sign in with ChatGPT or save an OpenAI API key under OpenAI, then try again.", none: true };
    }
    return {
      why: "Not added: no machine holding the workspace's OpenAI key or a ChatGPT sign-in is online with a fleetd new enough to test a model ID.",
      next: "Start or update fleetd on one of them, then try again.",
    };
  }
  if (out.length > 0) return out;
  if (company === "claude") {
    const machines = hub.db.conn.query<{ machine_id: string }, []>("SELECT machine_id FROM machines ORDER BY machine_id").all();
    const able = machines.map((m) => m.machine_id).filter((m) => linked(hub, m) && nodeCan(hub, m, CAP_MODEL_TEST));
    const login = (m: string) => executors(hub).cachedRunner(m)?.login;
    const found = able.find((m) => login(m) === "logged_in") ?? able.find((m) => login(m) !== "logged_out");
    if (found !== undefined) return [{ machine: found }];
  }
  if (holder.key) {
    return { why: `Not added: no machine holding the workspace's ${name} key is online with a fleetd new enough to test a model ID.`, next: "Start or update fleetd on one of them, then try again." };
  }
  return company === "claude"
    ? { why: "Not added: no machine with a Claude login or the workspace's Claude key is online to test it.", next: "Start fleetd on a machine signed in to Claude, or save a Claude API key under Claude, then try again." }
    : { why: `Not added: this workspace has no ${name} key to test it with.`, next: `Save a ${name} API key under ${name}, then try again.`, none: true };
}

/** One tiny call on `model` through `tester`: undefined when it worked, else the provider's words. */
async function testOn(hub: Hub, tester: Tester, company: AiCompany, model: string): Promise<string | undefined> {
  const call = { op: "model_test" as const, provider: company, model, ...(tester.personId !== undefined ? { personId: tester.personId } : {}) };
  const out = await sessionCall(hub, tester.machine, call);
  if (out.kind !== "model_test") throw new ToolError("failed", `Not added: ${tester.machine} answered ${String(out.kind)}.`, "Try again.");
  if (out.ok === true) return undefined;
  return typeof out.error === "string" && out.error.trim() !== "" ? out.error.trim() : "the call failed and said nothing";
}

/**
 * One tiny call on `model` through a machine that can make it, on the workspace's key and, when the key can't be used
 * (no credit, refused), on a ChatGPT sign-in next: throws in plain words when it was refused, saying when the ID is
 * none the provider has (with the closest one fleetd knows) or when it was refused for credit or billing instead.
 */
async function tryModel(hub: Hub, company: AiCompany, model: string, caller: Caller, served: ServedModels): Promise<void> {
  const testers = testersFor(hub, company, caller);
  if ("why" in testers) throw new ToolError(testers.none ? "invalid" : "machine_offline", testers.why, testers.next);
  let said = "";
  for (const tester of testers) {
    const refused = await testOn(hub, tester, company, model);
    if (refused === undefined) return;
    said = refused;
    // Only a login that can't be used hands the test on; any other refusal is the ID's.
    const kind = testRefusalOf(refused);
    if (kind !== "billing" && kind !== "login") break;
  }
  const known = [...(served[company] ?? []), ...switches(hub).custom()];
  const words = testRefusal(company, model, said, known);
  throw new ToolError("invalid", words.message, words.next);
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
    if (isConnectionModel(input.model)) throw new ToolError("invalid", "An added endpoint's model is switched on its endpoint.", "Use ai_connection_model_set.");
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
    if (!COMPANIES.includes(company)) throw new ToolError("invalid", `${String(company)} is not a company fleetd runs.`, "Use claude, google, openai or xai.");
    const model = input.model;
    const why = validModelId(company, model);
    if (why !== undefined) throw new ToolError("invalid", `Not added: ${why}`, "Type the provider's own model ID.");
    const served = await refreshServed(hub);
    const refused = antigravityRefusal(model, served);
    if (refused) throw new ToolError("invalid", `${refused}.`, "Sign in with Google or choose another model.");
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
    if (!onList) await tryModel(hub, company, model, caller, served);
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
