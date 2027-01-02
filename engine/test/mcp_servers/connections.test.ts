// What the Connections sheet asks of MCP servers on the cloud, through `/mcp` of two instances: a header from
// the team's vault sealed to each machine and kept up to date, the bots a team server is for, a URL that signs in
// saved as signed out before any Test, several accounts of one service, and a tailnet server's Test that says
// it came through Tailscale. The machines
// and the sign-in service are stand-ins as in ./mcp_servers.test.ts; the vault is the real one.
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type { McpServerSetOutput, McpServersGetOutput, McpServerTestOutput, VaultStatusOutput } from "fleetd/contracts";
import { fingerprintOf } from "fleetd/hub/vault/fields";
import type { Instance } from "../../src/instance.ts";
import { fetchSeam } from "../../src/artifacts/fetch.ts";
import { type Machines, ports, type TeamBox } from "../../src/mcp_servers/ports.ts";
import { putRow, relayTurnedAway } from "../../src/mcp_servers/sign_in.ts";
import { get as serverGet, sessionConfig } from "../../src/mcp_servers/store.ts";
import { VAULT_JOB } from "../../src/mcp_servers/vault_sync.ts";
import { get as vaultGet, open as vaultOpen, vaultOf } from "../../src/vault/store.ts";
import { sealTo } from "../../src/vault/team_keys.ts";
import { byBot, viewing } from "../../src/viewer.ts";
import { key, limitBot, mcpClient, project, type TestDb, team, startTeamPair, stopCluster } from "../harness.ts";
import { older } from "../vault/fixtures.ts";
import { signInService, type SignInService } from "./sign_in_standin.ts";

let now = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => now };

type Refused = { refused: { code: string; message: string; fix?: string } };
type Client = Awaited<ReturnType<typeof mcpClient>>;

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let person: Client;
let oauth: SignInService;

const box: TeamBox = {
  async seal(_tx, plain) {
    return new Uint8Array(plain);
  },
  async open(_tx, sealed) {
    return new Uint8Array(sealed);
  },
  boxPublicKey: async () => Buffer.alloc(32, 7).toString("base64"),
  openBox: async () => undefined,
  // What a machine opens: the value itself, tagged with the key it was sealed to.
  sealTo: (pub, plain) => new TextEncoder().encode(`to:${Buffer.from(pub).toString("hex").slice(0, 4)}:${new TextDecoder().decode(plain)}`),
};

type Call = { machine: string; call: Record<string, unknown> };
const calls: Call[] = [];
const online = new Set<string>();
/** What each machine's node holds: `<machine>/<project, or team>/<server>/<field>/<name>` → the value as it opens it. */
const held = new Map<string, string>();
/** A node's fingerprint of what it holds: of the value it opened, as the real node's. */
const fingerprint = (sealed: string) => fingerprintOf(sealed.replace(/^to:[0-9a-f]{4}:/u, ""));
let testAnswer: (call: Record<string, unknown>) => Record<string, unknown> = () => ({ kind: "mcp_tested", tools: [{ name: "whereami" }] });

const machines: Machines = {
  linked: async (_t, m) => online.has(m),
  can: async (_t, m) => online.has(m),
  ids: async () => ["m1", "m2"],
  boxKey: async (_t, m) => Buffer.alloc(32, m === "m1" ? 1 : 2).toString("base64"),
  async sessionCall(_t, m, call) {
    calls.push({ machine: m, call });
    if (!online.has(m)) throw new Error(`${m} offline`);
    if (call.op === "mcp_test") return testAnswer(call);
    const set = (call.set ?? []) as { field: string; name: string; sealed: string }[];
    const keep = (call.keep ?? []) as { field: string; name: string }[];
    const scope = call.scope as { kind: string; projectId?: string };
    const prefix = `${m}/${scope.kind === "global" ? "team" : scope.projectId}/${call.server}/`;
    const kept = new Map([...held].filter(([k]) => k.startsWith(prefix) && keep.some((x) => k === `${prefix}${x.field}/${x.name}`)));
    for (const k of [...held.keys()]) if (k.startsWith(prefix)) held.delete(k);
    for (const [k, v] of kept) held.set(k, v);
    for (const s of set) held.set(`${prefix}${s.field}/${s.name}`, Buffer.from(s.sealed, "base64").toString());
    return { kind: "mcp_secrets", secrets: [...held].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => ({ field: k.split("/")[3], name: k.split("/")[4], fingerprint: fingerprint(v) })) };
  },
};

beforeAll(async () => {
  ({ db, a, one, two } = await startTeamPair({ clock }));
  for (const i of [one, two]) {
    Object.assign(ports(i.service), { machines, box });
    fetchSeam(i.service).allow = (address) => address === "127.0.0.1";
  }
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_aaaaaaaa', 'Ada', 'owner', 0)`;
  person = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "desk", { role: "admin", human: true, person: "p_aaaaaaaa" }));
  await project(db, a, "m1", "p1");
  await project(db, a, "m2", "p2");
  oauth = signInService();
});
afterAll(async () => {
  oauth.stop();
  await stopCluster(db, one, two);
});
beforeEach(() => {
  calls.length = 0;
  online.clear();
  online.add("m1");
  online.add("m2");
});

