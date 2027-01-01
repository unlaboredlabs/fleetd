// The models a profile may pick from the team's own Claude API key: the hub's projects/profiles.ts `models`,
// `apiMachine`, `askModels` and their waits, which the package doesn't export, so they are copied here (marked as
// copies). The Models API is asked through a linked machine whose node holds the key (`claude_models`), at most once
// per MODELS_FRESH_MS (MODELS_RETRY_MS after it couldn't list), again at once when the key changes, and never waited
// on past MODELS_WAIT_MS: the last list (else fleetd's own) answers, and the ask finishes for the next read. A read that
// only shows the lists (a bot's AI settings, Settings › AI) doesn't wait at all; a company's list that then comes in
// and says otherwise tells the apps to read again. A pick saved from them (`checked`) is never saved
// unchecked: with no list from a company's key, or one past MODELS_FRESH_MS, it waits for the one being asked.
//
// What each company's key serves (`servedModels`) keeps its last list through a failed or empty ask, and a model that
// drops out of an answer stays served until it has been missing SERVED_GONE_MS (copy of the hub's): a proxy may
// hide every model of an account it is briefly cooling down, and one such answer must not refuse spawns or hold
// reviews.
//
// What the hub keeps in memory per hub is kept here per instance and team: a droppable cache. Another instance asks
// for itself. It is read with no transaction open: the tools that offer models read them before theirs.
import { accountKey } from "fleetd/hub/claude_accounts/setup";
import { GrokLists, holder, leadHolder, type Holder } from "fleetd/hub/projects/grok_models";
import type { AiCompany, ClaudeAccount, ProfileModel } from "fleetd/contracts";
import { COMPANIES, GROK_5_BETA, type ServedModels } from "fleetd/shared/ai_models";
import { CAP_CLAUDE_MODELS, CAP_GROK_MODELS, CAP_XAI_KEY } from "fleetd/shared/node_link";
import type { ApiModel } from "fleetd/shared/sessions";
import { isoMs } from "fleetd/hub/store/time";
import { append, failure, perInstance, type Service, together } from "../area.ts";
import { apart } from "../db.ts";
import { setup, subscription } from "../vault/model_accounts.ts";
import { machineLinks, type MachineLink } from "../link/rows.ts";
import { executors, READ_TIMEOUT_MS } from "../tasks/executor/index.ts";
import { geminiKey, hubApi, openaiKey, xaiKey } from "../vault/claude_accounts.ts";
import { hasFast, type Listed } from "./profiles.ts";
import type { ClaudeSide } from "./seams.ts";

/** Node capability for `claude_models` with `provider: "google" | "openai"`. */
export const CAP_PROVIDER_MODELS = "provider_models";

/**
 * What models each company's workspace endpoint serves, and whether it serves one: fleetd's own rule
 * (`fleetd/shared/ai_models`), a proxy's routed ID (`proxy/claude-…`) served only when its list names it whole.
 */
export { isModelServed, type ServedModels, unservedReason } from "fleetd/shared/ai_models";

/** How long a list the Models API gave is reused (copy of the hub's MODELS_FRESH_MS). */
export const MODELS_FRESH_MS = 10 * 60_000;
/** How long fleetd's own list stands in after the API couldn't list, before it is asked again (MODELS_RETRY_MS). */
export const MODELS_RETRY_MS = 60_000;
/** How long a read waits on the API before it answers with the last list and lets the ask finish (MODELS_WAIT_MS). */
const MODELS_WAIT_MS = 1_000;
/** How long a model the last list had must stay missing from the key's answers before it counts as not served (copy of the hub's SERVED_GONE_MS). */
export const SERVED_GONE_MS = 10 * 60_000;
/** How long `spawn_agent` waits on a cold cache so a slightly slow proxy still gets checked up front. */
export const SERVED_SPAWN_WAIT_MS = 3_000;

