// Connections (D653), on the typical hub as Sam (its owner). connections-empty: nothing connected, Tailscale off.
// connections-some: Paper and Tailscale connected, Notion not yet; four custom MCPs: linear (OAuth, storefront
// only), github (a command, its token from the vault), docs on the tailnet (a header from the vault) and sentry, off.
// connections-failing: the same, github's Test failing. connections-kept-failure: a custom MCP whose last Test failed,
// as the hub keeps it: Not working, where and why on its row, Test again, and not in the Connected strip; Test again
// passes. connections-oauth: Notion's Connect waiting on its sign-in,
// and linear signed out. connections-tailnet: a custom MCP on the tailnet added and tested through Tailscale;
// connections-tailnet-off the same URL while Tailscale isn't connected. connections-member: the same as some, as Bob.
// connections-https: Notion's Connect refused for want of an https address (the workspace's return page off), and
// "Give the workspace an https address" in the dialog and at the sheet's foot. Each but that one has the return page on.
import { Fixture } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";
import { AGENT } from "../agents/route.ts";
import { answerHub, bob, sam } from "../admin/index.ts";

const TEAM = { kind: "global" };
const AT = "2026-11-22T09:00:00.000Z";
const STOREFRONT = { machineId: AGENT.machineId, projectId: AGENT.projectId };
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
const linear = server("linear", { type: "http", url: "https://mcp.linear.app/mcp" }, { oauth: signedIn("https://mcp.linear.app"), projects: [STOREFRONT] });
const github = server(
  "github",
  { type: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
  { env: [{ kind: "vault", name: "GITHUB_PERSONAL_ACCESS_TOKEN", itemId: id(1), label: "GitHub (bot)", sealedOn: [] }] },
);
const docs = server("docs", { type: "http", url: TAILNET_URL }, { headers: [{ kind: "vault", name: "Authorization", itemId: id(10), prefix: "Bearer ", label: "DOCS_TOKEN", sealedOn: [] }] });

function id(n: number): string {
  return `V${n.toString(16).padStart(32, "0")}`;
}

const TAILNET_ON = { status: "connected", tailnet: "acme.com", device: "fleetd-devbox" };
const TAILNET_OFF = { status: "off" };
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

// A custom MCP turned off: its switch says so, and nothing else on its row.
const sentry = server("sentry", { type: "http", url: "https://mcp.sentry.dev/mcp" }, { enabled: false, oauth: signedIn("https://sentry.io") });
const SOME = [paper, linear, github, docs, sentry];

export default defineGroup({
  fixtures: (base) => {
    const typical = base("typical");
    const failing = connections(typical, "connections-failing", "Connections with github's Test failing: why, in one line on its row.", { team: SOME, tailnet: TAILNET_ON });
    failing.answer("mcp_server_test", { scope: TEAM, name: "github" }, {
      machineId: "devbox",
      result: { error: "npx exited with code 1: GITHUB_PERSONAL_ACCESS_TOKEN was refused (401 Bad credentials)" },
    });

    const localonly = server("localonly", { type: "http", url: "http://localhost:9917/mcp" });
    const kept = connections(typical, "connections-kept-failure", "A custom MCP whose last Test failed: Not working, where and why, and Test again.", {
      team: [paper, { ...localonly, testFailed: { error: "connect ECONNREFUSED 127.0.0.1:9917", machineId: "devbox", at: AT } }],
      tailnet: TAILNET_ON,
    });
    kept.answer("mcp_server_test", { scope: TEAM, name: "localonly" }, { machineId: "devbox", result: { server: "localonly 0.1.0", tools: [{ name: "ask" }] } });

    const oauth = connections(typical, "connections-oauth", "Connections with Notion's Connect waiting on its sign-in in the browser, and linear signed out.", {
      team: [paper, { ...linear, oauth: { status: "signed_out", issuer: "https://mcp.linear.app", problem: "mcp.linear.app ended the sign-in. Sign in again." } }],
      tailnet: TAILNET_ON,
    });
    const notion = server("notion", { type: "http", url: "https://mcp.notion.com/mcp" }, { oauth: { status: "signed_out", issuer: "https://mcp.notion.com" } });
    oauth.answer("mcp_server_set", { scope: TEAM, name: "notion" }, { server: notion });
    oauth.answer("mcp_oauth_start", { scope: TEAM, name: "notion" }, {
      authorizeUrl: "https://mcp.notion.com/authorize?client_id=fleetd-devbox&state=qa",
      redirectUri: "https://devbox.example.com/oauth/callback",
      scope: TEAM,
    });

    const https = connections(typical, "connections-https", "Notion's Connect refused for want of an https address, with the one-click fix.", { team: [paper], tailnet: TAILNET_ON, returnPage: false });
    https.answer("mcp_server_set", { scope: TEAM, name: "notion" }, { server: notion });
    https.fail("mcp_oauth_start", { scope: TEAM, name: "notion" }, {
      code: "failed",
      message: "Couldn't sign in to notion: it needs the workspace on an https address.",
      fix: "Turn on the sign-in return page in Connections, or give the workspace an https address.",
      reason: "needs_https",
    });
    https.answer("https_address_add", {}, { https: "https://devbox.example.com", returnPage: false, returnPageUrl: RETURN_PAGE });
    https.answer("sign_ins_set", { returnPage: true }, { returnPage: true, returnPageUrl: RETURN_PAGE });

    const added = (f: Fixture): Fixture => {
      const saved = server("docs", { type: "http", url: TAILNET_URL });
      f.answer("mcp_server_set", { scope: TEAM, name: "docs" }, { server: saved });
      return f;
    };
    const some = connections(typical, "connections-some", "Connections with Paper and Tailscale connected and three custom MCPs, one on the tailnet.", { team: SOME, tailnet: TAILNET_ON });
    // ...and one more on the tailnet to add from the form: saved, then tested through Tailscale.
    some.answer("mcp_server_set", { scope: TEAM, name: "wiki" }, { server: server("wiki", { type: "http", url: "http://wiki:8080/mcp" }) });
    some.answer("mcp_server_test", { scope: TEAM, name: "wiki" }, { machineId: "devbox", result: { server: "wiki 2.1.0", via: "tailnet", tools: [{ name: "search" }, { name: "page" }, { name: "recent" }] } });
    return [
      connections(typical, "connections-empty", "Connections with nothing connected: Paper, Notion and Tailscale to connect, and Add a custom MCP.", { team: [], tailnet: TAILNET_OFF }),
      some,
      failing,
      kept,
      oauth,
      added(connections(typical, "connections-tailnet", "A custom MCP on the tailnet, added and tested through the Tailscale connection.", { team: [paper], tailnet: TAILNET_ON })),
      added(connections(typical, "connections-tailnet-off", "A custom MCP on the tailnet while Tailscale isn't connected: the form says so, with Connect Tailscale.", { team: [paper], tailnet: TAILNET_OFF })),
      https,
      connections(typical, "connections-member", "Connections as Bob, a member: the same list, Tailscale an admin's to connect.", { team: SOME, tailnet: TAILNET_OFF, me: bob }),
    ];
  },
});