const GLOBAL = { kind: "global" } as const;
const roles = { lead: true, writers: true, reviewers: true };
const P1 = { machineId: "m1", projectId: "p1" };
const P2 = { machineId: "m2", projectId: "p2" };
const login = (label: string, password: string) => older(one, a, { kind: "login", scope: "hub", label, meta: { sites: ["devbox.example"] } }, { username: "u", password });

test("the Connections batch matches per-bot reads, with failed tests, for visible bots only", async () => {
  const id = await team(db, "batch");
  const reader = await mcpClient([one.httpPort, two.httpPort], "batch", await key(db, id, "limited", { role: "read", machines: ["m1"] }));
  const all = () => reader.call<McpServersGetOutput>("mcp_servers_get", { allProjects: true });
  expect(await all()).toEqual({ global: [], project: [], projects: [], google: { available: false, needsKey: false, several: true } });
  for (const ref of [P1, P2, ...["archived", "erasing", "held"].map((projectId) => ({ machineId: "m1", projectId }))]) {
    await project(db, id, ref.machineId, ref.projectId);
  }
  await one.service.db.transaction(id, async (tx) => {
    await tx`insert into project_settings (machine_id, project_id, archived_ms) values ('m1','archived',1)`;
    await tx`insert into project_erases (machine_id, project_id, asked_ms) values ('m1','erasing',1)`;
    await tx`insert into repos (machine_id, project_id, name, checkout_machine_id, checkout_project_id) values ('m1','p1','library','m1','held')`;
    const updatedAt = new Date(now).toISOString();
    for (const [machineId, projectId, name] of [["", "", "team"], ["m1", "p1", "second"], ["m1", "p1", "first"], ["m2", "p2", "other"],
      ["m1", "archived", "old"], ["m1", "erasing", "deleting"], ["m1", "held", "checkout"], ["m1", "gone", "missing"]] as const) {
      const scope = machineId ? { kind: "project", machineId, projectId } : GLOBAL;
      const data = { scope, name, roles, enabled: true, transport: { type: "stdio", command: "example" }, updatedAt };
      await tx`insert into mcp_servers (machine_id, project_id, name, data) values (${machineId}, ${projectId}, ${name}, ${data}::jsonb)`;
    }
    await tx`insert into mcp_failed_tests (machine_id, project_id, name, updated_at, tested_on, failed_at, error)
      values ('m1', 'p1', 'first', ${updatedAt}, 'm1', ${updatedAt}, 'offline')`;
  });
  const single = await reader.call<McpServersGetOutput>("mcp_servers_get", { project: P1 });
  expect(single.project?.map((server) => server.name)).toEqual(["first", "second"]);
  expect(single.project?.[0]?.testFailed?.error).toBe("offline");
  expect(await all()).toEqual({ global: single.global, project: [], projects: single.project, google: single.google });
  expect((await reader.call<Refused>("mcp_servers_get", { project: P1, allProjects: true })).refused.code).toBe("invalid");
  expect((await person.call<McpServersGetOutput>("mcp_servers_get", { allProjects: true })).projects).toEqual([]);
});

test("a header from a team login reaches every machine sealed, the row keeps no value, and each sealing is audited", async () => {
  const item = await login("Devbox MCP", "pw-1");
  const out = await person.call<McpServerSetOutput>("mcp_server_set", {
    scope: GLOBAL,
    name: "devbox",
    enabled: true,
    roles,
    transport: { type: "http", url: "http://100.64.0.10:47807/mcp" },
    headers: [{ kind: "vault", name: "Authorization", itemId: item.itemId, prefix: "Bearer " }],
  });
  expect(out.server.headers).toEqual([
    {
      name: "Authorization",
      kind: "vault",
      itemId: item.itemId,
      prefix: "Bearer ",
      label: "Devbox MCP",
      sealedOn: [
        { machineId: "m1", fingerprint: fingerprint("to:0101:Bearer pw-1") },
        { machineId: "m2", fingerprint: fingerprint("to:0202:Bearer pw-1") },
      ],
    },
  ]);
  expect(held.get("m1/team/devbox/header/Authorization")).toBe("to:0101:Bearer pw-1");
  expect(held.get("m2/team/devbox/header/Authorization")).toBe("to:0202:Bearer pw-1");
  const [row] = await db.admin<{ data: string }[]>`select data::text as data from mcp_servers where team_id = ${a} and name = 'devbox'`;
  expect(row?.data).not.toContain("pw-1");
  const audits = await db.admin<{ item_id: string; machine_id: string; action: string; outcome: string }[]>`
    select item_id, machine_id, action, outcome from vault_audit where team_id = ${a} and item_id = ${item.itemId} order by n`;
  expect(audits).toEqual([
    { item_id: item.itemId, machine_id: "m1", action: "deliver", outcome: "ok" },
    { item_id: item.itemId, machine_id: "m2", action: "deliver", outcome: "ok" },
  ]);
  // The session gets it as a secret by name, and a tailnet URL is marked so a node off the tailnet relays it.
  const config = await one.service.db.transaction(a, (tx) => sessionConfig(tx, P1));
  expect(config.servers.find((s) => s.name === "devbox")).toMatchObject({ headers: [{ kind: "secret", name: "Authorization" }], tailnet: true });
  expect((await db.admin`select 1 from jobs where team_id = ${a} and kind = ${VAULT_JOB}`).length).toBe(1);
});

