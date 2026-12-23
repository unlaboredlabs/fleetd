import { Fixture, PROTOCOL } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";
import { answerHub, sam } from "../admin/index.ts";

const TEAM = { kind: "global" };
const AT = "2026-11-22T09:00:00.000Z";
const EVERY = { lead: true, writers: true, reviewers: true };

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

const google = (oauth: JsonObject, more: JsonObject = {}): JsonObject =>
  server("google", { type: "http", url: "https://workspace.google.com/" }, { provider: "composio", oauth: { status: "connected", issuer: "https://accounts.google.com", signedInAt: AT, account: "sam@example.com", ...oauth }, ...more });
const OFFERED = { available: true, needsKey: false, several: true };
const STOREFRONT = { machineId: "devbox", projectId: "dcffccea-c5a7-40a6-940d-7f70239ffa22" };

/** A custom server signed in with the person's own OAuth app, its sign-in ended by the service. */
const tracker = server("tracker", { type: "http", url: "https://mcp.tracker.example.com" }, { oauth: { status: "signed_out", issuer: "https://tracker.example.com", signedInAt: AT, problem: "tracker.example.com ended this sign-in. Sign in again." } });
const HUB_BOX_KEY = "PLbT6u/TjE7fUmFDY/LwzCP3+H8lWoWn974ap9elY2c=";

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

const connections = (base: Fixture, name: string, note: string, opts: { team: JsonObject[]; tailnet: JsonObject; me?: JsonObject; returnPage?: boolean; google?: JsonObject }): Fixture => {
  const f = Fixture.from(base, name, note);
  const admin = (opts.me ?? sam) === sam;
  answerHub(f, opts.me ?? sam, admin);
  f.answer("mcp_servers_get", undefined, { global: opts.team, project: [], projects: [], ...(opts.google === undefined ? {} : { google: opts.google }) });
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
    const withGoogle = (name: string, note: string, team: JsonObject[], offered: JsonObject = OFFERED): Fixture => connections(typical, name, note, { team: [paper, ...team], tailnet: TAILNET_ON, google: offered });
    const first = withGoogle("connections-google", "Google can be connected and isn't yet; its sign-in page opens.", []);
    first.answer("google_connect", undefined, { url: "https://accounts.google.com/o/oauth2/v2/auth" });
    const key = withGoogle("connections-google-key", "A self-hosted workspace with no Composio key: Connect asks for one, which the hub refuses.", [], { ...OFFERED, needsKey: true });
    key.answer("vault_status", undefined, { hubBoxKey: HUB_BOX_KEY, keyMode: "file", keyMissing: false, locked: false, migration: { done: true, machines: [] }, recoverySaved: true });
    key.fail("google_key_set", undefined, { code: "invalid", message: "Composio didn't take that key.", fix: "Copy the key again from your Composio project's settings." });
    // The page's address for the workspace at http://devbox:4795.
    const ownApp = (name: string, note: string, known?: JsonObject): Fixture =>
      connections(typical, name, note, { team: [paper, tracker], tailnet: TAILNET_ON }).answer("mcp_oauth_start", undefined, {
        redirectUri: `${RETURN_PAGE}/aHR0cDovL2RldmJveDo0Nzk1Lw`,
        needsClient: { issuer: "https://tracker.example.com", boxPubKey: HUB_BOX_KEY, ...(known === undefined ? {} : { known }) },
      });
    return [
      first,
      key,
      ownApp("connections-own-app", "A service that lets no app register itself: Sign in asks for the person's own OAuth app."),
      ownApp("connections-own-app-address", "The person's own OAuth app is known and the address it must allow changed: Sign in gives the new one.", { clientId: "Iv1.8a61f9b3a7aba766", secretKept: true }),
      withGoogle("connections-google-on", "Google connected, for every bot.", [google({})]),
      withGoogle("connections-google-two", "Two Google accounts: the company's for every bot, a personal one for one bot.", [
        google({ account: "sam@example.com" }),
        google({ account: "sam.rivera@example.com" }, { name: "google-2", projects: [STOREFRONT] }),
      ]),
      withGoogle("connections-google-partly", "Google connected with two of its boxes left unticked.", [google({ missing: ["Calendar", "Drive"] })]),
      withGoogle("connections-google-expired", "Google's sign-in ended: it wants a new one.", [google({ status: "signed_out", problem: "Google ended this sign-in. Connect it again." })]),
      onCloud(connections(typical, "connections-connector", "On a fleetd cloud workspace: the Agent connector with two apps signed in and a key.", { team: [paper], tailnet: TAILNET_ON })),
    ];
  },
});
