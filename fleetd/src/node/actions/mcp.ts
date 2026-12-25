// The MCP servers fleetd configures for its agents, on the node: their
// secrets (`mcp_secrets`), in `<node home>/mcp-secrets/global.json` and `<node home>/mcp-secrets/projects/<project>.json`;
// each session's servers as its launch or a later send gave them, in `<session dir>/mcp-servers.json`; and the
// `--mcp-config` written for each start of a session's claude, fleetd's own tools server always in it and last, so
// nothing replaces it. Same files as the Rust node: a secret is opened with the node's box key, files are written
// atomically at mode 0600 in 0700 directories, and errors name a value, never show it.
import { readFileSync, rmSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { McpServerName, McpTransport } from "../../shared/contracts.ts";
import type { McpAgentRole, McpField, McpSecretKey, McpSecretSaved, McpSecretScope, McpSecretSet, McpSessionConfig, McpSessionServer } from "../../shared/sessions.ts";
import { mkdirPrivate } from "../config.ts";
import type { NodeBoxKey } from "../identity.ts";
import { HARNESS_AUTH_VARS, type Vars } from "../secrets/env.ts";
import { ENV_VALUE_MAX_BYTES, fingerprintOf, shellQuote, writeAtomic, writeFresh, writeSynced } from "../secrets/files.ts";
import { nowIso } from "../util.ts";
import type { Resolved } from "./mcp_probe.ts";
import { viaHub } from "./mcp_tailnet.ts";
import { ioWhy, openB64, readIfThere, removeIfThere, utf8 } from "./refusal.ts";

/** A server with its secrets resolved: what claude gets. */
export type { Resolved };

const DIR = "mcp-secrets";
const KEPT = "mcp-servers.json";
/** fleetd's own tools server, which no configured one replaces. */
export const FLEETD_SERVER = "fleetd";
/** Subdirectory under a session dir holding POSIX shell wrappers for directly launched stdio MCP servers. */
export const MCP_RUN_DIR = "mcp-run";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Each server's secrets, by `env/NAME` or `header/NAME`. */
type SecretsFile = { servers: Record<string, Record<string, { value: string }>> };

const key = (field: McpField, name: string) => `${field}/${name}`;
const relative = (scope: McpSecretScope) => (scope.kind === "global" ? join(DIR, "global.json") : join(DIR, "projects", `${scope.projectId}.json`));

function readSecrets(home: string, scope: McpSecretScope): SecretsFile {
  const bytes = readIfThere(() => readFileSync(join(home, relative(scope))));
  if (!bytes) return { servers: {} };
  try {
    const file = JSON.parse(bytes.toString("utf8")) as SecretsFile;
    if (!file || typeof file.servers !== "object") throw new Error();
    return file;
  } catch {
    throw new Error("the file does not parse");
  } finally {
    bytes.fill(0);
  }
}

/** Keys sorted at every level, as the Rust node's BTreeMaps write them. */
const sorted = (file: SecretsFile): SecretsFile => ({
  servers: Object.fromEntries(
    Object.keys(file.servers)
      .sort()
      .map((s) => [s, Object.fromEntries(Object.keys(file.servers[s]!).sort().map((k) => [k, file.servers[s]![k]!]))]),
  ),
});

/** Applies one `mcp_secrets`: afterwards the server's secrets are those in `set` and those in `keep` it had, all or
 * nothing. The fingerprint of each it holds. */
export function applySecrets(
  home: string,
  scope: McpSecretScope,
  server: McpServerName,
  set: McpSecretSet[],
  keep: McpSecretKey[],
  boxKey: NodeBoxKey | undefined,
): McpSecretSaved[] {
  const shown = relative(scope);
  let file: SecretsFile;
  try {
    file = readSecrets(home, scope);
  } catch (error) {
    throw new Error(`cannot read ${shown}: ${ioWhy(error)}`);
  }
  const had = file.servers[server] ?? {};
  delete file.servers[server];
  const now: Record<string, { value: string }> = {};
  const saved: McpSecretSaved[] = [];
  for (const k of keep) {
    const secret = had[key(k.field, k.name)];
    if (!secret) continue;
    saved.push({ field: k.field, name: k.name, fingerprint: fingerprintOf(secret.value) });
    now[key(k.field, k.name)] = secret;
  }
  for (const change of set) {
    const name = change.name;
    if (!boxKey) throw new Error("this node takes no secrets: it has no box key");
    const plain = openB64(boxKey, change.sealed);
    if (!plain) throw new Error(`${server}'s ${name} was not sealed to this machine's current box key: seal it to its boxPubKey again`);
    try {
      if (!plain.length) throw new Error(`${server}'s ${name} is empty`);
      if (plain.length > ENV_VALUE_MAX_BYTES) throw new Error(`${server}'s ${name} is over 64 KiB`);
      if (plain.includes(0)) throw new Error(`${server}'s ${name} holds a NUL character`);
      // A header can't hold a line break.
      if (change.field === "header" && (plain.includes(13) || plain.includes(10))) throw new Error(`${server}'s header ${name} holds a line break`);
      const value = utf8(plain);
      if (value === undefined) throw new Error(`${server}'s ${name} is not UTF-8 text`);
      saved.push({ field: change.field, name, fingerprint: fingerprintOf(plain) });
      now[key(change.field, name)] = { value };
    } finally {
      plain.fill(0);
    }
  }
  if (Object.keys(now).length) file.servers[server] = now;
  const path = join(home, shown);
  try {
    mkdirPrivate(dirname(path));
  } catch (error) {
    throw new Error(`cannot make ${dirname(path)}: ${ioWhy(error)}`);
  }
  if (!Object.keys(file.servers).length) {
    try {
      removeIfThere(() => rmSync(path));
    } catch (error) {
      throw new Error(`cannot remove ${shown}: ${ioWhy(error)}`);
    }
    return saved;
  }
  const bytes = Buffer.from(JSON.stringify(sorted(file)));
  try {
    writeAtomic(path, bytes);
  } catch (error) {
    throw new Error(`cannot write ${shown}: ${ioWhy(error)}`);
  } finally {
    bytes.fill(0);
  }
  return saved;
}

/** A server's typed secret as this node holds it, for resealing it elsewhere (bot_reseal.ts); undefined when it holds
 * none. Throws, naming the file, when the file can't be read. */
export function heldSecret(home: string, scope: McpSecretScope, server: McpServerName, field: McpField, name: string): string | undefined {
  let file: SecretsFile;
  try {
    file = readSecrets(home, scope);
  } catch (error) {
    throw new Error(`cannot read ${relative(scope)}: ${ioWhy(error)}`);
  }
  return file.servers[server]?.[key(field, name)]?.value;
}

/** Deletes a project's secrets file, when its project goes. */
export function forgetSecrets(home: string, projectId: string): void {
  try {
    removeIfThere(() => rmSync(join(home, relative({ kind: "project", projectId }))));
  } catch (error) {
    console.log(`${nowIso()} WARN MCP secrets not removed: ${ioWhy(error)} {"projectId":"${projectId}"}`);
  }
}

/** A session's servers as the node keeps them between its starts. */
export type Kept = { role: McpAgentRole; config: McpSessionConfig };

/** Keeps a new session's servers in its directory for its starts: on the disk once done, as the hub sends them once. */
export async function keepFirst(dir: string, kept: Kept): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeSynced(join(dir, KEPT), JSON.stringify(kept));
}

