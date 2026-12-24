// What an added model endpoint may be and how it is shown, over plain rows: the hub (./store.ts, ./tools.ts) and
// fleetd cloud (`fleetd/hub/connections/rules`) read their own tables into these rows and share the rest, so an
// endpoint can't be one thing here and another there. No store, no network, no key.
import type { AiConnection, AiConnectionFailure, AiConnectionKind, AiConnectionModel, AiConnectionProblem, AiConnectionTried, AiModel, Effort } from "../../shared/contracts.ts";
import {
  CONTEXT_MIN,
  connectionCompany,
  connectionModelName,
  type ConnectionProbe,
  type KeyHeader,
  KINDS,
  type ListedModel,
  type SessionConnection,
  startLevel,
  UNSAID_LEVELS,
  validEndpointModelId,
} from "../../shared/connections.ts";
import { addressProblem, CREDIT } from "../../shared/connection_probe.ts";
import { EFFORTS, nearestBelow } from "../../shared/efforts.ts";
import { ToolError } from "../../shared/errors.ts";
import type { FailureClass } from "../../shared/sessions.ts";

/** An endpoint as it is kept (`ai_connections`), its columns read. */
export type ConnectionRow = {
  id: string;
  name: string;
  address: string;
  kinds: AiConnectionKind[];
  keyHeader: KeyHeader;
  hasKey: boolean;
  testedAt: string;
  problem?: AiConnectionProblem;
};

/** One of its models (`ai_connection_models`): what the endpoint last said of it, and what a person set. */
export type ConnectionModelRow = {
  id: string;
  /** As last listed; a typed one's is its ID alone. */
  facts: ListedModel;
  /** A person added its ID and the endpoint doesn't list it. */
  typed: boolean;
  /** The endpoint listed it once and no longer does. */
  gone: boolean;
  enabled: boolean;
  /** A person's; absent: the list's. */
  context?: number;
  efforts?: Effort[];
};

const ID = "abcdefghijklmnopqrstuvwxyz0123456789";
/** A new endpoint's id: 8 letters and digits. */
export const newConnectionId = (): string => {
  let id = "";
  // 252 is the most of a byte that splits into 36 evenly.
  while (id.length < 8) for (const byte of crypto.getRandomValues(new Uint8Array(16))) if (byte < 252 && id.length < 8) id += ID[byte % 36];
  return id;
};

const NAME_MAX = 40;
const CONTEXT_MAX = 100_000_000;

