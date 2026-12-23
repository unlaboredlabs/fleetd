import { Fixture, PROTOCOL } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import { isObject, type JsonObject } from "../kit/json.ts";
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

type ConnectionRow = (id: string, name: string, via: "oauth" | "key", usedMinutesAgo: number | null, more?: JsonObject) => JsonObject;

/** On the cloud workspace acme: the Agent connector, as `GET /accounts/v1/connections` answers it. */
const onCloud = (f: Fixture, connections?: (row: ConnectionRow) => JsonObject[]): Fixture => {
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
      connections: connections?.(row) ?? [
        row("con_claude01", "Claude", "oauth", 3),
        row("con_chatgpt1", "ChatGPT", "oauth", 26 * 60, { access: "read" }),
        row("con_script01", "deploy-script", "key", 4 * 24 * 60, { webhook: { url: "https://ci.example.com/hooks/fleetd", lastError: "Your receiver answered 503." } }),
        row("con_hermes01", "Hermes", "key", null, { webhook: { url: "https://hermes.example.com/fleetd" } }),
      ],
    },
  };
  return f;
};

/** The workspace's own apps on GitCafe and Origin: Origin's connected, GitCafe's as `cafe` has it (undefined: none yet). */
const onHosts = (f: Fixture, cafe: JsonObject | undefined): Fixture => {
  const web = "https://git.cafe";
  const origin: JsonObject = { host: "origin", name: "Origin", appId: "app_7k2m", state: "connected", account: "acme", createdAt: AT, uninstallUrl: "https://cursor.com/codebase/acme/settings", lastTest: { at: AT, ok: true, said: "fleetd's app is installed on acme at Origin (3 repos), and its tokens work." } };
  f.answer("host_app_get", undefined, { apps: [...(cafe === undefined ? [] : [cafe]), origin] });
  const repo = (name: string): JsonObject => ({ repo: name, url: `https://${name}.git`, private: true });
  f.answer("host_app_repos", { host: "origin" }, {
    repos: [repo("origin.cursor.com/acme/shop"), repo("origin.cursor.com/acme/billing")],
    refused: [{ repo: "origin.cursor.com/acme/site", why: "This repo lives on GitHub. Add it from there." }],
  });
  f.answer("host_app_guide", undefined, {
    host: "gitcafe",
    page: `${web}/settings/organizations`,
    keyCommands: ["openssl ecparam -name prime256v1 -genkey -noout -out fleetd-gitcafe.pem", "openssl ec -in fleetd-gitcafe.pem -pubout"],
    values: [
      { label: "App: Name", value: "fleetd on devbox" },
      { label: "App: Summary", value: "Lets this fleetd workspace's agents push branches, open pull requests, review them and merge them." },
      { label: "Acts on its own: Details (exact permissions)", value: "repo:metadata:read, repo:contents:write, repo:pull_requests:write, repo:checks:write" },
      { label: "Acts for people", value: "Off" },
      { label: "Setup and webhooks: Setup URL", value: RETURN_PAGE },
      { label: "Register key: Key ID", value: "fleetd-1" },
    ],
    scopes: [],
    needs: ["appId", "keyId", "slug", "key"],
  });
  return f;
};
/** Fifteen connections at once: two accounts of Google and of Notion, custom MCPs in each state, apps and keys. */
const FIFTEEN: JsonObject[] = [
  google({}),
  google({ account: "rivera@example.com" }, { name: "google-2", projects: [STOREFRONT] }),
  paper,
  server("notion", { type: "http", url: "https://mcp.notion.com/mcp" }, { oauth: signedIn("https://api.notion.com") }),
  server("notion-work", { type: "http", url: "https://mcp.notion.com/mcp" }, { oauth: signedIn("https://api.notion.com"), enabled: false }),
  server("crm", { type: "http", url: "https://crm.example.com/mcp" }, { headers: [{ kind: "vault", name: "Authorization", itemId: id(10), prefix: "Bearer ", label: "crm Authorization" }] }),
  server("docs", { type: "http", url: "http://docs.internal.example.com:8080/mcp" }),
  server("files", { type: "stdio", command: "npx", args: ["-y", "@acme/files-mcp", "--root", "/srv/docs"] }, { enabled: false }),
  server("sentry", { type: "http", url: "https://mcp.sentry.example.com/mcp" }, { testFailed: { at: AT, machineId: "devbox", error: "The server answered 502" } }),
  tracker,
];
/** Forty at once: services at their own addresses, custom MCPs, one that fails, a few off or for some bots alone. */
const FORTY: JsonObject[] = [
  ...FIFTEEN.filter((s) => !["crm", "docs", "files", "sentry", "tracker"].some((n) => n === s["name"])),
  ...[
    ["airtable", "airtable.com"], ["asana", "asana.com"], ["cloudflare", "cloudflare.com"], ["confluence", "atlassian.com"], ["databricks", "databricks.com"],
    ["dropbox", "dropbox.com"], ["figma", "figma.com"], ["github", "github.com"], ["grafana", "grafana.com"], ["hubspot", "hubspot.com"],
    ["intercom", "intercom.com"], ["linear", "linear.app"], ["miro", "miro.com"], ["posthog", "posthog.com"], ["sentry", "sentry.io"],
    ["shopify", "shopify.com"], ["snowflake", "snowflake.com"], ["stripe", "stripe.com"], ["supabase", "supabase.com"], ["zendesk", "zendesk.com"],
  ].map(([name = "", site = ""], i) =>
    server(name, { type: "http", url: `https://mcp.${site}/${name}` }, { oauth: signedIn(`https://${site}`), ...(i % 7 === 3 ? { projects: [STOREFRONT] } : {}), ...(i === 8 ? { enabled: false } : {}), ...(name === "sentry" ? { testFailed: { at: AT, machineId: "devbox", error: "The server answered 502" } } : {}) }),
  ),
  ...["billing", "crm", "docs", "files", "metrics", "payroll", "runbooks", "warehouse"].map((name, i) => server(name, { type: "http", url: `http://${name}.internal.example.com:8080/mcp` }, i === 3 ? { enabled: false } : {})),
  tracker,
];
const LONG = "devbox-build-and-preview-server.internal.acme.example.com";

