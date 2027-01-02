// Settings › AI's models (the hub's hub/projects/models.ts): every model each company offers, which are on, and the
// model IDs a person added, in `ai_models`. A company's list is what its
// workspace key's live list serves (./models.ts `servedModels`), else fleetd's own (`fleetd/shared/ai_models`
// `catalogOf`); a model with no row is on when it starts on (`defaultEnabled`: the newest Opus, Fable and Gemini Neon).
// Only models that are on feed the pickers, the lead's Models list and Auto (./picks.ts); a pick on a model switched
// off keeps running on it. Owners and admins switch models and add or remove IDs; everyone reads them
// (`ai_models_get`). An added ID is saved only after one tiny call on it worked (`model_test` on a machine that holds
// the company's key, a person's ChatGPT sign-in or Claude subscription, or whose own Claude login runs, fleetd's
// computers among them); a wrong ID is answered with the one meant when fleetd knows one close.
//
// What differs from the hub: the rows are the team's (row security), the live lists are read before the transaction,
// and the test call runs with no transaction open.
import type { AiCompany, AiModelAddInput, AiModelRemoveInput, AiModelsEntry, AiModelSetInput, AiModelsGetOutput, AiPickPart } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import { aiModel, type AiCatalogModel, antigravityRefusal, catalogs, COMPANIES, companyOf, enabledOf, modelKey, type PickUse, shortName, testRefusal, testRefusalOf, unlisted, usedBy, validModelId } from "fleetd/shared/ai_models";
import type { Clock } from "fleetd/shared/clock";
import { isConnectionModel } from "fleetd/shared/connections";
import { ToolError } from "fleetd/shared/errors";
import { accountKey } from "fleetd/hub/claude_accounts/setup";
import { CAP_ACCOUNT_SLOTS, CAP_CODEX, CAP_MODEL_TEST, CAP_MODEL_TEST_SIGNIN, CAP_XAI_KEY_TEST } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { allows, append, byKey, type Call, type Caller, requireRole, type Service, together, type Tx } from "../area.ts";
import { forEveryBot } from "../hidden.ts";
import { leadProfileChanged } from "../leads/fresh.ts";
import { machineLinks } from "../link/rows.ts";
import { getPerson } from "../people/store.ts";
import { sessionCall } from "../vault/node.ts";
import { geminiKey, hubApi, openaiKey, xaiKey, setup as claudeSetup } from "../vault/claude_accounts.ts";
import { setup as modelSetup } from "../vault/model_accounts.ts";
import { type AddedModel, addedModels, pickables } from "./connections.ts";
import { chatListed, invalidateServed, type ServedModels } from "./models.ts";
import { hiddenFrom } from "../seeing.ts";
import { aiPage, connectedCompanies, lockSettings, refusedModels, ultrafastRuns } from "./picks.ts";
import { administrator } from "./profiles.ts";

type Row = { model: string; fast: string; enabled: string; custom: string };

/**
 * A team's switches: each switched model's key (`modelKey`) and whether it is on, and the IDs a person added. A switch
 * is the model's, whatever speed a pick runs it at; a fast mode's own switch from before speeds (`fast` 1) no longer
 * counts.
 */
export type Switches = { overrides: Map<string, boolean>; custom: string[] };

export async function switchesOf(tx: Tx): Promise<Switches> {
  const rows = await tx<Row[]>`select model, fast, enabled, custom from ai_models order by model, fast`;
  return {
    overrides: new Map(rows.filter((r) => Number(r.fast) === 0).map((r) => [modelKey(r.model), Number(r.enabled) !== 0])),
    custom: rows.filter((r) => Number(r.custom) !== 0 && Number(r.fast) === 0).map((r) => r.model),
  };
}

/** Every company's whole list now: what its live list serves, else fleetd's own, and the IDs a person added. */
export function allModels(served: ServedModels | undefined, custom: readonly string[]): AiCatalogModel[] {
  return catalogs(COMPANIES, served, custom);
}

/** What the pickers, the lead's Models list and Auto may use now: the keys (`modelKey`) of the models that are on, and
 * those of the team's own endpoints (`added`), on only where a person switched them on (./connections.ts). */
export type ModelsOn = { enabled: Set<string>; custom: string[]; keys: Set<string>; added: AddedModel[] };

