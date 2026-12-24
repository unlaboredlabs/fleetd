// The Agent connector on a fleetd cloud workspace (fleetd-cloud src/connections): outside apps and agents (Claude,
// ChatGPT, Grok, Claude Code, a script) reach the bots a person picked through the workspace's MCP address, each as a
// connection of its own: signed in from the app (OAuth) or with a key made here. Plain HTTP calls to the workspace's own
// address with the person's device key, as Sign-in's (signin.ts); owners and admins change them (`canManage`), members
// read the list. A key and a webhook's secret come back once, in the answer that made them, and are never in a list:
// the reader below keeps only the fields it names, so neither lands in a cache. Shared by the desktop's main, its page
// and the phone. Checked by hand, as signin.ts is: no dependency. Self-hosted workspaces have none of it.
import { ago } from "./workspaces";

export const CONNECTIONS_PATH = "/accounts/v1/connections";

/** Can send work (writes in a bot's chat) or Read only (lists the bots and checks on them). */
export type ConnectorAccess = "send" | "read";

export interface ConnectorBot {
  readonly machineId: string;
  readonly projectId: string;
}

export interface Connection {
  readonly id: string;
  /** The app it signed in from ("Claude", "ChatGPT", …) or the key's name. */
  readonly name: string;
  readonly via: "oauth" | "key";
  readonly access: ConnectorAccess;
  /** null: every bot, new ones too. */
  readonly bots: readonly ConnectorBot[] | null;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
  readonly webhook: ConnectorWebhook | null;
}

export interface ConnectorWebhook {
  readonly url: string;
  /** Why fleetd stopped sending (the receiver answered 410 Gone): setting the same address again starts it. */
  readonly stopped?: string;
  /** The last delivery that failed, in plain words; cleared by the next good one. */
  readonly lastError?: string;
}

export interface ConnectorList {
  /** The workspace's MCP address, `https://<team>.fleetd.dev/mcp`. */
  readonly address: string;
  /** Owners and admins: make, change and disconnect. Members read the list. */
  readonly canManage: boolean;
  readonly connections: readonly Connection[];
}

export type ConnectorRequest =
  | { readonly op: "list" }
  | { readonly op: "make"; readonly name: string; readonly access: ConnectorAccess; readonly bots: readonly ConnectorBot[] | null }
  | { readonly op: "change"; readonly id: string; readonly access?: ConnectorAccess | undefined; readonly bots?: readonly ConnectorBot[] | null | undefined }
  | { readonly op: "disconnect"; readonly id: string }
  | { readonly op: "webhook"; readonly id: string; readonly url: string | null }
  | { readonly op: "test"; readonly id: string };

export type ConnectorAnswer =
  | { readonly op: "list"; readonly list: ConnectorList }
  /** `key` and `prompt` (the setup prompt with the key in it) are shown once. */
  | { readonly op: "make"; readonly connection: Connection; readonly key: string; readonly prompt: string }
  | { readonly op: "change"; readonly connection: Connection }
  | { readonly op: "disconnect" }
  /** `secret` only when a new address was set: shown once. */
  | { readonly op: "webhook"; readonly connection: Connection; readonly secret: string | null }
  | { readonly op: "test"; readonly ok: boolean; readonly message: string | null };

const ID = /^[A-Za-z0-9_-]{1,64}$/u;

/** The call a request makes on the workspace's address. */
export const connectorCall = (r: ConnectorRequest): { readonly method: "GET" | "POST"; readonly path: string; readonly body?: unknown } => {
  const at = (id: string, rest = "") => {
    if (!ID.test(id)) throw new Error("Not a connection id.");
    return `${CONNECTIONS_PATH}/${id}${rest}`;
  };
  switch (r.op) {
    case "list":
      return { method: "GET", path: CONNECTIONS_PATH };
    case "make":
      return { method: "POST", path: CONNECTIONS_PATH, body: { name: r.name, access: r.access, bots: r.bots } };
    case "change":
      return { method: "POST", path: at(r.id), body: { ...(r.access === undefined ? {} : { access: r.access }), ...(r.bots === undefined ? {} : { bots: r.bots }) } };
    case "disconnect":
      return { method: "POST", path: at(r.id, "/disconnect"), body: {} };
    case "webhook":
      return { method: "POST", path: at(r.id, "/webhook"), body: { url: r.url } };
    case "test":
      return { method: "POST", path: at(r.id, "/webhook/test"), body: {} };
  }
};

