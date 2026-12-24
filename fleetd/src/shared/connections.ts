// A connection: a model endpoint a person added by its address, a key and a name (Settings › AI & models). Its shapes
// for the hub, the node and fleetd cloud (`fleetd/shared/connections`). The apps' half, how a pick names a model on
// one, is the apps' own module, read here; the tools' inputs and answers (`ai_connection*`) are the contracts'.
// Nothing here holds a key: it is sealed to the machines (`connection_key`), and a tool says only that there is one.
import type { AiConnectionKind, AiConnectionPrice, BoxPublicKey, Effort, SealedSecret, SecretFingerprint } from "./contracts.ts";

export * from "../../../app/desktop/src/shared/connections.ts";
export type {
  AiConnection,
  AiConnectionFailure,
  AiConnectionKind,
  AiConnectionModel,
  AiConnectionPrice,
  AiConnectionProblem,
  AiConnectionsGetOutput,
  AiConnectionTried,
} from "./contracts.ts";

/** The kinds, in the order a model that answers to several is run on. */
export const KINDS = ["chat", "responses", "messages"] as const satisfies readonly AiConnectionKind[];

/** Each kind's path after the address (which has the endpoint's own `/v1`, when it has one). */
export const KIND_PATH: Record<(typeof KINDS)[number], string> = { chat: "/chat/completions", responses: "/responses", messages: "/messages" };

/** Which header takes the key: `authorization: Bearer …` unless only `x-api-key` was accepted. */
export type KeyHeader = "bearer" | "x-api-key";

export const keyHeaders = (key: string | undefined, header: KeyHeader): Record<string, string> =>
  key === undefined ? {} : header === "bearer" ? { authorization: `Bearer ${key}` } : { "x-api-key": key };

/** The hosts whose `usage.cost` is in US dollars, each by its own docs: the field has no agreed unit, and others bill in
 * another currency. OpenRouter: `cost` is what it charged the account (openrouter.ai/docs/cookbook/administration/usage-accounting),
 * whose "base currency is US dollars" (openrouter.ai/docs/faq, "Credit and billing systems"; the same page has its EU host). */
const DOLLARS = new Set(["openrouter.ai", "eu.openrouter.ai"]);

/** Whether the cost an endpoint at `address` tells in its answers is in US dollars (fleetd cloud asks it too). */
export const saysDollars = (address: string): boolean => DOLLARS.has(new URL(address).hostname);

/** What people type where an endpoint asks for no key. One counts as no key given: hiding such a word in all an
 * endpoint answers would break the code and the tool calls an agent writes. So none of them can be a real key. */
const NO_KEY = new Set(["ollama", "lm-studio", "none", "null", "empty", "EMPTY", "test", "dummy", "fake", "local", "placeholder", "no-key", "not-needed", "sk-no-key-required"]);
const KEY_MIN = 4;

/** Why `key` can't be an endpoint's; undefined when it can. A key fleetd takes is taken out of all the endpoint answers
 * (node/runner/host/key_echo.ts), and a shorter one would take ordinary words with it. */
export const keyProblem = (key: string): string | undefined => (key.length < KEY_MIN ? `An endpoint's key has at least ${KEY_MIN} characters` : undefined);

/** The key that `typed` gives; undefined when it is only a stand-in for none, exactly as in `NO_KEY`. */
export const keyGiven = (typed: string | undefined): string | undefined => (typed === undefined || NO_KEY.has(typed) ? undefined : typed);

/** One model as an endpoint's list has it. An absent field: the list doesn't say. */
export type ListedModel = {
  id: string;
  name?: string;
  maker?: string;
  /** Tokens. */
  context?: number;
  maxOutput?: number;
  price?: AiConnectionPrice;
  /** The list says its price depends on what it routes to. */
  priceVaries?: true;
  images?: boolean;
  tools?: boolean;
  /** Empty: the list says it takes none. */
  levels?: Effort[];
};

/** What the node keeps for a connection with a key, and the session's relay reads at every call: a replaced key works in
 * a running session, a removed one stops it. `value` goes to `endpoint` only. */
export type ConnectionKey = { value: string; endpoint: string };

/** A launch's endpoint and model (`SessionLaunch.connection`): set exactly when `model` names a connection's. No key. */
export type SessionConnection = {
  id: string;
  name: string;
  address: string;
  /** The one the model is run on. */
  kind: AiConnectionKind;
  keyHeader: KeyHeader;
  /** False: the endpoint takes no key, and the node holds none. */
  hasKey: boolean;
  /** Set by fleetd cloud for a linked machine: where the machine's calls may go, checked at each one. `public`: only the
   * public internet; `tailnet`: only the team's own tailnet, by its MagicDNS suffix, and only while the machine is on
   * that one. Absent: wherever the address leads. Every node with CAP_OPENCODE obeys it. */
  reach?: "public" | { tailnet: string };
  /** Set by fleetd cloud where `address` is its relay: `saysDollars` of the endpoint behind it. Absent: told by the
   * address a call goes to. */
  dollars?: boolean;
  model: {
    /** The endpoint's own ID. */
    id: string;
    name: string;
    context: number;
    maxOutput?: number;
    price?: AiConnectionPrice;
    images: boolean;
    /** Empty: send no level. */
    levels: Effort[];
  };
};

/** The node's calls (CAP_CONNECTIONS). */
export type ConnectionCall =
  /** The connection's key, sealed to this node, kept with its address; forgotten without `set`. No `sealed`: the key
   * held stays, with this address. */
  | { op: "connection_key"; connectionId: string; set?: { sealed?: SealedSecret; endpoint: string } }
  /** That key sealed to `to`, another machine's box key. Answers `secret_resealed`. */
  | { op: "connection_key_reseal"; connectionId: string; to: BoxPublicKey }
  /**
   * The test: the address's model list, then one tiny request with a listed model (or `model`) on each kind's path.
   * The key is `trial`'s, kept nowhere; else the one held for `connectionId`; with neither, none is sent.
   */
  | { op: "connection_probe"; address: string; connectionId?: string; trial?: { sealed: SealedSecret }; model?: string };

export type ConnectionReply =
  | { kind: "connection_key_saved"; fingerprint?: SecretFingerprint }
  | ({ kind: "connection_probed" } & ConnectionProbe);

/** What a test found. Its words never hold the key. */
export type ConnectionProbe =
  /** `keyless`: the key it was given is only a stand-in for none (`keyGiven`), so there is none to save. */
  | { kinds: AiConnectionKind[]; keyHeader: KeyHeader; models: ListedModel[]; keyless?: true }
  /** The address answers and lists no models: a test needs a model ID. */
  | { needsModel: true }
  | { failure: ProbeFailure };

export type ProbeFailure = {
  /** The field it is about. */
  at: "address" | "key" | "model";
  why: "unreachable" | "redirect" | "refused_address" | "key" | "credit" | "limit" | "model" | "answer";
  /** One plain sentence. */
  text: string;
};
