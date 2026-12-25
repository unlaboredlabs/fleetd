// An MCP server as a session and a lead get it, without the database (index.ts keeps the rows): its scope and secret
// scope, its values, whether it is signed in, the role switch, the session's config, a row's canonical form, and what a
// lead's set gained.
import type { McpRoles, McpScope, McpServer, McpTestResult, McpValue, ProjectRef } from "../../shared/contracts.ts";
import { isTailnetHost } from "../../shared/tailnet.ts";

export type McpField = "env" | "header";
export type McpSecretScope = { kind: "global" } | { kind: "project"; projectId: string };
export type McpSessionValue = { kind: "plain"; name: string; value: string } | { kind: "secret"; name: string };
export type McpSessionServer = {
  name: string;
  secrets: McpSecretScope;
  roles: McpRoles;
  transport: McpServer["transport"];
  env: McpSessionValue[];
  headers: McpSessionValue[];
  /** It signs in with OAuth: the node relays it (`fleetd mcp-relay`) with the token it holds now. */
  oauth?: true;
  /** The hub reaches it, not the machine: the relay answers from its fixed tools and hands each call to the hub. */
  provider?: string;
  account?: string;
  /** Its URL is on the team's tailnet: a node not on it relays it through the hub's Tailscale route. */
  tailnet?: true;
};
/** `asking`: shared/sessions.ts `McpSessionConfig`. */
export type McpSessionConfig = { userServers: boolean; servers: McpSessionServer[]; asking?: string[] };

export const OAUTH_HEADER = "Authorization";
export const MCP_SERVERS_MAX = 50;

/** `(machine_id, project_id)` of a scope's rows: empty for a global server. */
export const scopeKey = (scope: McpScope): [string, string] =>
  scope.kind === "global" ? ["", ""] : [scope.machineId, scope.projectId];

/** Where the node of a session keeps a server's secrets. */
export const secretScope = (scope: McpScope): McpSecretScope =>
  scope.kind === "global" ? { kind: "global" } : { kind: "project", projectId: scope.projectId };

/** A server's env then its headers, each with its field. */
export const valuesOf = (s: McpServer): [McpField, McpValue][] => [
  ...(s.env ?? []).map((v): [McpField, McpValue] => ["env", v]),
  ...(s.headers ?? []).map((v): [McpField, McpValue] => ["header", v]),
];

/** Secrets (typed, or from the vault) whose value the node of `machineId` doesn't hold: the server can't start there. */
export const secretsMissingOn = (s: McpServer, machineId: string) =>
  valuesOf(s)
    .filter(([, v]) => v.kind !== "plain" && !(v.sealedOn ?? []).some((x) => x.machineId === machineId))
    .map(([, v]) => v.name);

/**
 * Whether a Test's result is a failure kept for the server (`testFailed`): an error, other than an OAuth server asking
 * for its sign-in, which its sign-in's state (`oauth`) shows already.
 */
export const failedTest = (server: McpServer, result: McpTestResult) => result.error !== undefined && !(result.signIn === true && server.oauth !== undefined);

/** A server that signs in with OAuth has a token; one that doesn't sign in always counts. */
export const signedIn = (s: McpServer) => !s.oauth || s.oauth.status === "connected";

/** The value is an OAuth server's access token, which the hub replaces as it renews it. */
export const isOauthToken = (s: McpServer, field: McpField, v: McpValue) =>
  s.oauth !== undefined && field === "header" && v.name.toLowerCase() === OAUTH_HEADER.toLowerCase();

export const anyRole = (s: McpServer) => s.roles.lead || s.roles.writers || s.roles.reviewers;

/** Whether bot `r`'s sessions get `s`: a project's own server always, the team's when its bots list names `r` or
 * there is no list. */
export const forBot = (s: McpServer, r: ProjectRef) =>
  s.scope.kind === "project" || s.projects === undefined || s.projects.some((p) => p.machineId === r.machineId && p.projectId === r.projectId);

/** The host of an HTTP or SSE server's URL; undefined for a command or a URL that doesn't parse. */
export function hostOf(t: McpServer["transport"]): string | undefined {
  if (t.type === "stdio") return undefined;
  try {
    return new URL(t.url).hostname.replace(/^\[(.*)\]$/u, "$1");
  } catch {
    return undefined;
  }
}

/** Whether a server's URL is on the team's tailnet (`suffix` its MagicDNS suffix, when known). */
export const onTailnet = (s: Pick<McpServer, "transport">, suffix?: string) => {
  const host = hostOf(s.transport);
  return host !== undefined && isTailnetHost(host, suffix);
};

/** Where a tailnet route dials for a server: its URL's host, in lower case as written, and its port (the scheme's
 * default when it names none). */