/** The last list asked for the key kept as `key`, the ask still running, and the last failure logged. */
type ModelCache = { key: string; at?: number; listed?: Listed; asking?: Promise<Listed | undefined>; logged?: string };
const caches = perInstance(() => new Map<string, ModelCache>());

/** The host of an endpoint, as logs and errors name it: never its path or anything after (copy of `endpointHost`). */
function endpointHost(endpoint: string | undefined): string {
  if (endpoint === undefined) return "api.anthropic.com";
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

/** The team's API key as kept (which machines hold it), and the first of them linked that can list its models. */
async function apiMachine(service: Service, team: string): Promise<{ key: string; endpoint?: string; machine?: string } | undefined> {
  return await service.db.transaction(team, async (tx) => {
    const api = await hubApi(tx);
    if (!api) return undefined;
    let machine: string | undefined;
    if ((api.sealedOn?.length ?? 0) > 0) {
      const links = await machineLinks(tx);
      for (const { machineId } of api.sealedOn ?? []) {
        const link = links.get(machineId);
        if (link?.linked && link.capabilities.includes(CAP_CLAUDE_MODELS)) {
          machine = machineId;
          break;
        }
      }
    }
    return { key: JSON.stringify(api), ...(api.endpoint !== undefined ? { endpoint: api.endpoint } : {}), ...(machine !== undefined ? { machine } : {}) };
  });
}

async function askModels(service: Service, team: string, machine: string, host: string, cache: ModelCache): Promise<Listed | undefined> {
  let fromApi: ApiModel[] = [];
  let failed: string | undefined;
  try {
    const out = await executors(service).call(team, machine, "read", { op: "claude_models" }, READ_TIMEOUT_MS);
    if (out.kind !== "claude_models") failed = `${machine} answered ${out.kind}`;
    else if (out.error !== undefined) failed = out.error;
    else fromApi = out.models;
  } catch (error) {
    failed = (error as Error).message;
  }
  // Once per failure, not at every retry: profiles fall back to fleetd's own list, and this says why.
  if (failed !== undefined && failed !== cache.logged) {
    console.warn(`models: the team's API key listed no models through ${host} on ${machine}, using fleetd's own list: ${failed}`);
  }
  cache.logged = failed;
  const listed = newestFirst(
    fromApi
      .filter((m) => m.id !== "")
      .map((m): ProfileModel => ({ id: m.id, ...(m.displayName !== undefined ? { displayName: m.displayName } : {}), fast: hasFast(m.id) }) as ProfileModel),
  );
  return listed.length > 0 ? [listed, "api"] : undefined;
}

/** Claude's families, the most capable first, for models of one version. */
const FAMILIES = ["opus", "fable", "sonnet", "haiku"];

/** A Claude model's version from its id (`claude-opus-5-5` 5.5, `claude-3-7-sonnet-20250219` 3.7,
 * `claude-sonnet-4-20250514` 4) and its family's place; undefined for an id that names neither. */
function versionOf(id: string): { version: number[]; family: number } | undefined {
  const parts = id.toLowerCase().split(/[-_.]/);
  // A date (20250514) isn't the version.
  const version = parts.filter((p) => /^\d{1,2}$/.test(p)).map(Number);
  const family = FAMILIES.findIndex((f) => parts.includes(f));
  return version.length === 0 || family === -1 ? undefined : { version, family };
}

/**
 * The models a key lists, newest first: the API's own order is its endpoint's, and a gateway may list the oldest first
 * (Claude 3.5 Haiku ahead of Opus 5.5), which the Providers page and the model pickers then lead with. By version, then
 * family; a model whose id names neither keeps its place after them.
 */
export function newestFirst(models: ProfileModel[]): ProfileModel[] {
  const known = models.flatMap((m) => {
    const v = versionOf(m.id);
    return v ? [{ m, v }] : [];
  });
  known.sort((a, b) => {
    for (let i = 0; i < Math.max(a.v.version.length, b.v.version.length); i++) {
      const d = (b.v.version[i] ?? 0) - (a.v.version[i] ?? 0);
      if (d !== 0) return d;
    }
    return a.v.family - b.v.family;
  });
  return [...known.map((k) => k.m), ...models.filter((m) => versionOf(m.id) === undefined)];
}

/** The team's API key's models, through the claude accounts' row and the machine link; undefined: fleetd's own list. */
export const API_KEY: ClaudeSide = {
  async models(service, team) {
    const api = await apiMachine(service, team);
    if (api?.machine === undefined) return undefined;
    const machine = api.machine;
    const all = caches(service);
    let c = all.get(team);
    if (c?.key !== api.key) all.set(team, (c = { key: api.key }));
    const cache = c;
    const age = service.clock.now() - (cache.at ?? Number.NaN);
    if (cache.at !== undefined && age >= 0 && age < (cache.listed ? MODELS_FRESH_MS : MODELS_RETRY_MS)) return cache.listed;
    cache.asking ??= askModels(service, team, machine, endpointHost(api.endpoint), cache)
      .catch((error: unknown) => {
        console.warn(`models: the team's API key's models weren't asked: ${failure(error)}`);
        return undefined;
      })
      .then((listed) => {
        const at = service.clock.now();
        cache.at = at;
        cache.listed = listed;
        cache.asking = undefined;
        const served = teamServedCache(service, team);
        let kept = served.get("claude");
        if (kept?.key !== api.key) served.set("claude", (kept = { key: api.key }));
        take(kept, listed ? { models: new Set(listed[0].map((m) => m.id)) } : undefined, at);
        return listed;
      });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), MODELS_WAIT_MS)));
    const answered = await Promise.race([cache.asking, late]);
    clearTimeout(timer);
    return answered === "late" ? cache.listed : answered;
  },
};