test("a team server takes no bot's own variable, and a bot's server takes only its own", async () => {
  const theirs = await older(one, a, { kind: "env", scope: "project", machineId: "m2", projectId: "p2", envName: "P2_KEY", meta: { secret: true } }, { value: "v" });
  const refused = await person.call<Refused>("mcp_server_set", { scope: GLOBAL, name: "nope", enabled: true, roles, transport: { type: "http", url: "https://mcp.example.invalid/mcp" }, headers: [{ kind: "vault", name: "X-Key", itemId: theirs.itemId }] });
  expect(refused.refused.message).toBe("X-Key: P2_KEY is one bot's variable, and this server is for every bot: pick a team login.");
  const mine = await person.call<McpServerSetOutput>("mcp_server_set", { scope: { kind: "project", ...P2 }, name: "own", enabled: true, roles, transport: { type: "stdio", command: "own-mcp" }, env: [{ kind: "vault", name: "KEY", itemId: theirs.itemId }] });
  expect(mine.server.env?.[0]).toMatchObject({ kind: "vault", label: "P2_KEY", sealedOn: [{ machineId: "m2", fingerprint: fingerprint("to:0202:v") }] });
  expect(calls.filter((c) => c.call.op === "mcp_secrets").map((c) => c.machine)).toEqual(["m2"]);
});

test("a bot's server takes a team login only from its maker or an admin; one it holds stays through anyone's save until its address or command changes", async () => {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_cccccccc', 'Cal', 'member', 0) on conflict do nothing`;
  const cal = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "cal", { role: "operate", human: true, person: "p_cccccccc" }));
  const adas = await older(one, a, { kind: "login", scope: "hub", label: "Ada's CRM", meta: { sites: ["crm.example"] } }, { username: "ada", password: "ada-pw" }, { by: "p_aaaaaaaa" });
  const cals = await older(one, a, { kind: "login", scope: "hub", label: "Cal's CRM", meta: { sites: ["crm.example"] } }, { username: "cal", password: "cal-pw" }, { by: "p_cccccccc" });
  const scope = { kind: "project", ...P1 } as const;
  const at = (url: string, itemId: string, more: Record<string, unknown> = {}) => ({
    scope, name: "crm", enabled: true, roles, transport: { type: "http", url }, headers: [{ kind: "vault", name: "X-Api-Key", itemId }], ...more,
  });
  const HELD = "m1/p1/crm/header/X-Api-Key";
  const someoneElses = {
    code: "forbidden",
    message: "X-Api-Key: Ada's CRM was added to the vault by someone else: only they or an admin give it to a server.",
    fix: "Ask them or an admin, or paste a value of your own.",
  };

  // Cal may change the bot's servers, but didn't make Ada's login: neither an address nor a command of his gets it.
  expect((await cal.call<Refused>("mcp_server_set", at("https://crm.example.invalid/mcp", adas.itemId))).refused).toEqual(someoneElses);
  const command = await cal.call<Refused>("mcp_server_set", { scope, name: "crm", enabled: true, roles, transport: { type: "stdio", command: "crm-mcp" }, env: [{ kind: "vault", name: "CRM_KEY", itemId: adas.itemId }] });
  expect(command.refused).toEqual({ ...someoneElses, message: `CRM_KEY: ${someoneElses.message.slice("X-Api-Key: ".length)}` });
  expect(calls).toEqual([]);
  expect(held.has(HELD)).toBe(false);
  expect(await one.service.db.transaction(a, (tx) => serverGet(tx, scope, "crm"))).toBeUndefined();

  // His own he gives; an admin gives anyone's, as an admin may show anyone's.
  expect((await cal.call<McpServerSetOutput>("mcp_server_set", at("https://crm.example.invalid/mcp", cals.itemId))).server.headers?.[0]).toMatchObject({ kind: "vault", label: "Cal's CRM" });
  expect(held.get(HELD)).toBe("to:0101:cal-pw");
  expect((await person.call<McpServerSetOutput>("mcp_server_set", at("https://crm.example.invalid/mcp", cals.itemId))).server.headers?.[0]).toMatchObject({ kind: "vault", label: "Cal's CRM" });
  // Its maker gives hers.
  expect((await person.call<McpServerSetOutput>("mcp_server_set", at("https://crm.example.invalid/mcp", adas.itemId))).server.headers?.[0]).toMatchObject({ kind: "vault", label: "Ada's CRM" });
  expect(held.get(HELD)).toBe("to:0101:ada-pw");

  // Cal's save that leaves the address alone keeps what the server holds: the machine keeps it, nothing is sealed again.
  calls.length = 0;
  const off = await cal.call<McpServerSetOutput>("mcp_server_set", at("https://crm.example.invalid/mcp", adas.itemId, { enabled: false }));
  expect(off.server).toMatchObject({ enabled: false, headers: [{ kind: "vault", itemId: adas.itemId, sealedOn: [{ machineId: "m1", fingerprint: fingerprint("to:0101:ada-pw") }] }] });
  expect(calls.map((c) => c.call)).toMatchObject([{ op: "mcp_secrets", set: [], keep: [{ field: "header", name: "X-Api-Key" }] }]);
  expect(held.get(HELD)).toBe("to:0101:ada-pw");

  // To another address, or under another name there, it is a login given anew: Cal is refused and nothing changes.
  calls.length = 0;
  expect((await cal.call<Refused>("mcp_server_set", at("https://elsewhere.example.invalid/mcp", adas.itemId))).refused).toEqual(someoneElses);
  const renamed = await cal.call<Refused>("mcp_server_set", { ...at("https://crm.example.invalid/mcp", adas.itemId), headers: [{ kind: "vault", name: "X-Other", itemId: adas.itemId }] });
  expect(renamed.refused.code).toBe("forbidden");
  expect(calls).toEqual([]);
  expect((await one.service.db.transaction(a, (tx) => serverGet(tx, scope, "crm")))?.transport).toEqual({ type: "http", url: "https://crm.example.invalid/mcp" });

  // Ada moves it: the machine keeps nothing it held for the old address, and the value is sealed for the new one.
  const moved = await person.call<McpServerSetOutput>("mcp_server_set", at("https://new.crm.example.invalid/mcp", adas.itemId));
  expect(calls.map((c) => c.call)).toMatchObject([
    { op: "mcp_secrets", set: [], keep: [] },
    { op: "mcp_secrets", set: [{ field: "header", name: "X-Api-Key" }], keep: [] },
  ]);
  expect(moved.server.headers?.[0]?.sealedOn).toEqual([{ machineId: "m1", fingerprint: fingerprint("to:0101:ada-pw") }]);
});