export type DialTarget = { host: string; port: number };

export function targetOf(t: McpServer["transport"]): DialTarget | undefined {
  if (t.type === "stdio") return undefined;
  try {
    const u = new URL(t.url);
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : u.protocol === "http:" ? 80 : NaN;
    return Number.isInteger(port) ? { host: u.hostname.replace(/^\[(.*)\]$/u, "$1").toLowerCase(), port } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What machine `machineId` may dial through the team's tailnet route: the addresses of the team's tailnet servers its
 * sessions get, as a session gets them (`forSession`: one connected by a person with no key only once signed in), for
 * the bots it names when it names some. Nothing else on the tailnet, and no bot's own server: anyone with Operate on
 * one machine adds those, and lending the hub's tailnet stays the decision of those who change the team's servers.
 */
export function tailnetTargets(servers: readonly McpServer[], machineId: string, suffix?: string): DialTarget[] {
  return servers.flatMap((s) => {
    if (s.scope.kind !== "global" || !s.enabled || !anyRole(s)) return [];
    if (s.projects !== undefined && !s.projects.some((p) => p.machineId === machineId)) return [];
    if (forSession(s, machineId, suffix)?.tailnet !== true) return [];
    const t = targetOf(s.transport);
    return t ? [t] : [];
  });
}

/** Whether a dial of `host`:`port` is to one of `targets`. */
export const mayDial = (targets: readonly DialTarget[], host: string, port: number) => {
  const h = host.replace(/^\[(.*)\]$/u, "$1").toLowerCase();
  return targets.some((t) => t.host === h && t.port === port);
};

/**
 * A server's one switch, "Agents get it too": its lead alone, or its writers and reviewers as well. Roles from an
 * older app that named some kinds of agent count as on; a server for no one is its lead's, and off.
 */
export function oneSwitch(roles: McpRoles, enabled: boolean): { roles: McpRoles; enabled: boolean } {
  const agents = roles.writers || roles.reviewers;
  return { roles: { lead: true, writers: agents, reviewers: agents }, enabled: enabled && (agents || roles.lead) };
}

/**
 * A server as a session on `machineId` gets it: plain values as they are, a secret by name. Undefined when that
 * machine's node doesn't hold all of its secrets, or when it signs in with OAuth and is signed out or tokenless
 * (one the hub reaches itself has no token to give). An integration reaches the lead alone.
 */
export function forSession(s: McpServer, machineId: string, suffix?: string): McpSessionServer | undefined {
  const tokenless = s.oauth !== undefined && s.provider === undefined && !valuesOf(s).some(([f, v]) => isOauthToken(s, f, v));
  // One a person connected for the team reaches agents only once signed in: no one adds a keyless server for every bot.
  const unsigned = s.connectedBy !== undefined && s.oauth?.status !== "connected";
  if (secretsMissingOn(s, machineId).length > 0 || !signedIn(s) || tokenless || unsigned) return undefined;
  const values = (list: McpValue[] | undefined): McpSessionValue[] =>
    (list ?? []).map((v) =>
      v.kind === "plain" && v.value !== undefined ? { kind: "plain", name: v.name, value: v.value } : { kind: "secret", name: v.name },
    );
  return {
    name: s.name,
    secrets: secretScope(s.scope),
    roles: s.integration ? { ...s.roles, writers: false, reviewers: false } : s.roles,
    transport: transportOf(s.transport),
    env: values(s.env),
    headers: values(s.headers),
    ...(s.oauth !== undefined ? { oauth: true as const } : {}),
    ...(s.provider !== undefined ? { provider: s.provider, ...(s.oauth?.account ? { account: s.oauth.account } : {}) } : {}),
    // A team server only: the hub's Tailscale route lends the tailnet to those alone (`tailnetTargets`), so a bot's own
    // is reached directly, from a machine on the tailnet.
    ...(s.scope.kind === "global" && onTailnet(s, suffix) ? { tailnet: true as const } : {}),
  };
}

export const parse = (data: string): McpServer | undefined => {
  try {
    return JSON.parse(data) as McpServer;
  } catch {
    return undefined;
  }
};

/** The Rust struct's key order, so a row reads the same whichever hub wrote it. */
export function canonical(s: McpServer): McpServer {
  const out: Record<string, unknown> = {};
  for (const k of ["scope", "name", "enabled", "roles", "transport", "env", "headers", "integration", "provider", "oauth", "connectedBy", "projects", "updatedAt"] as const) {
    if (s[k] !== undefined && s[k] !== null) out[k] = s[k];
  }
  out.transport = transportOf(s.transport);
  out.env = (s.env ?? []).map(value);
  out.headers = (s.headers ?? []).map(value);
  return out as McpServer;
}

/** A transport as serde writes it: a stdio one always with its `args`. */
export const transportOf = (t: McpServer["transport"]): McpServer["transport"] =>
  t.type === "stdio" ? { type: "stdio", command: t.command, args: t.args ?? [] } : { type: t.type, url: t.url };

export const value = (v: McpValue): McpValue => ({
  name: v.name,
  kind: v.kind,
  ...(v.value !== undefined && v.value !== null ? { value: v.value } : {}),
  ...(v.itemId !== undefined ? { itemId: v.itemId } : {}),
  ...(v.field !== undefined ? { field: v.field } : {}),
  ...(v.prefix !== undefined ? { prefix: v.prefix } : {}),
  ...(v.label !== undefined ? { label: v.label } : {}),
  ...(v.problem !== undefined ? { problem: v.problem } : {}),
  ...(v.sealedOn && v.sealedOn.length > 0 ? { sealedOn: v.sealedOn } : {}),
});

/** A lead's MCP set: a fingerprint by server name. userServers is always true now (W817); a lead that started while a
 * hub had them off differs by it, so it starts afresh once with its machine's own servers. */
export type LeadMcpSet = {
  userServers: boolean;
  servers: Record<string, string>;
  /** The connections its claude was told to ask for, whatever a settings file in its folder allows: all of them, for
   * a bot whose "Ask me before it acts" asks (D2044, D2066). Absent when none, so a lead without one, or on Never, is
   * recorded as it always was; a lead that started the other way differs by it and starts afresh once, with the other
   * rules. */
  asking?: string[];
  /** With `asking`, from the release that gave such a lead an ask rule for each of them (D2066). The release before
   * recorded its custom connections under `asking` with no such rule: a lead it started lacks this, so it differs and
   * starts afresh once, with the rules. */
  askRules?: true;
  /** The address each of its connections with a `provider` was signed in with, by server name: what its tools say they
   * are. Another account signed in there since is a change, and the lead starts afresh to be told. Absent with none,
   * and from a lead of a release before it, which isn't restarted for it (`sameSet`). */
  accounts?: Record<string, string>;
  /** The Agents pick a person made for its bot (its own, else the workspace's), as JSON: its system prompt names that
   * model, so another pick is a change and the lead starts afresh to be told. Absent on Auto. */
  agents?: string;
};

/** Whether a lead that started with `before` still has what `now` gives. */
export const sameSet = (before: LeadMcpSet, now: LeadMcpSet) =>
  JSON.stringify(before) === JSON.stringify(before.accounts === undefined ? { ...now, accounts: undefined } : now);

/** A server as the chat names it to people: an account by its address, any other by its name. */
export const calledIn = (set: LeadMcpSet, name: string) => (set.accounts?.[name] === undefined ? name : `Google (${set.accounts[name]})`);

/** The servers in `now` that `before` didn't have, or had otherwise, by name. */
export const newSince = (now: LeadMcpSet, before: LeadMcpSet) =>
  Object.keys(now.servers)
    .sort()
    .filter((name) => before.servers[name] !== now.servers[name]);

/** Splits newly added MCP server names into working ones (status + Activity) and broken ones whose last Test failed (wake lead). */
export function connectedSplit(
  names: string[],
  failed: ReadonlyMap<string, string> = new Map(),
): { working: string[]; broken: { name: string; why: string }[] } {
  const working: string[] = [];
  const broken: { name: string; why: string }[] = [];
  for (const name of names) {
    if (failed.has(name)) broken.push({ name, why: (failed.get(name) ?? "").trim().replace(/[.!?]+$/u, "") });
    else working.push(name);
  }
  return { working, broken };
}

/**
 * The chat's line for the MCP servers a fresh lead session gets that its last one didn't (`newSince`). One whose last
 * Test failed (`failed`, by name: why) is never said to be connected: the line says it isn't working, why, and where to
 * fix it. Undefined with no names.
 */
export function connectedLine(names: string[], failed: ReadonlyMap<string, string> = new Map()): string | undefined {
  const working = names.filter((n) => !failed.has(n));
  const last = working[working.length - 1];
  const rest = working.slice(0, -1);
  const ok = last === undefined ? [] : [rest.length === 0 ? `${last} is connected: I can use it now.` : `${rest.join(", ")} and ${last} are connected: I can use them now.`];
  const broken = names
    .filter((n) => failed.has(n))
    .map((n) => {
      const why = (failed.get(n) ?? "").trim().replace(/[.!?]+$/u, "");
      return `${n} isn't working: its last Test failed (${why}). I can't use it until it's fixed in Connections and passes Test again.`;
    });
  const all = [...ok, ...broken];
  return all.length === 0 ? undefined : all.join(" ");
}
