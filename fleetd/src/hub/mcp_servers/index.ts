// The MCP servers fleetd gives its agents: one `mcp_servers` row per
// server (a global one's machine and project are empty). A secret value is sealed in
// the desktop app to each machine's box key; the hub relays each box to its node and keeps only the fingerprint that
// node computed, per machine. A session's launch carries its project's servers with each secret by name only.
import { createHash } from "node:crypto";
import { type Connect, connectedTo } from "../../../../app/desktop/src/shared/contracts/connect.ts";
import type { McpScope, McpServer, McpTestFailed, McpTestResult, ProjectRef } from "../../shared/contracts.ts";
import type { Hub } from "../api/hub.ts";
import { isCustom, sortedValue } from "../integrations/policy.ts";
import { asks, holdsSends } from "../project_lead/checker.ts";
import { holders } from "../repos/store.ts";
import { suffix as tailnetSuffix } from "../tailnet/index.ts";
import type { HubDb } from "../store/db.ts";
import { anyRole, canonical, failedTest, forBot, forSession, isOauthToken, type LeadMcpSet, type McpSecretScope, type McpSessionConfig, type McpSessionServer, parse, scopeKey, value, valuesOf } from "./model.ts";

export {
  connectedLine,
  connectedSplit,
  failedTest,
  forBot,
  forSession,
  hostOf,
  isOauthToken,
  type LeadMcpSet,
  MCP_SERVERS_MAX,
  type McpField,
  type McpSecretScope,
  type McpSessionConfig,
  type McpSessionServer,
  type McpSessionValue,
  calledIn,
  newSince,
  sameSet,
  OAUTH_HEADER,
  onTailnet,
  oneSwitch,
  scopeKey,
  secretScope,
  secretsMissingOn,
  signedIn,
  transportOf,
  valuesOf,
} from "./model.ts";

/** The most of a failed Test's words kept: a command's stderr tail can be long. */
const TEST_ERROR_MAX = 500;

// The node link's MCP types (fleetd-contracts mcp_servers.rs), which only Rust renders.
export class McpServerStore {
  /** `suffix`: the team tailnet's MagicDNS suffix while its Tailscale route is on, which a short host name completes. */
  constructor(
    private readonly db: HubDb,
    private readonly suffix: () => string | undefined = () => undefined,
  ) {}

  /** A scope's servers, by name. */
  list(scope: McpScope): McpServer[] {
    const [m, p] = scopeKey(scope);
    return this.db.conn
      .query<{ data: string }, [string, string]>("SELECT data FROM mcp_servers WHERE machine_id = ? AND project_id = ? ORDER BY name")
      .all(m, p)
      .map((r) => parse(r.data))
      .filter((s): s is McpServer => s !== undefined);
  }

  get(scope: McpScope, name: string): McpServer | undefined {
    const [m, p] = scopeKey(scope);
    const row = this.db.conn
      .query<{ data: string }, [string, string, string]>("SELECT data FROM mcp_servers WHERE machine_id = ? AND project_id = ? AND name = ?")
      .get(m, p, name);
    return row ? parse(row.data) : undefined;
  }

  put(s: McpServer): void {
    const [m, p] = scopeKey(s.scope);
    this.db.conn
      .query(
        `INSERT INTO mcp_servers (machine_id, project_id, name, data) VALUES (?, ?, ?, ?)
         ON CONFLICT (machine_id, project_id, name) DO UPDATE SET data = excluded.data`,
      )
      .run(m, p, s.name, JSON.stringify(canonical(s)));
  }

  remove(scope: McpScope, name: string): boolean {
    const [m, p] = scopeKey(scope);
    return this.db.conn.query("DELETE FROM mcp_servers WHERE machine_id = ? AND project_id = ? AND name = ?").run(m, p, name).changes > 0;
  }

  /** The secrets a node is yet to forget for a server the hub no longer has: machine, where it keeps them, server. */
  forgets(): [string, McpSecretScope, string][] {
    return this.db.conn
      .query<{ machine_id: string; project_id: string; name: string }, []>("SELECT machine_id, project_id, name FROM mcp_secret_forgets")
      .all()
      .map((r): [string, McpSecretScope, string] => [
        r.machine_id,
        r.project_id === "" ? { kind: "global" } : { kind: "project", projectId: r.project_id },
        r.name,
      ]);
  }