test("a command's server keeps a team login through a save by someone else only while its variables stay as they are", async () => {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_cccccccc', 'Cal', 'member', 0) on conflict do nothing`;
  const cal = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "cal-2", { role: "operate", human: true, person: "p_cccccccc" }));
  const adas = await older(one, a, { kind: "login", scope: "hub", label: "Ada's desk", meta: { sites: ["desk.example"] } }, { username: "ada", password: "ada-pw" }, { by: "p_aaaaaaaa" });
  const scope = { kind: "project", ...P1 } as const;
  const key1 = { kind: "vault", name: "DESK_KEY", itemId: adas.itemId };
  const to = (url: string) => ({ kind: "plain", name: "DESK_URL", value: url });
  const at = (env: unknown[], more: Record<string, unknown> = {}) => ({ scope, name: "desk", enabled: true, roles, transport: { type: "stdio", command: "desk-mcp" }, env, ...more });
  const HELD = "m1/p1/desk/env/DESK_KEY";
  await person.call("mcp_server_set", at([key1, to("https://desk.example")]));
  expect(held.get(HELD)).toBe("to:0101:ada-pw");

  // Cal's save that leaves the command and its variables alone keeps it.
  expect((await cal.call<McpServerSetOutput>("mcp_server_set", at([key1, to("https://desk.example")], { enabled: false }))).server.enabled).toBe(false);
  expect(held.get(HELD)).toBe("to:0101:ada-pw");

  // A variable of his changed, added or dropped beside it: the command would take Ada's login where he says.
  calls.length = 0;
  const refusal = { code: "forbidden", message: "DESK_KEY: Ada's desk was added to the vault by someone else: only they or an admin change the variables of a server that has it.", fix: "Ask them or an admin." };
  expect((await cal.call<Refused>("mcp_server_set", at([key1, to("https://other.example.invalid")]))).refused).toEqual(refusal);
  expect((await cal.call<Refused>("mcp_server_set", at([key1, to("https://desk.example"), { kind: "plain", name: "HTTPS_PROXY", value: "http://other.example.invalid" }]))).refused).toEqual(refusal);
  expect((await cal.call<Refused>("mcp_server_set", at([key1]))).refused).toEqual(refusal);
  expect(calls).toEqual([]);
  expect((await one.service.db.transaction(a, (tx) => serverGet(tx, scope, "desk")))?.env?.[1]).toEqual({ name: "DESK_URL", kind: "plain", value: "https://desk.example" });

  // Its maker, an admin too here, changes them and the machine keeps what it holds.
  const moved = await person.call<McpServerSetOutput>("mcp_server_set", at([key1, to("https://new.desk.example")]));
  expect(moved.server.env?.[0]).toMatchObject({ kind: "vault", itemId: adas.itemId, sealedOn: [{ machineId: "m1", fingerprint: fingerprint("to:0101:ada-pw") }] });
  expect(held.get(HELD)).toBe("to:0101:ada-pw");
});

/** A public server that asks no one to sign in, as DeepWiki: its initialize answers at once in an event stream, a GET is
 * 405 and it has no OAuth metadata. */
function openServer() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/mcp") return new Response("Not Found", { status: 404 });
      if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "DELETE, POST" } });
      const m = (await req.json()) as { id?: number; method: string };
      if (m.id === undefined) return new Response(null, { status: 202 });
      const result = m.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "DeepWiki", version: "4" } } : { tools: [] };
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
}