const grokTeams = perInstance(() => new Map<string, GrokLists>());
function grokLists(service: Service, team: string) {
  const all = grokTeams(service);
  let lists = all.get(team);
  if (!lists) all.set(team, (lists = new GrokLists(() => service.clock.now(), MODELS_FRESH_MS, MODELS_RETRY_MS)));
  return lists;
}

const ready = (links: Map<string, MachineLink>) => (machine: string) => {
  const link = links.get(machine);
  return !!link?.linked && link.capabilities.includes(CAP_GROK_MODELS);
};

function checkGrok(service: Service, team: string, h: Holder, waitMs?: number) {
  return grokLists(service, team).check(h, async grokSignin => {
    const out = await executors(service).call(team, h.machine, "read", { op: "claude_models", provider: "xai", grokSignin }, READ_TIMEOUT_MS);
    return out.kind === "claude_models" ? out.grokBeta : undefined;
  }, waitMs, () => void listedAfter(service, team, "xai", true));
}

function grokHolder(service: Service, team: string, person: string) {
  return service.db.transaction(team, async tx => {
    const [sub, links] = await together(subscription(tx, "xai", person), machineLinks(tx));
    return holder(person, sub, ready(links));
  });
}

export function grokSigninChanged(service: Service, team: string, person: string) {
  grokLists(service, team).forget(person);
  void apart(async () => {
    const h = await grokHolder(service, team, person);
    if (h) await checkGrok(service, team, h);
  }).catch(() => {});
}

export async function grokBetaAllowed(service: Service, team: string, account: ClaudeAccount): Promise<boolean> {
  if (account.kind === "hub") {
    const { keys } = await providerMachines(service, team, ["xai"]);
    const key = keys.get("xai");
    if (!key?.machine) return false;
    const models = await servedForProvider(service, team, "xai", key, 0, true);
    return models?.has(GROK_5_BETA) === true && key.key === JSON.stringify(await service.db.transaction(team, xaiKey));
  }
  const person = accountKey(account);
  const h = await grokHolder(service, team, person);
  if (!h || !await checkGrok(service, team, h)) return false;
  const current = await grokHolder(service, team, person);
  return !!current && !!grokLists(service, team).models(current);
}