  /**
   * Keeps what a Test of `server` (as it was read for the Test) found on `machineId` at `at`: a failure (`failedTest`)
   * against the server as it was then, while it wasn't saved again meanwhile; a pass takes it away.
   */
  tested(server: McpServer, machineId: string, result: McpTestResult, at: string): void {
    const [m, p] = scopeKey(server.scope);
    if (!failedTest(server, result)) {
      this.db.conn.query("DELETE FROM mcp_failed_tests WHERE machine_id = ? AND project_id = ? AND name = ? AND updated_at = ?").run(m, p, server.name, server.updatedAt);
      return;
    }
    if (this.get(server.scope, server.name)?.updatedAt !== server.updatedAt) return;
    this.db.conn
      .query(
        `INSERT INTO mcp_failed_tests (machine_id, project_id, name, updated_at, tested_on, failed_at, error) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (machine_id, project_id, name) DO UPDATE SET
           updated_at = excluded.updated_at, tested_on = excluded.tested_on, failed_at = excluded.failed_at, error = excluded.error`,
      )
      .run(m, p, server.name, server.updatedAt, machineId, at, (result.error ?? "").slice(0, TEST_ERROR_MAX));
  }

  /** The server was saved again, or removed: its last Test no longer stands. */
  untested(scope: McpScope, name: string): void {
    const [m, p] = scopeKey(scope);
    this.db.conn.query("DELETE FROM mcp_failed_tests WHERE machine_id = ? AND project_id = ? AND name = ?").run(m, p, name);
  }

  /** Each server with its last Test's failure while it stands (`testFailed`), as the apps read them. */
  withTests(servers: McpServer[]): McpServer[] {
    if (servers.length === 0) return [];
    type Row = { machine_id: string; project_id: string; name: string; updated_at: string; tested_on: string; failed_at: string; error: string };
    const rows = this.db.conn.query<Row, []>("SELECT machine_id, project_id, name, updated_at, tested_on, failed_at, error FROM mcp_failed_tests").all();
    const key = (m: string, p: string, n: string) => JSON.stringify([m, p, n]);
    const by = new Map(rows.map((r) => [key(r.machine_id, r.project_id, r.name), r]));
    return servers.map((s) => {
      const row = by.get(key(...scopeKey(s.scope), s.name));
      if (!row || row.updated_at !== s.updatedAt) return s;
      const testFailed: McpTestFailed = { error: row.error, machineId: row.tested_on, at: row.failed_at };
      return { ...s, testFailed };
    });
  }

  /**
   * The servers bot `r` gets whose last Test failed on its own machine, by name: why. A team server's Test runs on one
   * machine (the first ready one, when Connections names none), and a server that machine can't reach may work on
   * the bot's: so a failure elsewhere never makes its lead call the server unusable.
   */
  failedFor(r: ProjectRef): Map<string, string> {
    return new Map(
      this.withTests(this.serversFor(r)).flatMap((s): [string, string][] => (s.testFailed?.machineId === r.machineId ? [[s.name, s.testFailed.error]] : [])),
    );
  }

  /** Every bot's own servers (none global), for the carry-over of their sign-ins to the team (D592). */
  perBot(): McpServer[] {
    return this.db.conn
      .query<{ data: string }, []>("SELECT data FROM mcp_servers WHERE machine_id != '' ORDER BY machine_id, project_id, name")
      .all()
      .map((r) => parse(r.data))
      .filter((s): s is McpServer => s !== undefined);
  }

  /** Every bot's own OAuth servers (none global), skipping non-OAuth rows before JSON parsing. */
  perBotOauth(): McpServer[] {
    return this.db.conn
      .query<{ data: string }, []>(`SELECT data FROM mcp_servers WHERE machine_id != '' AND data LIKE '%"oauth"%' ORDER BY machine_id, project_id, name`)
      .all()
      .map((r) => parse(r.data))
      .filter((s): s is McpServer => s !== undefined && s.oauth !== undefined);
  }

  /** Every server (global or bot) with OAuth metadata, skipping non-OAuth rows before JSON parsing. */
  withOauth(): McpServer[] {
    return this.db.conn
      .query<{ data: string }, []>(`SELECT data FROM mcp_servers WHERE data LIKE '%"oauth"%' ORDER BY machine_id, project_id, name`)
      .all()
      .map((r) => parse(r.data))
      .filter((s): s is McpServer => s !== undefined && s.oauth !== undefined);
  }

  /** Every server (global or bot) that references a vault item, skipping non-vaulted rows before JSON parsing. */
  withVaultValues(): McpServer[] {
    return this.db.conn
      .query<{ data: string }, []>(`SELECT data FROM mcp_servers WHERE data LIKE '%"vault"%' ORDER BY machine_id, project_id, name`)
      .all()
      .map((r) => parse(r.data))
      .filter((s): s is McpServer => s !== undefined && valuesOf(s).some(([, v]) => v.kind === "vault"));
  }

