// Connections (D653), on the typical hub as Sam (its owner). connections-tailnet: Paper connected and a custom MCP on
// the tailnet, added and tested through Tailscale. connections-connector: the same on a fleetd cloud workspace, with
// the Agent connector's group: Claude and ChatGPT signed in, and a key for Hermes with a webhook.
import { Fixture, PROTOCOL } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";
import { answerHub, sam } from "../admin/index.ts";

const TEAM = { kind: "global" };
const AT = "2026-11-22T09:00:00.000Z";
const EVERY = { lead: true, writers: true, reviewers: true };
// What a fixture may hold of a tailnet (fixtures/kit/leaks.ts refuses its names and addresses): a MagicDNS short
// name. The QA steps type a full tailnet URL into the form, and a Test through Tailscale marks the row.
const TAILNET_URL = "http://docs:8080/mcp";

const server = (name: string, transport: JsonObject, more: JsonObject = {}): JsonObject => ({
  scope: TEAM,
  name,
  enabled: true,
  roles: EVERY,
  transport,
  headers: [],
  updatedAt: AT,
  ...more,
});
const signedIn = (issuer: string): JsonObject => ({ status: "connected", issuer, signedInAt: AT });

const paper = server("paper", { type: "http", url: "https://mcp.paper.design" }, { oauth: signedIn("https://app.paper.design") });

function id(n: number): string {
  return `V${n.toString(16).padStart(32, "0")}`;
}

const TAILNET_ON = { status: "connected", tailnet: "acme.com", device: "fleetd-devbox" };
const RETURN_PAGE = "https://accounts.fleetd.dev/oauth/return";

/** The team vault's logins and variables, which a header or env picks from. */
const items = (f: Fixture): JsonObject[] => {
  const item = (n: number, over: JsonObject): JsonObject => ({ itemId: id(n), canEdit: true, canReveal: true, createdMs: Date.parse(f.now) - 9 * 86_400_000, updatedMs: Date.parse(f.now) - 86_400_000, updatedBy: "human:laptop", version: 1, ...over });
  return [
    item(1, { kind: "login", scope: "hub", label: "GitHub (bot)", meta: { source: { kind: "typed" }, sites: ["github.com"], fields: ["username", "password"] } }),
    item(2, { kind: "login", scope: "hub", label: "Linear", meta: { source: { kind: "typed" }, sites: ["linear.app"], fields: ["username", "password"] } }),
    item(10, { kind: "env", scope: "hub", label: "DOCS_TOKEN", envName: "DOCS_TOKEN", meta: { source: { kind: "typed" }, secret: true, bytes: 40 } }),
  ];
};

const connections = (base: Fixture, name: string, note: string, opts: { team: JsonObject[]; tailnet: JsonObject; me?: JsonObject; returnPage?: boolean }): Fixture => {
  const f = Fixture.from(base, name, note);
  const admin = (opts.me ?? sam) === sam;
  answerHub(f, opts.me ?? sam, admin);
  f.answer("mcp_servers_get", undefined, { global: opts.team, project: [] });
  f.answer("tailnet_get", undefined, opts.tailnet);
  f.answer("sign_ins_get", undefined, { returnPage: opts.returnPage ?? true, returnPageUrl: RETURN_PAGE });
  f.answer("vault_list", {}, { items: items(f) });
  f.answer("mcp_server_test", { scope: TEAM, name: "paper" }, { machineId: "devbox", result: { server: "Paper MCP 0.4.0", tools: [{ name: "get_basic_info" }, { name: "write_html" }, { name: "get_screenshot" }] } });
  f.answer("mcp_server_test", { scope: TEAM, name: "github" }, { machineId: "devbox", result: { server: "github-mcp 0.6.2", tools: Array.from({ length: 26 }, (_, i) => ({ name: `tool_${String(i)}` })) } });
  f.answer("mcp_server_test", { scope: TEAM, name: "docs" }, { machineId: "devbox", result: { server: "docs 1.0.0", via: "tailnet", tools: [{ name: "search" }, { name: "read_page" }] } });
  return f;
};

/** On the cloud workspace acme: the Agent connector, as `GET /accounts/v1/connections` answers it. */
const onCloud = (f: Fixture): Fixture => {
  f.state = { phase: "live", hub: "https://acme.fleetd.dev", protocol: PROTOCOL };
  f.label = "acme";
  const at = (minutes: number) => new Date(Date.parse(f.now) - minutes * 60_000).toISOString();
  const row = (id: string, name: string, via: string, used: number | null, more: JsonObject = {}): JsonObject => ({
    id,
    name,
    via,
    access: "send",
    bots: null,
    createdAt: at(9 * 24 * 60),
    lastUsedAt: used === null ? null : at(used),
    webhook: null,
    ...more,
  });
  f.cloud = {
    email: "sam@example.com",
    hub: true,
    connector: {
      address: "https://acme.fleetd.dev/mcp",
      canManage: true,
      connections: [
        row("con_claude01", "Claude", "oauth", 3),
        row("con_chatgpt1", "ChatGPT", "oauth", 26 * 60, { access: "read" }),
        row("con_script01", "deploy-script", "key", 4 * 24 * 60, { webhook: { url: "https://ci.example.com/hooks/fleetd", lastError: "Your receiver answered 503." } }),
        row("con_hermes01", "Hermes", "key", null, { webhook: { url: "https://hermes.example.com/fleetd" } }),
      ],
    },
  };
  return f;
};

export default defineGroup({
  fixtures: (base) => {
    const typical = base("typical");
    const added = (f: Fixture): Fixture => {
      const saved = server("docs", { type: "http", url: TAILNET_URL });
      f.answer("mcp_server_set", { scope: TEAM, name: "docs" }, { server: saved });
      return f;
    };
    return [
      added(connections(typical, "connections-tailnet", "A custom MCP on the tailnet, added and tested through the Tailscale connection.", { team: [paper], tailnet: TAILNET_ON })),
      onCloud(connections(typical, "connections-connector", "On a fleetd cloud workspace: the Agent connector with two apps signed in and a key.", { team: [paper], tailnet: TAILNET_ON })),
    ];
  },
});