const DEFAULT_HOST: Record<AiCompany, string> = {
  claude: "api.anthropic.com",
  google: "generativelanguage.googleapis.com",
  openai: "api.openai.com",
  xai: "api.x.ai",
};

const CAPABILITY: Record<AiCompany, string> = {
  claude: CAP_CLAUDE_MODELS,
  google: CAP_PROVIDER_MODELS,
  openai: CAP_PROVIDER_MODELS,
  xai: CAP_XAI_KEY,
};

// `chat`: the IDs the list itself says answer a chat turn (`chat` on its models), which Add a model ID adds with no test call.
// `answeredBefore`: a read answered while the list was still being asked, so the apps read again once it comes.
// `models`/`chat`: the last list the key gave, with the models still in their grace; `gone`: those models, each with when
// it first went missing; `failed`: the last ask listed nothing, so it is asked again sooner.
type ServedCache = {
  key: string;
  at?: number;
  models?: Set<string>;
  chat?: Set<string>;
  gone?: Map<string, number>;
  failed?: boolean;
  asking?: Promise<ServedList | undefined>;
  logged?: string;
  answeredBefore?: boolean;
};
type ServedList = { models: Set<string>; chat: Set<string> };
const servedCaches = perInstance(() => new Map<string, Map<AiCompany, ServedCache>>());

function teamServedCache(service: Service, team: string): Map<AiCompany, ServedCache> {
  const all = servedCaches(service);
  let map = all.get(team);
  if (!map) all.set(team, (map = new Map()));
  return map;
}

/** Drops the cached served-model list for `provider` (or all providers) of `team` on this instance. */
export function invalidateServed(service: Service, team: string, provider?: AiCompany): void {
  const map = servedCaches(service).get(team);
  if (!map) return;
  if (provider === undefined) map.clear();
  else map.delete(provider);
}

/** Synchronous snapshot of whatever served-model sets are cached for `team` on this instance. */
export function cachedServed(service: Service, team: string): ServedModels {
  const map = servedCaches(service).get(team);
  const out: ServedModels = {};
  const models = grokTeams(service).get(team)?.models();
  if (models) out.xai = models;
  if (!map || map.size === 0) return out;
  for (const [provider, cache] of map) if (cache.models !== undefined) out[provider] = cache.models;
  return out;
}

/** The IDs `provider`'s cached models list for `team` itself says answer a chat turn; undefined with no such list. */
export function chatListed(service: Service, team: string, provider: AiCompany): Set<string> | undefined {
  return servedCaches(service).get(team)?.get(provider)?.chat;
}