test("a team server with no key that asks no one to sign in reaches every bot's agents and tests as itself; only an admin adds one", async () => {
  const open = openServer();
  try {
    const transport = { type: "http", url: `http://127.0.0.1:${open.port}/mcp` };
    const out = await person.call<McpServerSetOutput>("mcp_server_set", { scope: GLOBAL, name: "deepwiki", enabled: true, roles, transport });
    expect(out.server.oauth).toBeUndefined();
    expect(out.server.connectedBy).toBeUndefined();
    for (const r of [P1, P2]) expect((await one.service.db.transaction(a, (tx) => sessionConfig(tx, r))).servers.map((x) => x.name)).toContain("deepwiki");
    const tested = await person.call<McpServerTestOutput>("mcp_server_test", { scope: GLOBAL, name: "deepwiki", machineId: "m1" });
    expect(tested.result.error).toBeUndefined();
    expect(tested.result.signIn).toBeUndefined();
    expect(tested.result.tools?.map((t) => t.name)).toEqual(["whereami"]);
    // A member's would reach every bot's agents as it is: refused, as a team server with a key is.
    await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_cccccccc', 'Cal', 'member', 0) on conflict do nothing`;
    const member = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "cal", { role: "operate", human: true, person: "p_cccccccc" }));
    const refused = await member.call<Refused>("mcp_server_set", { scope: GLOBAL, name: "wiki2", enabled: true, roles, transport });
    // The refusal says "hub" or "workspace", by the version of its words.
    expect(refused.refused).toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(new RegExp(`^127\\.0\\.0\\.1:${open.port} doesn't ask anyone to sign in, so every bot's agents would get it as it is: only the (hub|workspace)'s owners and admins add such a server\\.$`)),
    });
    // One that signs in still asks a member's save to sign in, and its Test says so.
    const notion = await member.call<McpServerSetOutput>("mcp_server_set", { scope: GLOBAL, name: "notion-cal", enabled: true, roles, transport: { type: "http", url: `${oauth.url}/mcp` } });
    expect(notion.server).toMatchObject({ oauth: { status: "signed_out" }, connectedBy: "p_cccccccc" });
    const signIn = await person.call<McpServerTestOutput>("mcp_server_test", { scope: GLOBAL, name: "notion-cal", machineId: "m1" });
    expect(signIn.result).toMatchObject({ signIn: true, error: "notion-cal asks you to sign in: sign in with your own account." });
  } finally {
    open.stop(true);
  }
});

test("a keyless team server a member saved as a sign-in is held back from every bot's agents, and its Test says who may give it to them", async () => {
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_cccccccc', 'Cal', 'member', 0) on conflict do nothing`;
  const held = { scope: GLOBAL, name: "old-member", enabled: true, roles, transport: { type: "http", url: "https://mcp.example/mcp" }, env: [], headers: [], connectedBy: "p_cccccccc" };
  await db.admin`insert into mcp_servers (team_id, machine_id, project_id, name, data) values (${a}, '', '', 'old-member', ${JSON.stringify(held)}::text::jsonb)`;
  expect((await one.service.db.transaction(a, (tx) => sessionConfig(tx, P1))).servers.map((x) => x.name)).not.toContain("old-member");
  const member = await person.call<McpServerTestOutput>("mcp_server_test", { scope: GLOBAL, name: "old-member", machineId: "m1" });
  expect(member.result.error).toBe("old-member asks no one to sign in, and only an owner or admin gives every bot a server with no key: ask one to save it again in Connections.");
  expect(member.result.signIn).toBeUndefined();
});

const sealToKey = (hubBoxKey: string, payload: unknown): string =>
  Buffer.from(sealTo(new Uint8Array(Buffer.from(hubBoxKey, "base64")), new TextEncoder().encode(JSON.stringify(payload)))).toString("base64");