const record = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

const bot = (v: unknown): ConnectorBot | null => {
  const b = record(v);
  return b !== null && text(b.machineId, 200) && text(b.projectId, 200) ? { machineId: b.machineId, projectId: b.projectId } : null;
};

/** One connection as the workspace answers it; only its named fields are kept. */
export const readConnection = (v: unknown): Connection | null => {
  const c = record(v);
  if (c === null || !text(c.id, 64) || !text(c.name, 200) || (c.via !== "oauth" && c.via !== "key") || (c.access !== "send" && c.access !== "read")) return null;
  if (!text(c.createdAt, 64) || !(c.lastUsedAt === null || c.lastUsedAt === undefined || text(c.lastUsedAt, 64))) return null;
  let bots: ConnectorBot[] | null = null;
  if (c.bots !== null && c.bots !== undefined) {
    if (!Array.isArray(c.bots) || c.bots.length > 1000) return null;
    const read = (c.bots as unknown[]).map(bot);
    if (read.some((b) => b === null)) return null;
    bots = read as ConnectorBot[];
  }
  const hook = record(c.webhook);
  if (c.webhook !== null && c.webhook !== undefined && (hook === null || !text(hook.url, 2000))) return null;
  return {
    id: c.id,
    name: c.name,
    via: c.via,
    access: c.access,
    bots,
    createdAt: c.createdAt,
    lastUsedAt: typeof c.lastUsedAt === "string" ? c.lastUsedAt : null,
    webhook:
      hook === null
        ? null
        : { url: hook.url as string, ...(text(hook.stopped, 500) ? { stopped: hook.stopped } : {}), ...(text(hook.lastError, 500) ? { lastError: hook.lastError } : {}) },
  };
};

/** The workspace's answer to a request, checked; null when it isn't one. */
export const readConnectorAnswer = (r: ConnectorRequest, json: unknown): ConnectorAnswer | null => {
  const o = record(json);
  if (o === null) return null;
  switch (r.op) {
    case "list": {
      if (!text(o.address, 500) || !o.address.startsWith("https://") || !Array.isArray(o.connections) || o.connections.length > 1000) return null;
      const connections = (o.connections as unknown[]).map(readConnection);
      if (connections.some((c) => c === null)) return null;
      return { op: "list", list: { address: o.address, canManage: o.canManage === true, connections: connections as Connection[] } };
    }
    case "make": {
      const connection = readConnection(o.connection);
      if (connection === null || !text(o.key, 500)) return null;
      return { op: "make", connection, key: o.key, prompt: text(o.prompt, 20_000) ? o.prompt : "" };
    }
    case "change": {
      const connection = readConnection(o.connection);
      return connection === null ? null : { op: "change", connection };
    }
    case "disconnect":
      return { op: "disconnect" };
    case "webhook": {
      const connection = readConnection(o.connection);
      if (connection === null) return null;
      return { op: "webhook", connection, secret: text(o.secret, 500) ? o.secret : null };
    }
    case "test":
      return typeof o.ok === "boolean" ? { op: "test", ok: o.ok, message: text(o.message, 500) ? o.message : null } : null;
  }
};

// ── Words ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export const CONNECTOR_NAME = "Agent connector";
export const CONNECTOR_LINE = "Let Claude, ChatGPT, Grok or your own agent send work to your bots and hear back.";

export const accessWord = (a: ConnectorAccess): string => (a === "send" ? "Can send work" : "Read only");

/** "Used 5 min ago", or "Not used yet". */
export const usedWord = (c: Pick<Connection, "lastUsedAt">, nowMs: number): string => {
  const at = c.lastUsedAt === null ? Number.NaN : Date.parse(c.lastUsedAt);
  return Number.isNaN(at) ? "Not used yet" : `Used ${ago(at, nowMs)}`;
};