function providerHost(provider: AiCompany, endpoint: string | undefined): string {
  if (endpoint === undefined) return DEFAULT_HOST[provider] ?? provider;
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

type KeyOn = { key: string; endpoint?: string; machine?: string };

/**
 * Each of `providers`' workspace key and the linked machine that asks with it, read in one transaction: a person's
 * call that lists models (ai_picks_get, ai_models_get and profiles_list, all three as a bot's settings open) takes one
 * of the connections an instance keeps for people's calls once, not once a company.
 */
async function providerMachines(service: Service, team: string, providers: readonly AiCompany[]) {
  return await service.db.transaction(team, async (tx) => {
    const [linkMap, ...apis] = await together(
      machineLinks(tx),
      ...providers.map((p) => (p === "google" ? geminiKey(tx) : p === "openai" ? openaiKey(tx) : p === "xai" ? xaiKey(tx) : hubApi(tx))),
    );
    const out = new Map<AiCompany, KeyOn>();
    providers.forEach((provider, i) => {
      const api = apis[i];
      const cap = CAPABILITY[provider];
      if (!api || cap === undefined) return;
      let machine: string | undefined;
      for (const { machineId } of api.sealedOn ?? []) {
        const link = linkMap.get(machineId);
        if (link?.linked && link.capabilities.includes(cap)) {
          machine = machineId;
          break;
        }
      }
      out.set(provider, { key: JSON.stringify(api), ...(api.endpoint !== undefined ? { endpoint: api.endpoint } : {}), ...(machine !== undefined ? { machine } : {}) });
    });
    const lead = providers.includes("xai") && !out.has("xai") && (await tx`select 1 from model_accounts where provider = 'xai' limit 1`).length
      ? leadHolder(await setup(tx, "xai"), ready(linkMap)) : undefined;
    return { keys: out, lead };
  });
}

async function askServed(
  service: Service,
  team: string,
  provider: AiCompany,
  machine: string,
  host: string,
  cache: ServedCache,
): Promise<ServedList | undefined> {
  let fromApi: (ApiModel & { chat?: true })[] = [];
  let failed: string | undefined;
  try {
    const call = provider === "claude" ? { op: "claude_models" as const } : ({ op: "claude_models" as const, provider } as unknown as { op: "claude_models" });
    const out = await executors(service).call(team, machine, "read", call, READ_TIMEOUT_MS);
    if (out.kind !== "claude_models") failed = `${machine} answered ${out.kind}`;
    else if (out.error !== undefined) failed = out.error;
    else fromApi = out.models;
  } catch (error) {
    failed = (error as Error).message;
  }
  if (failed !== undefined && failed !== cache.logged) {
    console.warn(`models: ${provider} key listed no models through ${host} on ${machine}: ${failed}`);
  }
  cache.logged = failed;
  const ids = fromApi.map((m) => m.id).filter((id) => id !== "");
  if (ids.length === 0) return undefined;
  return { models: new Set(ids), chat: new Set(fromApi.filter((m) => m.chat === true && m.id !== "").map((m) => m.id)) };
}

/**
 * Takes `got`, the key's answer at `now`, into `cache`. Nothing listed keeps the last list. A model the last list had
 * and `got` lacks stays in it, with its chat mark, until it has been missing SERVED_GONE_MS.
 */
function take(cache: ServedCache, got: { models: Set<string>; chat?: Set<string> } | undefined, now: number): void {
  cache.at = now;
  cache.failed = got === undefined;
  // Beta access needs a positive answer on each refresh, even during a proxy's grace period.
  if (cache.models?.has(GROK_5_BETA) && !got?.models.has(GROK_5_BETA)) {
    cache.models = new Set(cache.models);
    cache.models.delete(GROK_5_BETA);
    cache.chat?.delete(GROK_5_BETA);
  }
  if (got === undefined) return;
  const gone = new Map<string, number>();
  for (const id of cache.models ?? []) {
    if (got.models.has(id)) continue;
    const since = cache.gone?.get(id) ?? now;
    if (now - since < SERVED_GONE_MS) gone.set(id, since);
  }
  // A list with no chat marks (the Claude API key's, through API_KEY) leaves them unknown, as it always did.
  const chat = got.chat === undefined ? undefined : new Set(got.chat);
  if (chat) for (const id of gone.keys()) if (cache.chat?.has(id)) chat.add(id);
  cache.models = new Set([...got.models, ...gone.keys()]);
  cache.chat = chat;
  cache.gone = gone.size > 0 ? gone : undefined;
}

/** How long `cache`'s list is reused: a failed ask, or a model in its grace, asks again soon. */
const freshFor = (cache: ServedCache): number =>
  cache.models !== undefined && cache.failed !== true && cache.gone === undefined ? MODELS_FRESH_MS : MODELS_RETRY_MS;

async function servedForProvider(
  service: Service,
  team: string,
  provider: AiCompany,
  info: KeyOn | undefined,
  waitMs: number,
  checked: boolean,
): Promise<Set<string> | undefined> {
  const map = teamServedCache(service, team);
  if (!info) {
    map.delete(provider);
    return undefined;
  }
  let c = map.get(provider);
  if (c?.key !== info.key) map.set(provider, (c = { key: info.key }));
  const cache = c;
  if (info.machine === undefined) return cache.models;
  const age = service.clock.now() - (cache.at ?? Number.NaN);
  if (cache.at !== undefined && age >= 0 && age < freshFor(cache)) return cache.models;
  const machine = info.machine;
  cache.asking ??= askServed(service, team, provider, machine, providerHost(provider, info.endpoint), cache)
    .catch((error: unknown) => {
      console.warn(`models: ${provider} key's models weren't asked: ${failure(error)}`);
      return undefined;
    })
    .then((got) => {
      const before = cache.models;
      take(cache, got, service.clock.now());
      cache.asking = undefined;
      if (cache.answeredBefore) {
        cache.answeredBefore = false;
        if (!sameIds(before, cache.models)) void listedAfter(service, team, provider);
      }
      return got;
    });
  const asking = cache.asking;
  // A pick is checked against what the key serves now, not a list it may have dropped since: with none fresh, the ask
  // is waited for (bounded by READ_TIMEOUT_MS). A model in its grace still counts as served.
  if (checked) {
    await asking;
    return cache.models;
  }
  if (waitMs <= 0) {
    cache.answeredBefore = true;
    return cache.models;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), waitMs)));
  const answered = await Promise.race([asking, late]);
  clearTimeout(timer);
  if (answered !== "late") return cache.models;
  cache.answeredBefore = true;
  return cache.models;
}