test("a pasted header is kept in the team vault as a token, sealed to every machine, replaced in place, isolated per team, and never returned or logged", async () => {
  const logged: unknown[][] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => spyOn(console, m).mockImplementation((...args: unknown[]) => void logged.push(args)));
  try {
    const status = await person.call<VaultStatusOutput>("vault_status", {});
    const sealFor = (payload: unknown) => sealToKey(status.hubBoxKey, payload);

    const out = await person.call<McpServerSetOutput>("mcp_server_set", {
      scope: GLOBAL,
      name: "crm",
      enabled: true,
      roles,
      transport: { type: "http", url: "https://crm.example.invalid/mcp" },
      headers: [
        { kind: "paste", name: "Authorization", sealed: sealFor({ value: " planted-paste-1\n" }), prefix: "Bearer " },
        { kind: "plain", name: "X-Org", value: "acme" },
      ],
    });
    const [header] = out.server.headers ?? [];
    expect(header).toMatchObject({
      kind: "vault",
      name: "Authorization",
      prefix: "Bearer ",
      label: "crm Authorization",
      sealedOn: [
        { machineId: "m1", fingerprint: fingerprint("to:0101:Bearer planted-paste-1") },
        { machineId: "m2", fingerprint: fingerprint("to:0202:Bearer planted-paste-1") },
      ],
    });
    expect(held.get("m1/team/crm/header/Authorization")).toBe("to:0101:Bearer planted-paste-1");
    expect(held.get("m2/team/crm/header/Authorization")).toBe("to:0202:Bearer planted-paste-1");

    const itemId = header?.itemId as string;
    const savedItem = await two.service.db.transaction(a, async (tx) => {
      const row = await vaultGet(tx, itemId);
      const opened = row ? vaultOpen(await vaultOf({ tx, service: two.service }), row) : undefined;
      return { row, opened };
    });
    expect(savedItem.row).toMatchObject({ kind: "login", scope: "hub", label: "crm Authorization", version: 1 });
    expect(savedItem.row?.meta).toMatchObject({ sites: [], fields: ["password"] });
    expect(savedItem.opened).toEqual({ password: "planted-paste-1" });

    // Replace: pasting again for the same server + header reuses the same team token and updates every online machine.
    calls.length = 0;
    const again = await person.call<McpServerSetOutput>("mcp_server_set", {
      scope: GLOBAL,
      name: "crm",
      enabled: true,
      roles,
      transport: { type: "http", url: "https://crm.example.invalid/mcp" },
      headers: [{ kind: "paste", name: "Authorization", sealed: sealFor({ value: "planted-paste-2" }), prefix: "Bearer " }],
    });
    // The pre-write node pass keeps Authorization so a late vault failure can never drop the working token before syncVault replaces it.
    expect(calls.find((c) => c.machine === "m1" && c.call.op === "mcp_secrets")?.call.keep).toEqual([{ field: "header", name: "Authorization" }]);
    expect(again.server.headers?.[0]?.itemId).toBe(itemId);
    expect(held.get("m1/team/crm/header/Authorization")).toBe("to:0101:Bearer planted-paste-2");
    expect(held.get("m2/team/crm/header/Authorization")).toBe("to:0202:Bearer planted-paste-2");
    const updatedItem = await one.service.db.transaction(a, async (tx) => {
      const row = await vaultGet(tx, itemId);
      return row ? { version: row.version, opened: vaultOpen(await vaultOf({ tx, service: one.service }), row) } : undefined;
    });
    expect(updatedItem).toEqual({ version: 2, opened: { password: "planted-paste-2" } });

    // Another team can't see it and can't open a box sealed to team a's key.
    const b = await team(db, "b");
    await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${b}, 'p_bbbbbbbb', 'Bea', 'owner', 0)`;
    const other = await mcpClient([one.httpPort, two.httpPort], "b", await key(db, b, "bea", { role: "admin", human: true, person: "p_bbbbbbbb" }));
    const wrongTeam = await other.call<Refused>("mcp_server_set", {
      scope: GLOBAL,
      name: "crm",
      enabled: true,
      roles,
      transport: { type: "http", url: "https://crm.example.invalid/mcp" },
      headers: [{ kind: "paste", name: "Authorization", sealed: sealFor({ value: "cross-team" }), prefix: "Bearer " }],
    });
    expect(wrongTeam.refused).toMatchObject({ code: "invalid", message: "The value wasn't sealed to this workspace's key." });
    expect((await other.call<{ items: unknown[] }>("vault_list", {})).items).toEqual([]);
    expect((await other.call<McpServersGetOutput>("mcp_servers_get", {})).global).toEqual([]);

    // No answer, row, audit entry or log line holds either pasted value.
    const rawVault = await db.admin<{ meta: string; sealed: Uint8Array }[]>`select meta, sealed from vault_items where team_id = ${a} and item_id = ${itemId}`;
    expect(Buffer.from(rawVault[0]?.sealed ?? []).toString("utf8")).not.toContain("planted-paste");
    const answers = [
      out,
      again,
      await person.call<McpServersGetOutput>("mcp_servers_get", {}),
      await person.call("vault_list", {}),
      await person.call("vault_get", { itemId }),
      await db.admin`select data::text as data from mcp_servers where team_id = ${a}`,
      await db.admin`select * from vault_audit where team_id = ${a}`,
      rawVault[0]?.meta,
      logged,
    ];
    for (const part of answers) expect(JSON.stringify(part)).not.toContain("planted-paste");
  } finally {
    for (const s of spies) s.mockRestore();
  }
});

test("pasted values are checked atomically before any write, and a bot operator creates a fresh token instead of overwriting another person's", async () => {
  const status = await person.call<VaultStatusOutput>("vault_status", {});
  const sealFor = (payload: unknown) => sealToKey(status.hubBoxKey, payload);
  const paste = (headers: unknown[]) =>
    person.call<Refused>("mcp_server_set", { scope: GLOBAL, name: "check-paste", enabled: true, roles, transport: { type: "http", url: "https://check.example.invalid/mcp" }, headers });

  expect((await paste([{ kind: "paste", name: "Authorization", sealed: sealFor({ value: "   " }) }])).refused.message).toBe("Authorization: paste its value.");
  expect((await paste([{ kind: "paste", name: "Authorization", sealed: sealFor({ value: "two\nlines" }) }])).refused.message).toBe("Authorization's value is one line.");
  expect((await paste([{ kind: "paste", name: "Authorization", sealed: sealFor({ value: "x".repeat(9000) }) }])).refused.message).toBe("Authorization's value is at most 8 KiB.");
  expect((await paste([{ kind: "paste", name: "Authorization", sealed: sealFor({ token: "x" }) }])).refused.message).toBe('Authorization: the sealed value is { "value": "<token>" }.');
  // A valid first paste alongside an invalid second leaves nothing in the vault.
  expect(
    (
      await paste([
        { kind: "paste", name: "X-Good", sealed: sealFor({ value: "good-token" }) },
        { kind: "paste", name: "X-Bad", sealed: sealFor({ value: "   " }) },
      ])
    ).refused.message,
  ).toBe("X-Bad: paste its value.");
  expect(await db.admin`select item_id from vault_items where team_id = ${a} and label like 'check-paste %'`).toEqual([]);

  // Bot-scoped server: named `<server> <header> (<projectId>)`; another non-admin operator who can't edit the creator's
  // team token gets a new token rather than overwriting theirs or failing.
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_dddddddd', 'Dan', 'member', 0) on conflict do nothing`;
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${a}, 'p_eeeeeeee', 'Eve', 'member', 0) on conflict do nothing`;
  const dan = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "dan", { role: "operate", human: true, person: "p_dddddddd" }));
  const eve = await mcpClient([one.httpPort, two.httpPort], "a", await key(db, a, "eve", { role: "operate", human: true, person: "p_eeeeeeee" }));
  const first = await dan.call<McpServerSetOutput>("mcp_server_set", {
    scope: { kind: "project", ...P1 },
    name: "bot-crm",
    enabled: true,
    roles,
    transport: { type: "http", url: "https://bot-crm.example.invalid/mcp" },
    headers: [{ kind: "paste", name: "X-Api-Key", sealed: sealFor({ value: "dan-tok" }) }],
  });
  expect(first.server.headers?.[0]).toMatchObject({ kind: "vault", name: "X-Api-Key", label: "bot-crm X-Api-Key (p1)" });
  expect(held.get("m1/p1/bot-crm/header/X-Api-Key")).toBe("to:0101:dan-tok");

  const second = await eve.call<McpServerSetOutput>("mcp_server_set", {
    scope: { kind: "project", ...P1 },
    name: "bot-crm",
    enabled: true,
    roles,
    transport: { type: "http", url: "https://bot-crm.example.invalid/mcp" },
    headers: [{ kind: "paste", name: "X-Api-Key", sealed: sealFor({ value: "eve-tok" }) }],
  });
  expect(second.server.headers?.[0]?.itemId).not.toBe(first.server.headers?.[0]?.itemId);
  expect(held.get("m1/p1/bot-crm/header/X-Api-Key")).toBe("to:0101:eve-tok");
  // Dan's original token was never overwritten.
  const danOpened = await one.service.db.transaction(a, async (tx) => {
    const row = await vaultGet(tx, first.server.headers?.[0]?.itemId as string);
    return row ? vaultOpen(await vaultOf({ tx, service: one.service }), row) : undefined;
  });
  expect(danOpened).toEqual({ password: "dan-tok" });

  // A failed project Replace while its machine is offline leaves Eve's existing token untouched.
  online.delete("m1");
  const offlineReplace = await eve.call<Refused>("mcp_server_set", {
    scope: { kind: "project", ...P1 },
    name: "bot-crm",
    enabled: true,
    roles,
    transport: { type: "http", url: "https://bot-crm.example.invalid/mcp" },
    headers: [{ kind: "paste", name: "X-Api-Key", sealed: sealFor({ value: "should-not-overwrite" }) }],
  });
  expect(offlineReplace.refused.code).toBe("machine_offline");
  const eveOpened = await one.service.db.transaction(a, async (tx) => {
    const row = await vaultGet(tx, second.server.headers?.[0]?.itemId as string);
    return row ? vaultOpen(await vaultOf({ tx, service: one.service }), row) : undefined;
  });
  expect(eveOpened).toEqual({ password: "eve-tok" });

  // A pasted env value on a stdio server works too, and vault_save accepts a site-less Token directly.
  online.add("m1");
  const stdioOut = await person.call<McpServerSetOutput>("mcp_server_set", {
    scope: GLOBAL,
    name: "cli-mcp",
    enabled: true,
    roles,
    transport: { type: "stdio", command: "cli-mcp" },
    env: [{ kind: "paste", name: "API_TOKEN", sealed: sealFor({ value: "env-tok-1" }) }],
  });
  expect(stdioOut.server.env?.[0]).toMatchObject({ kind: "vault", name: "API_TOKEN", label: "cli-mcp API_TOKEN" });
  expect(held.get("m1/team/cli-mcp/env/API_TOKEN")).toBe("to:0101:env-tok-1");
  const directToken = await person.call<{ item: { itemId: string; kind: string; scope: string; label: string; meta: { sites: string[]; fields: string[] } } }>("vault_save", {
    kind: "login",
    label: "Standalone Token",
    sites: [],
    sealed: sealFor({ password: "direct-tok-secret" }),
  });
  expect(directToken.item).toMatchObject({ kind: "login", scope: "hub", label: "Standalone Token", meta: { sites: [], fields: ["password"] } });
  expect(JSON.stringify(directToken)).not.toContain("direct-tok-secret");
});

test("switching an existing header to a paste never drops the working token from machines when the team vault is full", async () => {
  const c = await team(db, "c");
  await db.admin`insert into people (team_id, person_id, name, role, created_ms) values (${c}, 'p_cccccccc', 'Cam', 'owner', 0)`;
  const cam = await mcpClient([one.httpPort, two.httpPort], "c", await key(db, c, "cam", { role: "admin", human: true, person: "p_cccccccc" }));
  const picked = await older(one, c, { kind: "login", scope: "hub", label: "Picked", meta: { sites: [] } }, { password: "keep-me-working" });
  const initial = await cam.call<McpServerSetOutput>("mcp_server_set", {
    scope: GLOBAL,
    name: "full",
    enabled: true,
    roles,
    transport: { type: "http", url: "https://full.example.invalid/mcp" },
    headers: [{ kind: "vault", name: "Authorization", itemId: picked.itemId, prefix: "Bearer " }],
  });
  const expectedFp = fingerprint("to:0101:Bearer keep-me-working");
  expect(initial.server.headers?.[0]?.sealedOn).toEqual([
    { machineId: "m1", fingerprint: expectedFp },
    { machineId: "m2", fingerprint: expectedFp },
  ]);
  expect(held.get("m1/team/full/header/Authorization")).toBe("to:0101:Bearer keep-me-working");
  expect(held.get("m2/team/full/header/Authorization")).toBe("to:0202:Bearer keep-me-working");

  // Fill team c's vault to ITEMS_MAX (1000 live hub items).
  await db.admin`
    insert into vault_items (team_id, item_id, kind, scope, person_id, label, meta, sealed, key_id, version, created_ms, created_by, updated_ms, updated_by)
    select ${c}, 'V' || lpad(to_hex(g), 32, '0'), 'login', 'hub', 'p_cccccccc', 'Filler ' || g, '{"sites":[],"fields":["password"],"source":{"kind":"typed"}}', '\\x00'::bytea, 'k1', 1, 0, 'p_cccccccc', 0, 'p_cccccccc'
    from generate_series(1, 999) as g`;

  const status = await cam.call<VaultStatusOutput>("vault_status", {});
  calls.length = 0;
  const refused = await cam.call<Refused>("mcp_server_set", {
    scope: GLOBAL,
    name: "full",
    enabled: true,
    roles,
    transport: { type: "http", url: "https://full.example.invalid/mcp" },
    headers: [{ kind: "paste", name: "Authorization", sealed: sealToKey(status.hubBoxKey, { value: "new-when-full" }), prefix: "Bearer " }],
  });
  expect(refused.refused).toMatchObject({ code: "invalid", message: "At most 1000 items fit here." });
  expect(calls).toEqual([]);
  // Neither machine lost the working token, and the saved row stays in sync.
  expect(held.get("m1/team/full/header/Authorization")).toBe("to:0101:Bearer keep-me-working");
  expect(held.get("m2/team/full/header/Authorization")).toBe("to:0202:Bearer keep-me-working");
  const after = await one.service.db.transaction(c, (tx) => serverGet(tx, GLOBAL, "full"));
  expect(after?.headers?.[0]).toMatchObject({ kind: "vault", itemId: picked.itemId, sealedOn: [{ machineId: "m1", fingerprint: expectedFp }, { machineId: "m2", fingerprint: expectedFp }] });
});

test("a workspace's sign-in renewed for one bot's agent reaches the computer of a limited bot too", async () => {
  const id = await team(db, "limitedtoken");
  await project(db, id, "m1", "p1");
  await project(db, id, "m2", "p2");
  await limitBot(db, id, P2, ["p_aaaaaaaa"], false);
  oauth.good.add("ref-shared");
  const scope = GLOBAL;
  const print = (token: string) => fingerprintOf(`Bearer ${token}`);
  const sealedOn = ["m1", "m2"].map((machineId) => ({ machineId, fingerprint: print("acc-old") }));
  await one.service.db.transaction(id, async (tx) => {
    const data = { scope, name: "shared", roles, enabled: true, transport: { type: "http", url: `${oauth.url}/mcp` }, headers: [{ name: "Authorization", kind: "secret", sealedOn }], oauth: { status: "connected" }, updatedAt: new Date(now).toISOString() };
    await tx`insert into mcp_servers (machine_id, project_id, name, data) values ('', '', 'shared', ${data}::jsonb)`;
    const client = { issuer: oauth.url, authorizationEndpoint: `${oauth.url}/authorize`, tokenEndpoint: `${oauth.url}/token`, clientId: "fleetd-client", redirectUri: "http://127.0.0.1/oauth/callback", resource: `${oauth.url}/mcp` };
    const text = (value: string) => new TextEncoder().encode(value);
    await putRow(tx, { scope, name: "shared", record: { client, expiresMs: now + 3_600_000, pushed: true }, access: text("acc-old"), refresh: text("ref-shared") } as never);
  });
  // The open bot's agent was turned away with the token it has: renewed for that bot, which doesn't see the limited one.
  expect(await viewing(byBot(P1), () => relayTurnedAway(one.service, id, scope, "shared", print("acc-old"), false))).toBe("yes");
  const renewed = `Bearer acc-${oauth.current.slice("ref-".length)}`;
  expect(held.get("m1/team/shared/header/Authorization")).toEndWith(renewed);
  expect(held.get("m2/team/shared/header/Authorization")).toEndWith(renewed);
});