export async function modelsOn(tx: Tx, served?: ServedModels): Promise<ModelsOn> {
  const [s, added] = await together(switchesOf(tx), addedModels(tx));
  const all = allModels(served, s.custom);
  const names = pickables(added).map((m) => m.id);
  return { enabled: new Set([...enabledOf(all, s.overrides), ...names]), custom: s.custom, keys: new Set([...all.map((m) => modelKey(m.id)), ...names]), added };
}

/** Why a pick is looked for in every bot: that a model is picked is told to all, whose pick it is only as `namedTo` allows. */
const ANY_PICK = "a model is pinned by the pick of any bot";

/** The keys of the models a workspace's or a bot's pick names. */
export async function pinnedKeys(tx: Tx): Promise<Set<string>> {
  const rows = await forEveryBot(tx, ANY_PICK, () => tx<{ model: string }[]>`select distinct model from ai_picks where model is not null`.execute());
  return new Set(rows.map((r) => modelKey(r.model)));
}

/** Every saved pick on a model, with its bot's name (`usedBy`) and machine: of bots the caller doesn't see too, so never
 * shown but through `namedTo`. Nothing else may be sent on `tx` meanwhile (`forEveryBot`). */
export async function pickUses(tx: Tx): Promise<(PickUse & { machine: string })[]> {
  const rows = await forEveryBot(tx, ANY_PICK, () => tx<{ model: string; part: AiPickPart; m: string; p: string; title: string | null }[]>`
    select a.model, a.part, a.machine_id as m, a.project_id as p, j.data ->> 'title' as title
    from ai_picks a left join projects j on j.machine_id = a.machine_id and j.project_id = a.project_id
    where a.model is not null`.execute());
  return rows.map((r) => ({ model: r.model, part: r.part, machine: r.m, ...(r.p === "" ? {} : { bot: { key: `${r.m}/${r.p}`, name: r.title ?? r.p } }) }));
}

/** Those of `uses` whose bot may be named to `caller`: they may read its machine, and see the bot. */
export async function namedTo<U extends PickUse & { machine: string }>(tx: Tx, caller: Caller, uses: readonly U[]): Promise<U[]> {
  const refs = uses.flatMap((u) => (u.bot ? [{ machineId: u.machine, projectId: u.bot.key.slice(u.machine.length + 1) }] : []));
  const unseen = await hiddenFrom(tx, byKey(caller), refs);
  return uses.filter((u) => u.bot === undefined || (allows(caller, "read", u.machine) && !unseen.has(u.bot.key)));
}

/** The models a workspace's or a bot's pick names at Ultrafast (`ai_picks.fast` 2). */
async function ultrafastPinned(tx: Tx): Promise<Set<string>> {
  const rows = await forEveryBot(tx, ANY_PICK, () => tx<{ model: string }[]>`select distinct model from ai_picks where model is not null and fast = 2`.execute());
  return new Set(rows.map((r) => r.model));
}