const KEY_NAME: Record<AiCompany, string> = { claude: "Claude", google: "Gemini", openai: "OpenAI", xai: "xAI" };

const sameIds = (a: Set<string> | undefined, b: Set<string> | undefined): boolean => a === b || (a !== undefined && b !== undefined && a.size === b.size && [...a].every((id) => b.has(id)));

/**
 * A company's list came after a read answered without it, and says otherwise: the team's apps read Settings › AI's
 * lists again (`ai_models.changed`, as a change there tells them). Past the read's answer, so none of its connections.
 */
async function listedAfter(service: Service, team: string, provider: AiCompany, signin = false): Promise<void> {
  try {
    await apart(() =>
      service.db.transaction(team, (tx) =>
        append(tx, service.clock, { at: isoMs(service.clock.now()), type: "ai_models.changed", summary: signin ? "Grok models updated" : `Models changed in Settings › AI & models (what the workspace's ${KEY_NAME[provider]} key serves)`, data: { company: provider } }),
      ),
    );
  } catch (error) {
    console.warn(`models: the apps weren't told ${provider}'s key's models came in: ${failure(error)}`);
  }
}

/**
 * Queries what models each company's workspace API key serves, cached per instance and team (droppable cache, read
 * with no transaction open). Companies without a key, capable linked node, or working `/models` endpoint stay omitted.
 */
export async function servedModels(
  service: Service,
  team: string,
  /**
   * `waitMs` 0: answer with the last list (else fleetd's own) at once, as a read that only shows them does. `checked`:
   * a write that saves a pick, which waits for a company's list being asked rather than check against none or an
   * expired one.
   */
  opts?: { providers?: readonly AiCompany[]; waitMs?: number; checked?: boolean },
): Promise<ServedModels> {
  const providers = opts?.providers ?? COMPANIES;
  const waitMs = opts?.waitMs ?? MODELS_WAIT_MS;
  const { keys, lead } = await providerMachines(service, team, providers);
  if (providers.includes("xai") && (lead || grokTeams(service).has(team))) grokLists(service, team).lead = lead;
  const entries = await Promise.all(providers.map(async (p) => {
    const listed = await servedForProvider(service, team, p, keys.get(p), waitMs, opts?.checked === true);
    return [p, p === "xai" && lead ? await checkGrok(service, team, lead, opts?.checked ? undefined : waitMs) : listed] as const;
  }));
  const out: ServedModels = {};
  for (const [p, set] of entries) if (set !== undefined) out[p] = set;
  return out;
}
