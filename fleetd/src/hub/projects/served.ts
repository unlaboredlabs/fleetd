// What models each company's workspace API key actually serves (Claude, Google Gemini, OpenAI): asked through a linked
// machine holding the key (`claude_models`), cached per hub for SERVED_FRESH_MS (SERVED_RETRY_MS after an error),
// invalidated immediately when the key or its endpoint changes, and bounded by SERVED_WAIT_MS so a slow endpoint never
// blocks reads. When no workspace key exists, or no list was ever had for it, that company stays unchecked
// (`undefined`) and falls back to fleetd's catalog. A failed or empty ask keeps the last list the endpoint gave, and a
// model that drops out of an answer stays served until it has been missing for SERVED_GONE_MS: a proxy such as
// CLIProxyAPI hides every model of an account it is briefly cooling down, and one such answer must not refuse spawns.
// Grok 5 Beta always needs a positive answer from the selected account, including a subscription.
import { accountKey } from "../../shared/account_key.ts";
import { GrokLists, holder, leadHolder, type Holder } from "./grok_models.ts";
import { ModelAccountStore, providerFor } from "../model_accounts/index.ts";
import { events } from "../store/events.ts";
import { isoMs } from "../store/time.ts";
import type { AiCompany, ClaudeAccount } from "../../shared/contracts.ts";
import { COMPANIES, GROK_5_BETA, type ServedModels } from "../../shared/ai_models.ts";
import { CAP_CLAUDE_MODELS, CAP_GROK_MODELS, CAP_PROVIDER_MODELS } from "../../shared/node_link.ts";
import type { ApiModel, GrokBeta } from "../../shared/sessions.ts";
import type { Hub } from "../api/hub.ts";
import { linked, nodeCan, sessionCall } from "../link/node_port.ts";

/** How long a model list the endpoint gave is reused. */
export const SERVED_FRESH_MS = 10 * 60_000;
/** How long fleetd waits after an endpoint failed to list its models before asking again. */
export const SERVED_RETRY_MS = 60_000;
/** How long a model the last list had must stay missing from the endpoint's answers before it counts as not served. */
export const SERVED_GONE_MS = 10 * 60_000;
/** How long a UI or prompt read waits on the endpoint before answering with the last list and letting the ask finish. */
export const SERVED_WAIT_MS = 1_000;
/** How long `spawn_agent` waits on a cold cache so a slightly slow proxy still gets checked up front. */
export const SERVED_SPAWN_WAIT_MS = 3_000;

const grokLists = (hub: Hub) => hub.area("grok_lists", () => new GrokLists(() => hub.clock.now(), SERVED_FRESH_MS, SERVED_RETRY_MS));
const grokAccounts = (hub: Hub) => new ModelAccountStore(hub.db, providerFor("xai")!);
const ready = (hub: Hub) => (m: string) => linked(hub, m) && nodeCan(hub, m, CAP_GROK_MODELS);

function checkGrok(hub: Hub, h: Holder, waitMs?: number) {
  return grokLists(hub).check(h, async grokSignin => {
    const out = await sessionCall(hub, h.machine, { op: "claude_models", provider: "xai", grokSignin });
    return out.kind === "claude_models" ? out.grokBeta as GrokBeta | undefined : undefined;
  }, waitMs, () => {
    try {
      events(hub).append({ at: isoMs(hub.clock.now()), type: "ai_models.changed", summary: "Grok models updated", data: { company: "xai" } });
    } catch {
      // A late answer may arrive after shutdown.
    }
  });
}

export function grokSigninChanged(hub: Hub, person: string) {
  grokLists(hub).forget(person);
  const h = holder(person, grokAccounts(hub).subscription(person), ready(hub));
  if (h) void checkGrok(hub, h, 0).catch(() => {});
}

export async function grokBetaAllowed(hub: Hub, account: ClaudeAccount): Promise<boolean> {
  if (account.kind === "hub") {
    const key = keyInfo(hub, "xai");
    if (!key?.machine) return false;
    await refreshOne(hub, "xai", SERVED_SPAWN_WAIT_MS);
    const cache = hubCache(hub).get("xai");
    return cache?.key === key.key && !cache.asking && keyInfo(hub, "xai")?.key === key.key && cache.models?.has(GROK_5_BETA) === true;
  }
  const person = accountKey(account);
  const h = holder(person, grokAccounts(hub).subscription(person), ready(hub));
  if (!h || !await checkGrok(hub, h)) return false;
  const current = holder(person, grokAccounts(hub).subscription(person), ready(hub));
  return !!current && !!grokLists(hub).models(current);
}