/** Keeps a session's changed servers for its next start, before this returns, so a later message can't be overtaken by
 * an earlier one's. A hub that started again sends each session's once more: the same ones aren't written again. */
export function keep(dir: string, kept: Kept): void {
  mkdirPrivate(dir);
  const text = JSON.stringify(kept);
  try {
    if (readFileSync(join(dir, KEPT), "utf8") === text) return;
  } catch {}
  writeAtomic(join(dir, KEPT), text);
}

/** The servers a session was given; none for a plain thread or a session from before MCP servers. */
export function kept(dir: string): Kept | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, KEPT), "utf8")) as Kept;
  } catch {
    return undefined;
  }
}

/** The server's entry in claude's `mcpServers`. For stdio servers, `baseEnv` sits beneath the server's own configured
 * env so bot/order variables reach it and harness credentials stay cleared while the server's own values win. */
export function entry(r: Resolved, baseEnv?: Record<string, string>): Record<string, unknown> {
  const values = Object.fromEntries(r.values);
  const t = r.transport;
  return t.type === "stdio"
    ? { type: "stdio", command: t.command, args: t.args ?? [], env: baseEnv ? { ...baseEnv, ...values } : values }
    : { type: t.type, url: t.url, headers: values };
}

const hasRole = (roles: McpSessionServer["roles"], role: McpAgentRole) => (role === "lead" ? roles.lead : role === "writer" ? roles.writers : roles.reviewers);

/** `server` with each secret's value from the node's files; throws the names of those it doesn't hold. */
export function resolve(home: string, server: McpSessionServer): Resolved {
  let file: SecretsFile;
  try {
    file = readSecrets(home, server.secrets);
  } catch (error) {
    console.log(`${nowIso()} WARN MCP secrets not read: ${ioWhy(error)} {"server":${JSON.stringify(server.name)}}`);
    file = { servers: {} };
  }
  const held = file.servers[server.name];
  const field: McpField = server.transport.type === "stdio" ? "env" : "header";
  const resolved: Resolved = { name: server.name, transport: server.transport, values: [], secrets: [] };
  const missing: string[] = [];
  for (const v of (field === "env" ? server.env : server.headers) ?? []) {
    if (v.kind === "plain") {
      resolved.values.push([v.name, v.value]);
      continue;
    }
    const secret = held?.[key(field, v.name)];
    if (!secret) {
      missing.push(v.name);
      continue;
    }
    resolved.values.push([v.name, secret.value]);
    resolved.secrets.push([`${server.name}.${v.name}`, secret.value]);
  }
  if (missing.length) throw new MissingSecrets(missing);
  return resolved;
}