/** Which bots: "Every bot", "No bots", the one bot's title, or "3 bots". */
export const botsWord = (c: Pick<Connection, "bots">, titleOf: (b: ConnectorBot) => string | undefined): string => {
  if (c.bots === null) return "Every bot";
  if (c.bots.length === 0) return "No bots";
  if (c.bots.length === 1) return titleOf(c.bots[0] as ConnectorBot) ?? "1 bot";
  return `${String(c.bots.length)} bots`;
};

const same = (a: ConnectorBot, b: ConnectorBot) => a.machineId === b.machineId && a.projectId === b.projectId;

export const hasBot = (c: Pick<Connection, "bots">, b: ConnectorBot): boolean => c.bots === null || c.bots.some((x) => same(x, b));

/** The bots after ticking or unticking `b`: every bot ticked again comes back as null (new ones too). */
export const toggledBots = (c: Pick<Connection, "bots">, b: ConnectorBot, all: readonly ConnectorBot[]): ConnectorBot[] | null => {
  const now = c.bots === null ? all : c.bots;
  const next = now.some((x) => same(x, b)) ? now.filter((x) => !same(x, b)) : [...now, b];
  return all.length > 0 && all.every((x) => next.some((y) => same(x, y))) ? null : next.map((x) => ({ machineId: x.machineId, projectId: x.projectId }));
};

/**
 * Whether `b` may be unticked: not when it is the last bot ticked. The workspace refuses a connection with no bots
 * ("Pick at least one bot"); Disconnect is how one stops reaching any.
 */
export const mayUntick = (c: Pick<Connection, "bots">, b: ConnectorBot, all: readonly ConnectorBot[]): boolean => {
  const next = toggledBots(c, b, all);
  return next === null || next.length > 0;
};

const sentence = (text: string): string => (/[.!?]$/u.test(text) ? text : `${text}.`);

export interface WebhookTrouble {
  /** One calm line for the row and the page: what still works and what doesn't. */
  readonly text: string;
  /** The receiver's answer and what to do, shown on the app's page and webhook dialog. */
  readonly detail: string;
  /** Whether fleetd stopped sending events (the receiver answered 410 Gone). */
  readonly stopped: boolean;
  readonly tone: "warning";
}

/** What a connection says of its webhook when deliveries fail or stopped, in calm words that stay true to its state. */
export const webhookTrouble = (c: Pick<Connection, "webhook" | "lastUsedAt" | "access">): WebhookTrouble | null => {
  const w = c.webhook;
  if (w === null || (w.stopped === undefined && w.lastError === undefined)) return null;
  const used = c.lastUsedAt !== null && !Number.isNaN(Date.parse(c.lastUsedAt));
  const can = c.access === "read" ? "It can check on your bots" : "It can message your bots";
  if (w.stopped !== undefined) {
    const raw = w.stopped.replace(/\s*Set the address again to start\.?$/iu, "").trim();
    const why = sentence(raw === "" ? w.stopped : raw);
    return {
      text: used ? `${can}, but its webhook was stopped.` : "Not used yet, and its webhook was stopped.",
      detail: `${why} Ask the app to set its webhook again, or start it again here.`,
      stopped: true,
      tone: "warning",
    };
  }
  return {
    text: used ? `${can}, but isn't told when they answer.` : "Not used yet, and isn't told when your bots answer.",
    detail: `${sentence(w.lastError ?? "")} Ask the app to set its webhook again.`,
    stopped: false,
    tone: "warning",
  };
};

/** Claude Code's command for the address, with a key (made here) or without (it signs in through /mcp). */
export const claudeCodeCommand = (address: string, key?: string): string =>
  key === undefined ? `claude mcp add --transport http fleetd ${address}` : `claude mcp add --transport http fleetd ${address} --header "Authorization: Bearer ${key}"`;

/** Where each app adds the address; each then opens fleetd's sign-in to pick the bots. */
export const CONNECTOR_STEPS: ReadonlyArray<{ readonly app: string; readonly steps: string }> = [
  { app: "Claude", steps: "Customize › Connectors › Add custom connector. Paste the address, then sign in." },
  { app: "ChatGPT", steps: "Plugins › Add › Add custom MCP server. Paste the address, then sign in." },
  { app: "Grok", steps: "grok.com/connectors › New Connector › Custom. Paste the address, then sign in." },
];