const ACCOUNT: Record<AiCompany, string> = {
  claude: "hub",
  google: "gemini",
  openai: "openai",
  xai: "xai",
};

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
  xai: CAP_PROVIDER_MODELS,
};

// `chat`: the IDs the list itself says answer a chat turn (`ApiModel.chat`), which Add a model ID adds with no test call.
// `models`/`chat`: the last list the endpoint gave, with the models still in their grace; `gone`: those models, each with
// when it first went missing; `failed`: the last ask listed nothing, so it is asked again sooner.
type Cache = {
  key: string;
  at?: number;
  models?: Set<string>;
  chat?: Set<string>;
  gone?: Map<string, number>;
  failed?: boolean;
  asking?: Promise<Listed | undefined>;
  logged?: string;
};
type Listed = { models: Set<string>; chat: Set<string> };
const caches = new WeakMap<Hub, Map<AiCompany, Cache>>();

function hubCache(hub: Hub): Map<AiCompany, Cache> {
  let map = caches.get(hub);
  if (!map) caches.set(hub, (map = new Map()));
  return map;
}

function accountFor(provider: AiCompany): string | undefined {
  return ACCOUNT[provider];
}

function hostOf(provider: AiCompany, endpoint: string | undefined): string {
  if (endpoint === undefined) return DEFAULT_HOST[provider] ?? provider;
  try {
    return new URL(endpoint).host || endpoint;
  } catch {
    return endpoint;
  }
}

type KeyInfo = { key: string; endpoint?: string; machine?: string };

function keyInfo(hub: Hub, provider: AiCompany): KeyInfo | undefined {
  const account = accountFor(provider);
  if (account === undefined) return undefined;
  const row = hub.db.conn.query<{ data: string }, [string]>("SELECT data FROM claude_accounts WHERE account = ?").get(account);
  if (!row) return undefined;
  let api: { endpoint?: string; sealedOn?: { machineId: string }[] };
  try {
    api = JSON.parse(row.data) as typeof api;
  } catch {
    return undefined;
  }
  const cap = CAPABILITY[provider];
  if (cap === undefined) return undefined;
  const machine = api.sealedOn?.map((s) => s.machineId).find((m) => linked(hub, m) && nodeCan(hub, m, cap));
  return { key: row.data, ...(api.endpoint !== undefined ? { endpoint: api.endpoint } : {}), ...(machine !== undefined ? { machine } : {}) };
}

/**
 * Who can call `provider`'s models on the workspace's key: `key` whether the workspace has one, `machine` a linked
 * machine holding it that can do `cap`.
 */
export function keyHolder(hub: Hub, provider: AiCompany, cap: string): { key: boolean; machine?: string } {
  const account = accountFor(provider);
  if (account === undefined) return { key: false };
  const row = hub.db.conn.query<{ data: string }, [string]>("SELECT data FROM claude_accounts WHERE account = ?").get(account);
  if (!row) return { key: false };
  let api: { sealedOn?: { machineId: string }[] };
  try {
    api = JSON.parse(row.data) as typeof api;
  } catch {
    return { key: false };
  }
  const machine = api.sealedOn?.map((s) => s.machineId).find((m) => linked(hub, m) && nodeCan(hub, m, cap));
  return { key: true, ...(machine !== undefined ? { machine } : {}) };
}

async function ask(hub: Hub, provider: AiCompany, machine: string, host: string, cache: Cache): Promise<Listed | undefined> {
  let listed: ApiModel[] = [];
  let failed: string | undefined;
  try {
    const call = provider === "claude" ? ({ op: "claude_models" } as const) : ({ op: "claude_models", provider } as const);
    const out = await sessionCall(hub, machine, call);
    if (out.kind !== "claude_models") failed = `${machine} answered ${String(out.kind)}`;
    else if (typeof out.error === "string") failed = out.error;
    else if (Array.isArray(out.models)) listed = out.models as ApiModel[];
  } catch (error) {
    failed = (error as Error).message;
  }
  if (failed !== undefined && failed !== cache.logged) {
    console.warn(`models: ${provider} key listed no models through ${host} on ${machine}: ${failed}`);
  }
  cache.logged = failed;
  const ids = listed.map((m) => m.id).filter((id) => id !== "");
  if (ids.length === 0) return undefined;
  return { models: new Set(ids), chat: new Set(listed.filter((m) => m.chat === true && m.id !== "").map((m) => m.id)) };
}