/** Why `name` can't be an endpoint's, beside the `others` there are; undefined when it can. Trim it first. */
export function nameProblem(name: string, others: readonly { name: string }[]): string | undefined {
  if (name === "") return "An endpoint needs a name";
  if ([...name].length > NAME_MAX) return `An endpoint's name has at most ${NAME_MAX} characters`;
  if (/[\p{Cc}\p{Cf}`]/u.test(name)) return "An endpoint's name can't have line breaks, backticks or hidden characters";
  if (others.some((o) => o.name.toLowerCase() === name.toLowerCase())) return `There already is an endpoint called ${name}`;
  return undefined;
}

export const contextProblem = (context: number): string | undefined =>
  !Number.isSafeInteger(context) || context < 1 || context > CONTEXT_MAX
    ? "A context size is a whole number of tokens"
    : context < CONTEXT_MIN
      ? `An agent needs a model with a context of at least ${CONTEXT_MIN.toLocaleString("en-US")} tokens`
      : undefined;

/** Why a saved key can't go to `to`, where its endpoint `from` is to be; undefined on the same host. A key goes only
 * where a person typed it for: a wrong address would have it before its test failed. */
export function keyStays(from: string, to: string): AiConnectionFailure | undefined {
  const [was, now] = [new URL(from), new URL(to)];
  return was.origin === now.origin ? undefined : { at: "key", text: `Type the key for ${now.host}: the saved one goes only to ${was.host}` };
}

/** What is wrong with what a person typed, by its field; undefined when it can be tested. */
export function typedProblem(input: { address?: string; model?: { id: string; context: number } }): AiConnectionFailure | undefined {
  const address = input.address === undefined ? undefined : addressProblem(input.address);
  if (address !== undefined) return { at: "address", text: address };
  if (input.model === undefined) return undefined;
  if (!validEndpointModelId(input.model.id)) return { at: "model", text: "A model ID has letters, digits and . _ - : / @ only, no spaces" };
  const context = contextProblem(input.model.context);
  return context === undefined ? undefined : { at: "context", text: context };
}

/** The way of asking its models are run on, of those it answers. */
export const runKind = (kinds: readonly AiConnectionKind[]): (typeof KINDS)[number] => KINDS.find((k) => kinds.includes(k)) ?? "chat";

export const contextOf = (m: ConnectionModelRow): number | undefined => m.context ?? m.facts.context;
export const levelsOf = (m: ConnectionModelRow): Effort[] => m.efforts ?? m.facts.levels ?? [...UNSAID_LEVELS];
export const modelNameOf = (m: ConnectionModelRow): string => m.facts.name ?? m.id;
/** `effort` as `m` takes it: the nearest level below it, its lowest under that; as it is for one that takes none. */
export const effortFor = (m: ConnectionModelRow, effort: Effort): Effort => nearestBelow(levelsOf(m), effort);

/**
 * The models after a test: `rows` as they were, `listed` as the endpoint lists them now, `pinned` the IDs a pick
 * names. What a person set stays. One no longer listed goes, unless a person switched it on, set something on it or
 * picked it: then it stays, `gone`. A typed one the list names now is an ordinary one.
 */
export function mergeModels(rows: readonly ConnectionModelRow[], listed: readonly ListedModel[], pinned: ReadonlySet<string> = new Set()): ConnectionModelRow[] {
  const before = new Map(rows.map((r) => [r.id, r]));
  const names = new Set(listed.map((m) => m.id));
  return [
    ...listed.map((facts): ConnectionModelRow => ({ enabled: false, ...before.get(facts.id), id: facts.id, facts, typed: false, gone: false })),
    ...rows
      .filter((r) => !names.has(r.id) && (r.typed || r.enabled || r.context !== undefined || r.efforts !== undefined || pinned.has(r.id)))
      .map((r) => (r.typed ? r : { ...r, gone: true })),
  ];
}

/** `rows` with `typed`, a model ID a person typed and a test just worked on, switched on at the context they gave. One
 * the endpoint's list doesn't have is theirs from then on, though it was listed once. */
export function withTyped(rows: readonly ConnectionModelRow[], typed: { id: string; context: number }): ConnectionModelRow[] {
  const found = rows.find((r) => r.id === typed.id);
  const on: ConnectionModelRow = { ...(found ?? { id: typed.id, facts: { id: typed.id } }), typed: found === undefined || found.typed || found.gone, gone: false, enabled: true, ...(found?.facts.context === typed.context ? {} : { context: typed.context }) };
  return found === undefined ? [...rows, on] : rows.map((r) => (r === found ? on : r));
}

/** Why `m` can't be switched on; undefined when it can. */
export function switchProblem(m: ConnectionModelRow, endpoint: string): string | undefined {
  const name = modelNameOf(m);
  if (m.facts.tools === false) return `${name} can't call tools, which every agent needs`;
  if (m.gone) return `${endpoint} no longer lists ${name}`;
  const context = contextOf(m);
  if (context === undefined) return `${endpoint} doesn't say how much context ${name} has: set its context size first`;
  const problem = contextProblem(context);
  return problem === undefined ? undefined : `${name} has a context of ${context.toLocaleString("en-US")} tokens. ${problem}`;
}

/** A model as `ai_connections_get` and `ai_connection_models_get` show it. */
export function modelView(connectionId: string, m: ConnectionModelRow, usedBy?: readonly string[]): AiConnectionModel {
  const { facts } = m;
  const context = contextOf(m);
  const efforts = levelsOf(m);
  return {
    id: m.id,
    model: connectionModelName(connectionId, m.id),
    name: modelNameOf(m),
    enabled: m.enabled,
    efforts,
    defaultEffort: startLevel(efforts),
    ...(context === undefined ? {} : { context }),
    ...(m.context === undefined ? {} : { contextSet: true as const }),
    ...(facts.levels === undefined ? {} : { effortsSaid: facts.levels }),
    ...(m.efforts === undefined ? {} : { effortsSet: true as const }),
    ...(facts.maker === undefined ? {} : { maker: facts.maker }),
    ...(facts.maxOutput === undefined ? {} : { maxOutput: facts.maxOutput }),
    ...(facts.price === undefined ? {} : { price: facts.price }),
    ...(facts.priceVaries === undefined ? {} : { priceVaries: facts.priceVaries }),
    ...(facts.images === undefined ? {} : { images: facts.images }),
    ...(facts.tools === undefined ? {} : { tools: facts.tools }),
    ...(m.typed ? { typed: true as const } : {}),
    ...(m.gone ? { gone: true as const } : {}),
    ...(usedBy === undefined || usedBy.length === 0 ? {} : { usedBy: [...usedBy] }),
  };
}

/** An endpoint as `ai_connections_get` shows it. `models`: the ones on, typed or changed; `usedBy`: by a pick's name. */
export function connectionView(
  c: ConnectionRow,
  models: readonly ConnectionModelRow[],
  more: { listed: number; missingOn?: readonly string[]; usedBy?: ReadonlyMap<string, string[]> },
): AiConnection {
  return {
    id: c.id,
    name: c.name,
    address: c.address,
    kinds: c.kinds,
    hasKey: c.hasKey,
    listed: more.listed,
    models: models.map((m) => modelView(c.id, m, more.usedBy?.get(connectionModelName(c.id, m.id)))),
    testedAt: c.testedAt,
    ...(c.problem === undefined ? {} : { problem: c.problem }),
    ...(more.missingOn === undefined || more.missingOn.length === 0 ? {} : { missingOn: [...more.missingOn] }),
  };
}

/** A model as the pickers, a spawn and the lead's Models list take it. `refused`: the endpoint's own words of a run it
 * refused for the model, if any. */
export function pickable(c: Pick<ConnectionRow, "id" | "name">, m: ConnectionModelRow, refused?: string): AiModel {
  const efforts = levelsOf(m);
  const why = m.gone ? `${c.name} no longer lists it` : refused;
  return {
    id: connectionModelName(c.id, m.id),
    name: modelNameOf(m),
    company: connectionCompany(c.id),
    connection: { id: c.id, name: c.name, model: m.id, ...(m.facts.maker === undefined ? {} : { maker: m.facts.maker }) },
    efforts,
    defaultEffort: startLevel(efforts),
    ...(why === undefined ? {} : { refused: why }),
  };
}

/** What a launch on `m` carries. */
export function sessionConnection(c: ConnectionRow, m: ConnectionModelRow): SessionConnection {
  const { price, maxOutput } = m.facts;
  return {
    id: c.id,
    name: c.name,
    address: c.address,
    kind: runKind(c.kinds),
    keyHeader: c.keyHeader,
    hasKey: c.hasKey,
    model: {
      id: m.id,
      name: modelNameOf(m),
      context: contextOf(m) ?? CONTEXT_MIN,
      ...(maxOutput === undefined ? {} : { maxOutput }),
      ...(price === undefined ? {} : { price }),
      images: m.facts.images === true,
      levels: levelsOf(m),
    },
  };
}

export type LaunchRefusal = { message: string; fix: string };

/**
 * What a launch on the endpoint model `id` carries: `c` and `m` as they are kept, `held` whether `machine` has the key.
 * One that was removed is refused, never run on another endpoint's model of that ID.
 */
export function launchOf(id: string, c: ConnectionRow | undefined, m: ConnectionModelRow | undefined, held: boolean, machine: string): SessionConnection | LaunchRefusal {
  if (c === undefined) return { message: `The endpoint ${id} ran on was removed.`, fix: "Pick another model for it." };
  if (m === undefined) return { message: `${id} was removed from ${c.name}.`, fix: "Pick another model for it." };
  if (c.hasKey && !held) return { message: `${machine} doesn't have the key of ${c.name} yet.`, fix: "It gets it from a machine that does, once one is online. Or save the key again." };
  return sessionConnection(c, m);
}

/** A pick that went to Auto as its model was removed: "Kimi K3 on Acme". */
export const lostWords = (c: Pick<ConnectionRow, "name">, m: ConnectionModelRow | undefined, id: string): string => `${m === undefined ? id : modelNameOf(m)} on ${c.name}`;

/** What a run's failure says of its endpoint; undefined when it says nothing of it. */
export function problemOf(name: string, failure: { class: FailureClass; message: string; apiStatus?: number; resetAt?: string }, since: string): AiConnectionProblem | undefined {
  const until = failure.resetAt === undefined ? {} : { until: failure.resetAt };
  switch (failure.class) {
    case "auth":
      return { kind: "key", since, text: `${name} refuses the key` };
    case "usage_limit":
      return failure.apiStatus === 402 || CREDIT.test(failure.message)
        ? { kind: "credit", since, text: `${name} says the key has no credit left`, ...until }
        : { kind: "limit", since, text: `${name} is at its limit`, ...until };
    case "rate_limit":
      return { kind: "limit", since, text: `${name} is at its limit`, ...until };
    case "network":
      return { kind: "unreachable", since, text: `${name} doesn't answer` };
    default:
      return undefined;
  }
}

/** What the session's relay says of a model its endpoint doesn't have: it alone tells that from a request the model
 * refuses (node/runner/host/opencode_relay.ts). */
const GONE = /doesn't know the model\b/u;
/** Whether a run failed as its endpoint has no such model. */
export const modelGone = (failure: { class: FailureClass; message: string }): boolean =>
  (failure.class === "invalid_request" || failure.class === "other") && GONE.test(failure.message);

/** What a removal did, for its answer's `next`; `users` as `usedBy` has them. */
export const removedNext = (what: string, users: readonly string[]): string =>
  users.length === 0 ? `${what} is removed.` : `${what} is removed. Now on Auto, as they ran on it: ${users.join(", ")}.`;

/** What switching a model on or off did, for its answer's `next`; `on` undefined: only its context or levels changed. */
export const switchedNext = (name: string, on: boolean | undefined): string =>
  on === undefined
    ? "Saved."
    : on
      ? `${name} is on: the pickers and the lead's Models list have it.`
      : `${name} is off: the pickers and the lead's Models list skip it; a pick that names it keeps running on it.`;

export const noConnection = () => new ToolError("not_found", "That endpoint isn't there any more.", "ai_connections_get lists them.");
export const noModel = (endpoint: string, id: string) => new ToolError("not_found", `${endpoint} has no model ${id}.`, "ai_connection_models_get lists them.");

/** A typed model that only answers in a way its endpoint's others aren't asked. */
export const otherKind = (endpoint: string, model: string): AiConnectionFailure => ({
  at: "model",
  text: `${endpoint} answers ${model} in another way than its other models. Add the address again under another name for it`,
});

export type Passed = Extract<ConnectionProbe, { kinds: unknown }>;

/** What a test that didn't pass answers; undefined when it passed. `connection`: the saved one it was of. */
export function untried(found: ConnectionProbe, connection?: AiConnection): AiConnectionTried | undefined {
  const as = connection === undefined ? {} : { connection };
  if ("needsModel" in found) return { ...as, needsModel: true, next: "It lists no models, so the test needs one: call again with model, an ID it serves and its context size in tokens." };
  if ("failure" in found) return { ...as, failure: { at: found.failure.at, text: found.failure.text }, next: "Nothing was saved." };
  return undefined;
}

/** The levels a person chose, in order. */
export function effortsAsked(efforts: readonly Effort[]): Effort[] {
  if (efforts.some((e) => !EFFORTS.includes(e))) throw new ToolError("invalid", `A level is one of ${EFFORTS.join(", ")}.`, "Send some of them, or null for the endpoint's own.");
  return EFFORTS.filter((e) => efforts.includes(e));
}