export class MissingSecrets extends Error {
  constructor(readonly names: string[]) {
    super(names.join(", "));
  }
}

/** The servers of the kept config that a session of its role gets. */
const ofRole = (k: Kept) => (k.config.servers ?? []).filter((s) => hasRole(s.roles, k.role));

/** The secrets of a session's servers as the node holds them now, for masking what it reports. */
export function sessionSecrets(home: string, dir: string): Vars {
  const k = kept(dir);
  if (!k) return [];
  return ofRole(k).flatMap((s) => {
    try {
      return resolve(home, s).secrets;
    } catch {
      return [];
    }
  });
}

/** What a session's claude starts with: its `--mcp-config` text, the secrets in it, and whether
 * `--strict-mcp-config` keeps the person's own servers out. */
export type SessionMcp = { json: string; secrets: Vars; strict: boolean };

/** A signed-in server's entry: `fleetd mcp-relay --server <name>`, which takes the server's headers from the node at
 * each request. */
export type RelayEntry = (server: string) => Record<string, unknown>;

/** How a session's configured stdio MCP servers receive bot/order variables without workspace harness credentials:
 * - `wrap`: write a `0600` shell launcher under `dir` (run via `/bin/sh`) that unsets `HARNESS_AUTH_VARS`, `BASH_ENV`
 *   and `CLAUDE_ENV_FILE`, sources `envFile` (picking up bot/order variables without Claude Code `${VAR}` expansion or
 *   empty-string clears), exports the server's own env on top, and `exec`s the server command.
 * - `env`: merge `vars` beneath the server's own env directly in `mcp.json` (used when `fleetd mcp-gateway` owns the
 *   stdio spawn, strips harness auth vars at the OS level, does not expand `${VAR}`, and masks `env` values on error). */
export type StdioLaunch =
  | { kind: "env"; vars: Record<string, string> }
  | { kind: "wrap"; dir: string; envFile: string };

/** Shell script that starts a configured stdio MCP server cleanly: unsets harness auth vars (whether from process env,
 * `~/.claude/settings.json`, or `--settings` overlays) so unset ones stay truly unset rather than `""`, sources the
 * session's `env.sh` without rewriting a legacy own-home `HOME`, overlays the server's own env so it wins, and `exec`s
 * the command directly with every argument single-quoted. */
export function stdioWrapperScript(command: string, args: readonly string[], values: readonly [string, string][], envFile: string): string {
  const lines = [
    `unset ${HARNESS_AUTH_VARS.join(" ")} BASH_ENV CLAUDE_ENV_FILE`,
    "_FLEETD_SKIP_OWN_HOME=1",
    `[ ! -r ${shellQuote(envFile)} ] || . ${shellQuote(envFile)}`,
    "unset _FLEETD_SKIP_OWN_HOME",
  ];
  for (const [name, value] of values) {
    if (!ENV_NAME.test(name)) continue;
    lines.push(`export ${name}=${shellQuote(value)}`);
  }
  lines.push(`exec ${[command, ...args].map(shellQuote).join(" ")}`);
  return `${lines.join("\n")}\n`;
}

/** The session's `--mcp-config`: the configured servers of its role (one whose secrets the node doesn't all hold is
 * left out, with a warning naming them), then fleetd's own server, which no configured one can replace. A server that
 * signs in with OAuth is reached through `relay` (when given): its token, which the hub renews every few minutes, never
 * sits in the file, and a running agent always sends the newest. */