  /** Queues machine `m`'s node to forget a bot's server's secrets (`forgetQueued`). */
  forget(m: string, projectId: string, name: string): void {
    this.db.conn.query("INSERT OR IGNORE INTO mcp_secret_forgets (machine_id, project_id, name) VALUES (?, ?, ?)").run(m, projectId, name);
  }

  /** The node forgot them. */
  forgot(machineId: string, scope: McpSecretScope, name: string): void {
    const p = scope.kind === "global" ? "" : scope.projectId;
    this.db.conn.query("DELETE FROM mcp_secret_forgets WHERE machine_id = ? AND project_id = ? AND name = ?").run(machineId, p, name);
  }

  /**
   * The servers a project's sessions are configured from, by name: the global ones, the project's own over them, and
   * in a repo checkout another project holds that project's servers too; with several, the one that added it first
   * wins a name (W79).
   */
  serversFor(r: ProjectRef): McpServer[] {
    const by = new Map<string, McpServer>();
    for (const s of this.list({ kind: "global" })) by.set(s.name, s);
    const held = holders(this.db.conn, r).map((h) => h.project);
    for (const project of [r, ...held.reverse()]) {
      for (const s of this.list({ kind: "project", machineId: project.machineId, projectId: project.projectId })) by.set(s.name, s);
    }
    return [...by.keys()].sort().map((k) => by.get(k)!);
  }

  /** The servers this bot's lead reaches `service` by, signed in and on. */
  connected(r: ProjectRef, service: Connect): McpServer[] {
    return this.serversFor(r).filter((s) => s.roles.lead && forBot(s, r) && connectedTo(s) === service);
  }

  /** What a session of the project gets: `serversFor`'s enabled ones with a role, whose secrets are on its machine, and
   * the MCP servers of its machine's own claude setup, as claude gives them anyway (W817: no switch for them). */
  sessionConfig(r: ProjectRef, bot: () => ProjectRef = () => r, fromMail: () => boolean = () => false): McpSessionConfig {
    const custom: string[] = [];
    const servers: McpSessionServer[] = [];
    for (const s of this.serversFor(r)) {
      if (!s.enabled || !anyRole(s) || !forBot(s, r)) continue;
      const session = forSession(s, r.machineId, this.suffix());
      if (!session) continue;
      servers.push(session);
      if (isCustom(s)) custom.push(s.name);
    }
    // As for a lead (`leadSet`): the bot's setting is read only when it has a custom connection. On Always and When
    // unsure its agents leave such a connection's sends to its lead (node/lead_only.ts); on Never nothing is added.
    // The setting is the bot's (`bot`), which `r` isn't for an agent in a repo added to its bot: that folder is a
    // project of its own, with no setting a person sees, or an archived bot's old one.
    // Work a new mail started (`fromMail`) leaves them on Never too, and its lead can't make them either.
    const asking = custom.length > 0 && (asks(this.db.conn, bot()) || fromMail());
    return { userServers: true, servers, ...(asking ? { asking: custom } : {}) };
  }

  /** What a lead's session of the project gets: each lead server as a fingerprint of what the node writes for it. */
  leadSet(r: ProjectRef): LeadMcpSet {
    const servers: Record<string, string> = {};
    const accounts: Record<string, string> = {};
    for (const s of this.serversFor(r).filter((s) => s.enabled && s.roles.lead && forBot(s, r))) {
      const session = forSession(s, r.machineId, this.suffix());
      if (!session) continue;
      // A replaced key is a new value on the node; a renewed OAuth token isn't a change.
      const keys = valuesOf(s)
        .filter(([f, v]) => !isOauthToken(s, f, v))
        .map(([, v]) => (v.sealedOn ?? []).find((k) => k.machineId === r.machineId))
        .filter((k) => k !== undefined)
        .map((k) => k.fingerprint);
      // A server that signs in counts its relay (`oauth`), so a lead that started before it reached it through one
      // starts afresh once and is relayed from then on.
      const what = { secrets: session.secrets, transport: session.transport, env: session.env, headers: session.headers, keys, ...(session.oauth ? { oauth: true } : {}) };
      servers[s.name] = createHash("sha256").update(JSON.stringify(sortedValue(what))).digest("hex");
      if (session.account !== undefined) accounts[s.name] = session.account;
    }
    // The bot's setting is read only when it has a connection: what such a lead's launch hangs on (D2044, D2066).
    const names = Object.keys(servers);
    const asking = names.length > 0 && holdsSends(this.db.conn, r);
    return { userServers: true, servers, ...(asking ? { asking: names, askRules: true as const } : {}), ...(Object.keys(accounts).length > 0 ? { accounts } : {}) };
  }
}

export const mcpServers = (hub: Hub) => hub.area("mcp_servers", (h) => new McpServerStore(h.db, () => tailnetSuffix(h)));