/** Synchronous snapshot of whatever served model sets are cached and still match the workspace's current keys. */
export function cachedServed(hub: Hub): ServedModels {
  const map = caches.get(hub);
  const out: ServedModels = {};
  const lists = hub.peek<GrokLists>("grok_lists");
  if (lists?.lead) {
    const lead = leadHolder(grokAccounts(hub).setup(), ready(hub));
    const models = lead && lists.models(lead);
    if (models) out.xai = models;
  }
  if (!map || map.size === 0) return out;
  for (const provider of COMPANIES) {
    const cache = map.get(provider);
    if (!cache) continue;
    const account = accountFor(provider);
    if (account === undefined) continue;
    const row = hub.db.conn.query<{ data: string }, [string]>("SELECT data FROM claude_accounts WHERE account = ?").get(account);
    if (!row) {
      map.delete(provider);
      continue;
    }
    if (cache.key === row.data && cache.models !== undefined) out[provider] = cache.models;
  }
  return out;
}

/**
 * The IDs `provider`'s cached models list itself says answer a chat turn, while it still matches the workspace's key;
 * undefined when there is no such list.
 */
export function chatListed(hub: Hub, provider: AiCompany): Set<string> | undefined {
  const cache = caches.get(hub)?.get(provider);
  const account = accountFor(provider);
  if (!cache || account === undefined) return undefined;
  const row = hub.db.conn.query<{ data: string }, [string]>("SELECT data FROM claude_accounts WHERE account = ?").get(account);
  return row && cache.key === row.data ? cache.chat : undefined;
}

/** Drops the cached served-model list for `provider` (or all providers) so the next refresh queries the endpoint again. */
export function invalidateServed(hub: Hub, provider?: AiCompany): void {
  const map = caches.get(hub);
  if (!map) return;
  if (provider === undefined) map.clear();
  else map.delete(provider);
}

/**
 * Takes `got`, the endpoint's answer at `now`, into `cache`. Nothing listed keeps the last list. A model the last list
 * had and `got` lacks stays in it, with its chat mark, until it has been missing SERVED_GONE_MS.
 */
function take(cache: Cache, got: Listed | undefined, now: number): void {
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
  const chat = new Set(got.chat);
  for (const id of gone.keys()) if (cache.chat?.has(id)) chat.add(id);
  cache.models = new Set([...got.models, ...gone.keys()]);
  cache.chat = chat;
  cache.gone = gone.size > 0 ? gone : undefined;
}

async function refreshOne(hub: Hub, provider: AiCompany, waitMs: number): Promise<Set<string> | undefined> {
  const map = hubCache(hub);
  const info = keyInfo(hub, provider);
  if (provider === "xai") {
    const lists = grokLists(hub);
    lists.lead = !info && hub.db.conn.query("SELECT 1 FROM model_accounts WHERE provider = 'xai' LIMIT 1").get()
      ? leadHolder(grokAccounts(hub).setup(), ready(hub)) : undefined;
    if (lists.lead) {
      map.delete(provider);
      return checkGrok(hub, lists.lead, waitMs);
    }
  }
  if (!info) {
    map.delete(provider);
    return undefined;
  }
  let c = map.get(provider);
  if (c?.key !== info.key) map.set(provider, (c = { key: info.key }));
  const cache = c;
  if (info.machine === undefined) return cache.models;
  const age = hub.clock.now() - (cache.at ?? Number.NaN);
  // A failed ask, or a model in its grace, asks again soon: the model comes back or its grace runs out on time.
  const fresh = cache.models !== undefined && cache.failed !== true && cache.gone === undefined ? SERVED_FRESH_MS : SERVED_RETRY_MS;
  if (cache.at !== undefined && age >= 0 && age < fresh) return cache.models;
  const machine = info.machine;
  cache.asking ??= ask(hub, provider, machine, hostOf(provider, info.endpoint), cache)
    .catch((error: unknown) => {
      console.warn(`models: ${provider} key's models were not asked:`, error);
      return undefined;
    })
    .then((got) => {
      take(cache, got, hub.clock.now());
      cache.asking = undefined;
      return got;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), waitMs)));
  const answered = await Promise.race([cache.asking, late]);
  clearTimeout(timer);
  return cache.models;
}

/** Refreshes the served model lists for `providers` (default: all companies with a workspace key) and returns all known served sets. */
export async function refreshServed(
  hub: Hub,
  opts?: { providers?: readonly AiCompany[]; waitMs?: number },
): Promise<ServedModels> {
  const providers = opts?.providers ?? COMPANIES;
  const waitMs = opts?.waitMs ?? SERVED_WAIT_MS;
  await Promise.all(providers.map((p) => refreshOne(hub, p, waitMs)));
  return cachedServed(hub);
}