export async function sessionConfig(
  home: string,
  k: Kept | undefined,
  fleetd: Record<string, unknown> | undefined,
  sessionId: string,
  relay?: RelayEntry,
  stdio?: StdioLaunch,
): Promise<SessionMcp> {
  const servers: Record<string, unknown> = {};
  const secrets: Vars = [];
  if (stdio?.kind === "wrap") await rm(stdio.dir, { recursive: true, force: true });
  let wrapped = 0;
  for (const server of k ? ofRole(k) : []) {
    if (server.name.toLowerCase() === FLEETD_SERVER) continue;
    try {
      const resolved = relayed(server) ? resolveSignedIn(home, server) : resolve(home, server);
      if (relay && relayed(server)) {
        servers[resolved.name] = relay(resolved.name);
      } else if (resolved.transport.type === "stdio" && stdio?.kind === "wrap") {
        await mkdir(stdio.dir, { recursive: true, mode: 0o700 });
        const script = join(stdio.dir, `${wrapped++}.sh`);
        await writeFresh(script, stdioWrapperScript(resolved.transport.command, resolved.transport.args ?? [], resolved.values, stdio.envFile));
        servers[resolved.name] = { type: "stdio", command: "/bin/sh", args: [script], env: {} };
      } else {
        servers[resolved.name] = entry(resolved, stdio?.kind === "env" ? stdio.vars : undefined);
      }
      secrets.push(...resolved.secrets);
    } catch (error) {
      if (!(error instanceof MissingSecrets)) throw error;
      console.log(
        `${nowIso()} WARN MCP server left out: this node doesn't hold its ${error.message} {"session":"${sessionId}","server":${JSON.stringify(server.name)}}`,
      );
    }
  }
  if (fleetd) servers[FLEETD_SERVER] = fleetd;
  return { json: `${JSON.stringify({ mcpServers: servers })}\n`, secrets, strict: !!k && !k.config.userServers };
}

/** The role a session takes its servers for when a send carries them and it has none kept: what it is. */
export function roleOf(role: string | undefined, branch: string | undefined): McpAgentRole | undefined {
  if (role === "lead" || role === "assistant") return "lead";
  if (role === "worker") return branch ? "writer" : "reviewer";
  return undefined;
}

/** A signed-in server's secrets: where the session was told they are, else the team's. A bot's sign-in moved to the
 * team (D592) after the session started, so its token is now kept under the global scope. */
function resolveSignedIn(home: string, server: McpSessionServer): Resolved {
  try {
    return resolve(home, server);
  } catch (error) {
    if (!(error instanceof MissingSecrets) || server.secrets.kind === "global") throw error;
    return resolve(home, { ...server, secrets: { kind: "global" } });
  }
}

/** The server signs in with OAuth and is reached by URL, or is on the tailnet while this machine isn't
 * (./mcp_tailnet.ts): the session gets it through `fleetd mcp-relay`. */
export const relayed = (server: McpSessionServer) => server.transport.type !== "stdio" && (server.oauth === true || (server.tailnet === true && viaHub()));

/** What `fleetd mcp-relay` sends a server with now: where it is, its headers, and the fingerprint of its token, by
 * which a later renewal knows whether the token it was turned away with is still the current one. */
export type RelayHeaders = {
  transport: McpTransport;
  headers: Record<string, string>;
  fingerprint: string;
  /** The hub renews its token on a 401; a server without a sign-in's 401 is its answer. */
  signsIn: boolean;
  /** The hub reaches it: the relay answers from fleetd's fixed tools for it. */
  provider?: string;
  /** With `provider`: the address the session was told it is signed in with. */
  account?: string;
  /** Its requests go through the node (`mcp_fetch`) and the hub's Tailscale route. */
  viaHub?: true;
};

/** Why the relay can't reach the server now, in words for the agent. `signedOut`: its sign-in is gone. */
export class RelayRefused extends Error {
  constructor(
    message: string,
    readonly signedOut: boolean,
  ) {
    super(message);
  }
}

/** The connection `name` the hub reaches (`provider`) among the servers kept for the session whose directory is `dir`:
 * the ones it was started with, which for a session kept to a few tools are the ones its list names. */
export function hubReached(dir: string, name: unknown): McpSessionServer | undefined {
  const k = kept(dir);
  return k && ofRole(k).find((s) => s.name === name && s.provider !== undefined);
}

/** The relayed server `name` of the session whose directory is `dir`, with its headers as the node holds them now. */
export function relayHeaders(home: string, dir: string, name: string): RelayHeaders {
  const k = kept(dir);
  const server = k ? ofRole(k).find((s) => s.name === name && (relayed(s) || s.tailnet === true)) : undefined;
  if (!server) throw new RelayRefused(`${name} isn't one of this session's signed-in servers`, true);
  let resolved: Resolved;
  try {
    resolved = resolveSignedIn(home, server);
  } catch (error) {
    if (!(error instanceof MissingSecrets)) throw error;
    throw new RelayRefused(`${name} is signed out`, true);
  }
  const headers = Object.fromEntries(resolved.values);
  const token = Object.entries(headers).find(([h]) => h.toLowerCase() === "authorization")?.[1] ?? "";
  return {
    transport: server.transport,
    headers,
    fingerprint: fingerprintOf(token),
    signsIn: server.oauth === true,
    ...(server.provider !== undefined ? { provider: server.provider, ...(server.account !== undefined ? { account: server.account } : {}) } : {}),
    ...(server.tailnet === true && viaHub() ? { viaHub: true as const } : {}),
  };
}