/** The storefront bot with a name far longer than a row has room for. */
const longBot = (f: Fixture): Fixture => {
  const bots = f.snapshot?.["projects"];
  if (f.snapshot !== undefined && Array.isArray(bots)) f.snapshot["projects"] = bots.map((p) => (isObject(p) && p["projectId"] === STOREFRONT.projectId ? { ...p, title: "North America Warehouse Management and International Storefront Operations Team" } : p));
  return f;
};

const CAFE: JsonObject = { host: "gitcafe", name: "GitCafe", appId: "app_19cd", keyId: "fleetd-1", slug: "fleetd-acme", createdAt: AT };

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
        google({ account: "rivera@example.com" }, { name: "google-2", projects: [STOREFRONT] }),
      ]),
      withGoogle("connections-google-partly", "Google connected with two of its boxes left unticked.", [google({ missing: ["Calendar", "Drive"] })]),
      withGoogle("connections-google-expired", "Google's sign-in ended: it wants a new one.", [google({ status: "signed_out", problem: "Google ended this sign-in. Connect it again." })]),
      onHosts(connections(typical, "connections-hosts", "Self-hosted: Origin connected, and no GitCafe app yet.", { team: [paper], tailnet: TAILNET_ON }), undefined),
      onHosts(connections(typical, "connections-hosts-leaving", "Self-hosted: GitCafe disconnecting while a machine that holds a token is offline.", { team: [paper], tailnet: TAILNET_ON }), {
        ...CAFE,
        state: "disconnecting",
        account: "acme",
        uninstallUrl: "https://git.cafe/orgs/acme/settings/apps",
        disconnect: { startedAt: AT, stillInstalled: true, machinesHolding: ["laptop"], said: "Uninstall fleetd on GitCafe to finish. laptop is offline and still holds a token, which ends by itself within 15 minutes and is taken out when it returns." },
      }),
      onCloud(onHosts(connections(typical, "connections-hosts-cloud", "On a fleetd cloud workspace: Origin connected in one click, and GitCafe can be.", { team: [google({})], tailnet: TAILNET_ON, google: OFFERED }), { host: "gitcafe", name: "GitCafe", appId: "gitcafe", state: "setup", createdAt: AT })),
      onCloud(connections(typical, "connections-none", "A new cloud workspace with nothing connected.", { team: [], tailnet: { status: "off" }, google: OFFERED }), () => []),
      longBot(connections(typical, "connections-long-bot", "Connections of one bot alone, whose name is long.", {
        team: [
          google({ status: "signed_out", problem: "Google ended this sign-in. Connect it again." }, { projects: [STOREFRONT] }),
          server("notion", { type: "http", url: "https://mcp.notion.com/mcp" }, { oauth: signedIn("https://api.notion.com"), projects: [STOREFRONT] }),
          server("docs", { type: "http", url: "https://docs.example.com/mcp" }, { projects: [STOREFRONT], testFailed: { at: AT, machineId: "devbox", error: "The server answered 502" } }),
        ],
        tailnet: { status: "off" },
        google: OFFERED,
      })),
      withGoogle("connections-one", "One connection: Google.", [google({})]).answer("mcp_servers_get", undefined, { global: [google({})], project: [], projects: [], google: OFFERED }).answer("tailnet_get", undefined, { status: "off" }),
      onCloud(connections(typical, "connections-failed", "A cloud workspace where one key's webhook is refused, beside connections that work.", {
        team: [google({}), server("cliproxyui", { type: "http", url: `http://${LONG}:8318/v1/mcp` })],
        tailnet: TAILNET_ON,
        google: OFFERED,
      }), (row) => [
        row("con_script01", "Deploy script", "key", 7 * 24 * 60),
        row("con_grokbot1", "Grok bot", "key", 5 * 60, { webhook: { url: "https://bots.example.com/fleetd", lastError: "Your receiver answered 401." } }),
      ]),
      onCloud(connections(typical, "connections-fifteen", "Fifteen connections, in every state a row has.", { team: FIFTEEN, tailnet: TAILNET_ON, google: OFFERED }), (row) => [
        row("con_claude01", "Claude", "oauth", 3),
        row("con_chatgpt1", "ChatGPT", "oauth", 26 * 60, { access: "read" }),
        row("con_script01", "Deploy script", "key", 4 * 24 * 60),
        row("con_hermes01", "Hermes", "key", 5 * 60, { webhook: { url: "https://hermes.example.com/fleetd", lastError: "Your receiver answered 401." } }),
      ]),
      onCloud(connections(typical, "connections-three", "Three connections: Google, Notion and Claude.", { team: [google({}), server("notion", { type: "http", url: "https://mcp.notion.com/mcp" }, { oauth: signedIn("https://api.notion.com") })], tailnet: { status: "off" }, google: OFFERED }), (row) => [row("con_claude01", "Claude", "oauth", 3)]),
      onCloud(connections(typical, "connections-forty", "Forty connections.", { team: FORTY, tailnet: TAILNET_ON, google: OFFERED }), (row) => [
        row("con_claude01", "Claude", "oauth", 3),
        row("con_chatgpt1", "ChatGPT", "oauth", 26 * 60, { access: "read" }),
        row("con_script01", "Deploy script", "key", 4 * 24 * 60),
        row("con_hermes01", "Hermes", "key", 5 * 60, { webhook: { url: "https://hermes.example.com/fleetd", lastError: "Your receiver answered 401." } }),
        row("con_nightly1", "Nightly report", "key", 9 * 60),
      ]),
      onCloud(connections(typical, "connections-long", "Long names and addresses.", {
        team: [
          google({ account: "alexandria.montgomery-fitzgerald.engineering.northamerica@example.com" }),
          google({ account: "alexandria.montgomery-fitzgerald.operations.northamerica@example.com", status: "signed_out", problem: "Google ended this sign-in. Connect it again." }, { name: "google-2" }),
          server("notion", { type: "http", url: "https://mcp.notion.com/mcp" }, { oauth: signedIn("https://api.notion.com"), projects: [STOREFRONT] }),
          server("internal-documentation-and-runbooks-search-production", { type: "http", url: `http://${LONG}:8318/v1/organizations/acme/mcp` }, { testFailed: { at: AT, machineId: "devbox", error: "connect ECONNREFUSED 10.0.12.103:8318 after 3 tries, the last one 30 seconds after the first" } }),
        ],
        tailnet: TAILNET_ON,
        google: OFFERED,
      }), (row) => [row("con_long0001", "Nightly release and changelog publisher for the storefront", "key", 12, { access: "read", webhook: { url: `https://${LONG}/hooks/fleetd`, lastError: "Your receiver answered 401." } })]),
      onCloud(connections(typical, "connections-connector", "On a fleetd cloud workspace: the Agent connector with two apps signed in and a key.", { team: [paper], tailnet: TAILNET_ON })),
    ];
  },
});