/** What `ai_models_get` answers: each company's list, which are on, whose picks name them, and whether the caller may edit. */
export async function modelsView(call: Pick<Call, "tx" | "caller">, served?: ServedModels): Promise<AiModelsGetOutput> {
  const { tx, caller } = call;
  const uses = await pickUses(tx);
  const ultrafastPins = await ultrafastPinned(tx);
  const [s, refused, connected, canEdit, ultrafast] = await together(
    switchesOf(tx),
    refusedModels(tx),
    connectedCompanies(tx),
    administrator(tx, caller),
    ultrafastRuns(tx),
  );
  // An Ultrafast pin where Ultrafast doesn't run (no workspace OpenAI key) runs in Fast: its row says so.
  const asFast = ultrafast ? new Set<string>() : ultrafastPins;
  const custom = new Set(s.custom);
  const all = allModels(served, s.custom);
  const enabled = enabledOf(all, s.overrides);
  const pins = new Set(uses.map((u) => modelKey(u.model)));
  // A bot's name and picks only to a caller who may read its machine and sees it; its pick still marks the model pinned.
  const users = usedBy(await namedTo(tx, caller, uses));
  return {
    canEdit,
    companies: COMPANIES.map((company) => ({
      company,
      connected: connected.includes(company),
      source: served?.[company] === undefined ? "fallback" : "live",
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

/**
 * Every device reads the lists again (the hub's `ai_models.changed`), and a lead whose Auto now lands elsewhere switches
 * automatically, keeping its chat.
 */
async function changed(tx: Tx, clock: Clock, model: string): Promise<void> {
  await leadProfileChanged(tx);
  await append(tx, clock, { at: isoMs(clock.now()), type: "ai_models.changed", summary: `Models changed in Settings › AI & models (${shortName(model)})`, data: { model } });
}

/** Switches a model on or off, at every speed. */
export async function setSwitch(tx: Tx, clock: Clock, model: string, enabled: boolean): Promise<void> {
  await tx`insert into ai_models (model, fast, company, enabled) values (${model}, 0, ${companyOf(model)}, ${enabled ? 1 : 0})
    on conflict (team_id, model, fast) do update set enabled = excluded.enabled`;
  await changed(tx, clock, model);
}

/** Only owners and admins change which models are on. */
/**
 * Why a model fleetd knows but no longer lists can't be picked or switched on, in the same words from both (fleetd's
 * hub/projects/models.ts): an older model has no switch, but Add a model ID brings it back.
 */
export function notListed(model: string): ToolError | undefined {
  if (!unlisted(model)) return undefined;
  return new ToolError(
    "invalid",
    `${shortName(model)} isn't listed in ${aiPage()} any more; add it there with Add a model ID.`,
    `Type ${model} under Add a model ID in ${aiPage()} (ai_model_add); it's on once its test call works.`,
  );
}

/** An owner or admin, whose change then has the AI settings' turn. */
async function requireAdmin(call: Pick<Call, "tx" | "caller">): Promise<void> {
  if (await administrator(call.tx, call.caller)) {
    await lockSettings(call.tx);
    return;
  }
  throw new ToolError("forbidden", "Only the workspace's owners and admins change which models are on.", `Ask an owner or admin; they change it on ${aiPage()}.`);
}

export async function aiModelsGet(call: Call, served?: ServedModels): Promise<AiModelsGetOutput> {
  requireRole(call.caller, "read");
  return await modelsView(call, served);
}

export async function aiModelSet(call: Call, input: AiModelSetInput, served?: ServedModels): Promise<AiModelsGetOutput> {
  requireRole(call.caller, "operate");
  await requireAdmin(call);
  if (isConnectionModel(input.model)) throw new ToolError("invalid", "An added endpoint's model is switched on its endpoint.", "Use ai_connection_model_set.");
  // An app from before speeds sends `fast` for a fast mode's own row: the switch is the model's.
  const key = modelKey(input.model);
  if (!(await modelsOn(call.tx, served)).keys.has(key)) {
    throw (
      notListed(input.model) ??
      new ToolError("invalid", `${shortName(input.model)} is not in this workspace's model lists.`, "Pick one of ai_models_get's models, or add its ID.")
    );
  }
  await setSwitch(call.tx, call.clock, input.model, input.enabled === true);
  const name = shortName(input.model);
  const pinned = (await pinnedKeys(call.tx)).has(key);
  const next = input.enabled
    ? `${name} is on: the pickers, the lead's Models list and Auto may use it.`
    : `${name} is off: the pickers, the lead's Models list and Auto skip it${pinned ? "; the picks that name it keep running on it" : ""}.`;
  return { ...(await modelsView(call, served)), next };
}

export async function aiModelRemove(call: Call, input: AiModelRemoveInput, served?: ServedModels): Promise<AiModelsGetOutput> {
  requireRole(call.caller, "operate");
  await requireAdmin(call);
  const gone = await call.tx<{ model: string }[]>`delete from ai_models where model = ${input.model} and custom = 1 returning model`;
  if (gone.length === 0) throw new ToolError("invalid", `${input.model} is not a model ID a person added.`, "Switch fleetd's own models off instead.");
  await changed(call.tx, call.clock, input.model);
  const pinned = (await pinnedKeys(call.tx)).has(modelKey(input.model));
  return { ...(await modelsView(call, served)), next: `${shortName(input.model)} is removed${pinned ? "; the picks that name it keep running on it" : ""}.` };
}

const COMPANY_NAME: Record<AiCompany, string> = { claude: "Claude", google: "Google", openai: "OpenAI", xai: "Grok Build" };

/** A machine that can make Add a model ID's call, and the sign-in it makes it on (`personId`: a person's Claude
 * subscription or ChatGPT sign-in). */
export type Tester = { machine: string; personId?: string };

export async function testersFor(tx: Tx, company: AiCompany, personId: string): Promise<Tester[] | { why: string; next: string; none?: true }> {
  const [key, links, logins, setup, person] = await together(
    company === "google" ? geminiKey(tx) : company === "openai" ? openaiKey(tx) : company === "xai" ? xaiKey(tx) : hubApi(tx),
    machineLinks(tx),
    tx<{ machine_id: string; out: boolean }[]>`select machine_id, coalesce(runner ->> 'cause' = 'claude_login', false) as out from machine_links where runner is not null`,
    company === "claude" ? claudeSetup(tx) : company === "openai" ? modelSetup(tx, "openai") : Promise.resolve(undefined),
    company === "claude" ? getPerson(tx, personId) : Promise.resolve(undefined),
  );
  const can = (m: string, cap: string) => links.get(m)?.linked === true && links.get(m)?.capabilities.includes(cap) === true;
  const able = (m: string) => can(m, CAP_MODEL_TEST) && (company !== "openai" || can(m, CAP_CODEX)) && (company !== "xai" || can(m, CAP_XAI_KEY_TEST));
  const out: Tester[] = [];
  const holder = (key?.sealedOn ?? []).map((s) => s.machineId).find(able);
  if (holder !== undefined) out.push({ machine: holder });
  const name = COMPANY_NAME[company];
  const own = (machine: string) => {
    const chosen = setup?.runsOn({ person: personId }, machine);
    if (chosen?.kind !== "account" || chosen.account.kind !== "person") return;
    if (chosen.account.accountId && !can(machine, CAP_ACCOUNT_SLOTS)) return;
    return { machine, personId: accountKey(chosen.account) };
  };
  if (company === "openai") {
    const machines = [...links.keys()].sort((first, second) => Number(second === RUNNER_ID) - Number(first === RUNNER_ID));
    for (const machine of machines) {
      if (!can(machine, CAP_MODEL_TEST_SIGNIN) || !can(machine, CAP_CODEX)) continue;
      const tester = own(machine);
      if (tester) {
        out.push(tester);
        break;
      }
    }
    if (out.length > 0) return out;
    if (!key && !setup?.accountsOf(personId).length) {
      return { why: "Not added: connect your ChatGPT sign-in or a workspace OpenAI key to test it.", next: "Sign in with ChatGPT or save an OpenAI API key under OpenAI, then try again.", none: true };
    }
    return {
      why: "Not added: no machine holding the workspace's OpenAI key or a ChatGPT sign-in is online with a fleetd new enough to test a model ID.",
      next: "Start or update fleetd on one of them, then try again.",
    };
  }
  if (out.length > 0) return out;
  if (company === "claude") {
    const tester = own(RUNNER_ID);
    if (tester && able(RUNNER_ID)) return [tester];
  }
  if (person?.role === "owner") {
    const loggedOut = new Set(logins.filter((l) => l.out).map((l) => l.machine_id));
    const found = [...links.keys()].sort().find((m) => m !== RUNNER_ID && able(m) && !loggedOut.has(m));
    if (found !== undefined) return [{ machine: found }];
  }
  if (key) return { why: `Not added: no machine holding the workspace's ${name} key is online with a fleetd new enough to test a model ID.`, next: "Start or update fleetd on one of them, then try again." };
  return company === "claude"
    ? { why: "Not added: no machine with a Claude login or the workspace's Claude key is online to test it.", next: "Connect a Claude subscription or save a Claude API key under Claude, then try again." }
    : { why: `Not added: this workspace has no ${name} key to test it with.`, next: `Save a ${name} API key under ${name}, then try again.`, none: true };
}

/** One tiny call on `model` through `tester`: undefined when it worked, else the provider's words. */
async function testOn(out: { service: Service; team: string }, tester: Tester, company: AiCompany, model: string): Promise<string | undefined> {
  const call = { op: "model_test", provider: company, model, ...(tester.personId !== undefined ? { personId: tester.personId } : {}) };
  const answer = await sessionCall(out, tester.machine, call);
  if (answer.kind !== "model_test") throw new ToolError("failed", `Not added: the test machine answered ${String(answer.kind)}.`, "Try again.");
  if (answer.ok === true) return undefined;
  return typeof answer.error === "string" && answer.error.trim() !== "" ? answer.error.trim() : "the call failed and said nothing";
}

/**
 * One tiny call on `model` through the testers in turn, on the workspace's key and, when the key can't be used (no
 * credit, refused), on a ChatGPT sign-in next: throws in plain words when it was refused, saying when the ID is none
 * the provider has (with the closest one fleetd knows) or when it was refused for credit or billing instead.
 */
async function tryModel(out: { service: Service; team: string }, testers: Tester[], company: AiCompany, model: string, known: string[]): Promise<void> {
  let said = "";
  for (const tester of testers) {
    const refused = await testOn(out, tester, company, model);
    if (refused === undefined) return;
    said = refused;
    // Only a login that can't be used hands the test on; any other refusal is the ID's.
    const kind = testRefusalOf(refused);
    if (kind !== "billing" && kind !== "login") break;
  }
  const words = testRefusal(company, model, said, known);
  throw new ToolError("invalid", words.message, words.next);
}

type Outside = { service: Service; team: string; clock: Clock; caller: Call["caller"] };

/**
 * `ai_model_add`: checked, then for an ID not listed yet one tiny call on it with no transaction open, then saved on.
 * One listed already (fleetd's own or a live list's) is switched on instead.
 */
export async function aiModelAdd(out: Outside, input: AiModelAddInput, served?: ServedModels): Promise<AiModelsGetOutput> {
  const within = async <T>(work: (call: Call) => Promise<T>): Promise<T> => (await out.service.db.transaction(out.team, (tx) => work({ ...out, tx } as Call))) as T;
  const company = input.company;
  const model = input.model;
  const step = await within(async (call): Promise<{ done: AiModelsGetOutput } | { listed: true } | { testers: Tester[]; known: string[] }> => {
    requireRole(call.caller, "operate");
    await requireAdmin(call);
    if (!COMPANIES.includes(company)) throw new ToolError("invalid", `${String(company)} is not a company fleetd runs.`, `Use one of: ${COMPANIES.join(", ")}.`);
    const why = validModelId(company, model);
    if (why !== undefined) throw new ToolError("invalid", `Not added: ${why}`, "Type the provider's own model ID.");
    const refused = antigravityRefusal(model, served);
    if (refused) throw new ToolError("invalid", `${refused}.`, "Choose another model.");
    const s = await switchesOf(call.tx);
    const listed = allModels(served, s.custom).find((m) => m.id === model);
    if (listed !== undefined && listed.custom !== true) {
      await setSwitch(call.tx, call.clock, model, true);
      return { done: { ...(await modelsView(call, served)), next: `${listed.name} was already listed; it is on now.` } };
    }
    // On the key's own models list as a chat model, it's real, this key reaches it and it answers a turn: no call
    // needed, so none paid for. Anything else (an image or embedding model, a list that doesn't say which are chat
    // models such as OpenAI's or a proxy's, an ID behind a routing prefix the list leaves out, no list at all) gets one
    // tiny call to decide. Only the exact ID counts: a dated snapshot or a reasoning-level variant on the list says
    // nothing of whether the ID as typed is served.
    if (chatListed(out.service, out.team, company)?.has(model) === true) return { listed: true as const };
    const testers = await testersFor(call.tx, company, call.caller.person!.personId);
    if ("why" in testers) throw new ToolError(testers.none ? "invalid" : "machine_offline", testers.why, testers.next);
    // What a wrong ID's answer may suggest instead: what the company serves this workspace and the IDs added.
    return { testers, known: allModels(served, s.custom).filter((m) => m.company === company && m.fast !== true).map((m) => m.id) };
  });
  if ("done" in step) return step.done;
  if ("testers" in step) await tryModel(out, step.testers, company, model, step.known);
  // A key's live list may name it from now on.
  invalidateServed(out.service, out.team, company);
  return await within(async (call) => {
    await requireAdmin(call);
    await call.tx`insert into ai_models (model, fast, company, enabled, custom) values (${model}, 0, ${company}, 1, 1)
      on conflict (team_id, model, fast) do update set enabled = 1, custom = 1`;
    await changed(call.tx, call.clock, model);
    const said = "listed" in step ? `Added ${shortName(model)} from ${COMPANY_NAME[company]}'s models list` : `${shortName(model)} worked and is on`;
    return { ...(await modelsView(call, served)), next: `${said}: the pickers, the lead's Models list and Auto may use it.` };
  });
}
