// Connections' custom MCP servers on the hub (W807): which bots a team server reaches, headers from vault items
// (sealed to the machines by the hub, again when the item changes, taken back when it goes), a pasted value kept in
// the team vault as a token and never handed back, a sign-in found when a
// URL is saved, and a Test that says it reached a tailnet server through Tailscale. A fake node and a stand-in OAuth
// service on 127.0.0.1; nothing leaves this machine.
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { NodePort } from "../src/hub/link/node_port.ts";
import { mcpServers } from "../src/hub/mcp_servers/index.ts";
import { syncAllVault } from "../src/hub/mcp_servers/vault_sync.ts";
import { pastedLabel, vaultProblem, vaultValue } from "../src/hub/mcp_servers/vault_values.ts";
import { asked as markErasing } from "../src/hub/project_lead/erase.ts";
import { setArchived } from "../src/hub/project_lead/store.ts";
import { vault } from "../src/hub/vault/index.ts";
import type { McpServer, McpTestResult } from "../src/shared/contracts.ts";
import { M, OTHER, PROJECT, type VaultHub, vaultHub } from "./vault-kit.ts";

let k: VaultHub;
/** The fake node's MCP secrets, by `server/field/name`, as it opened them. */
let held: Map<string, string>;
let calls: Record<string, unknown>[];
let testAnswer: McpTestResult;

beforeEach(() => {
  k = vaultHub();
  held = new Map();
  calls = [];
  testAnswer = { tools: [{ name: "echo" }] };
  const port = k.hub.peek<NodePort>("node_port")!;
  const before = port.call.bind(port);
  port.call = async (m, operation, call, waitMs) => {
    if (call.op === "mcp_secrets") {
      calls.push(call);
      const server = String(call.server);
      const set = call.set as { field: string; name: string; sealed: string }[];
      const keep = new Set((call.keep as { field: string; name: string }[]).map((x) => `${server}/${x.field}/${x.name}`));
      for (const key of [...held.keys()]) if (key.startsWith(`${server}/`) && !keep.has(key)) held.delete(key);
      for (const s of set) held.set(`${server}/${s.field}/${s.name}`, k.open(s.sealed));
      const fp = (v: string) => new Bun.CryptoHasher("sha256").update(v).digest("hex").slice(0, 8);
      const secrets = [...held.entries()].filter(([key]) => key.startsWith(`${server}/`)).map(([key, v]) => {
        const [, field, name] = key.split("/");
        return { field, name, fingerprint: fp(v) };
      });
      return { kind: "mcp_secrets", secrets };
    }
    if (call.op === "mcp_test") {
      calls.push(call);
      return { kind: "mcp_tested", ...testAnswer };
    }
    return before(m, operation, call, waitMs);
  };
  k.node.caps.add("mcp_servers");
});
afterEach(() => k.done());

const roles = { lead: true, writers: true, reviewers: true };
const team = { kind: "global" } as const;
const set = (input: Record<string, unknown>) => k.call<{ server: McpServer }>(k.ownerDevice, "mcp_server_set", { enabled: true, roles, env: [], headers: [], ...input });
const save = (input: Record<string, unknown>) => k.call<{ item: { itemId: string } }>(k.ownerDevice, "vault_save", input).then((o) => o.item.itemId);
const names = (r = PROJECT) => mcpServers(k.hub).sessionConfig(r).servers.map((s) => s.name);

test("a team server reaches the bots it names, every bot with no list, and none with an empty one", async () => {
  await set({ scope: team, name: "crm", transport: { type: "stdio", command: "crm-mcp" }, projects: [PROJECT] });
  expect(names(PROJECT)).toEqual(["crm"]);
  expect(names(OTHER)).toEqual([]);
  expect(Object.keys(mcpServers(k.hub).leadSet(OTHER).servers)).toEqual([]);
  expect((await k.call<{ global: McpServer[] }>(k.ownerDevice, "mcp_servers_get", {})).global[0]!.projects).toEqual([PROJECT]);
  await set({ scope: team, name: "crm", transport: { type: "stdio", command: "crm-mcp" } });
  expect([names(PROJECT), names(OTHER)]).toEqual([["crm"], ["crm"]]);
  await set({ scope: team, name: "crm", transport: { type: "stdio", command: "crm-mcp" }, projects: [] });
  expect([names(PROJECT), names(OTHER)]).toEqual([[], []]);
});

test("a header from a team login is sealed to the machine by the hub, again when it changes, and taken back when it goes", async () => {
  const id = await save({ kind: "login", label: "CRM key", sites: ["crm.example"], sealed: k.sealToHub({ username: "ada", password: "planted-crm-1" }) });
  const out = await set({
    scope: team,
    name: "crm",
    transport: { type: "http", url: "http://127.0.0.1:9/mcp" },
    headers: [{ kind: "vault", name: "Authorization", itemId: id, prefix: "Bearer " }],
  });
  expect(held.get("crm/header/Authorization")).toBe("Bearer planted-crm-1");
  // The machine holds it now: no warning that it doesn't.
  expect((out as { missingOn?: string[] }).missingOn).toBeUndefined();
  expect((out as unknown as { next: string }).next).not.toContain("aren't on");
  const row = mcpServers(k.hub).get(team, "crm")!;
  expect(row.headers).toEqual([
    { name: "Authorization", kind: "vault", itemId: id, prefix: "Bearer ", label: "CRM key", sealedOn: [{ machineId: M, fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) }] },
  ]);
  // Nothing of the value in what the hub keeps or answers.
  expect(JSON.stringify(k.hub.db.all("SELECT data FROM mcp_servers"))).not.toContain("planted-crm-1");
  expect(JSON.stringify(out)).not.toContain("planted-crm-1");
  // Sessions get it as a secret by name, and the use is in the vault's audit.
  expect(mcpServers(k.hub).sessionConfig(PROJECT).servers[0]!.headers).toEqual([{ kind: "secret", name: "Authorization" }]);
  const audit = k.hub.db.all<{ action: string; data: string }>("SELECT action, data FROM vault_audit WHERE item_id = ?", [id]);
  expect(audit.filter((a) => a.action === "deliver").map((a) => JSON.parse(a.data))).toEqual([expect.objectContaining({ via: "mcp", names: ["crm"], label: "CRM key" })]);

  // A changed password reaches the node at the next sync; nothing is sent when nothing changed.
  await k.call(k.ownerDevice, "vault_save", { itemId: id, sealed: k.sealToHub({ username: "ada", password: "planted-crm-2" }) });
  await syncAllVault(k.hub);
  expect(held.get("crm/header/Authorization")).toBe("Bearer planted-crm-2");
  const sent = calls.length;
  await syncAllVault(k.hub);
  expect(calls.length).toBe(sent);

  // A deleted item: the node forgets the value, the row says why, and agents go without the server.
  await k.call(k.ownerDevice, "vault_delete", { itemId: id });
  await syncAllVault(k.hub);
  expect(held.has("crm/header/Authorization")).toBe(false);
  expect(mcpServers(k.hub).get(team, "crm")!.headers![0]).toMatchObject({ kind: "vault", problem: "Its vault item was deleted: pick another." });
  expect(names(PROJECT)).toEqual([]);
  // Its Test says why, not which secret is missing.
  const tested = await k.call<{ result: McpTestResult }>(k.ownerDevice, "mcp_server_test", { scope: team, name: "crm", machineId: M });
  expect(tested.result.error).toBe("Authorization: Its vault item was deleted: pick another.");
});

test("a team server takes only team logins; a bot's own server its own variables too", async () => {
  const variable = await save({ kind: "env", scope: "project", ...PROJECT, envName: "CRM_TOKEN", sealed: k.sealToHub({ value: "planted-var" }) });
  await expect(
    set({ scope: team, name: "crm", transport: { type: "stdio", command: "crm-mcp" }, env: [{ kind: "vault", name: "CRM_TOKEN", itemId: variable }] }),
  ).rejects.toMatchObject({ message: expect.stringContaining("this server is for every bot: pick a team login") });
  const scope = { kind: "project", ...PROJECT } as const;
  await set({ scope, name: "crm", transport: { type: "stdio", command: "crm-mcp" }, env: [{ kind: "vault", name: "CRM_TOKEN", itemId: variable }] });
  expect(held.get("crm/env/CRM_TOKEN")).toBe("planted-var");
  const other = { kind: "project", ...OTHER } as const;
  await expect(set({ scope: other, name: "crm", transport: { type: "stdio", command: "crm-mcp" }, env: [{ kind: "vault", name: "CRM_TOKEN", itemId: variable }] })).rejects.toMatchObject({
    message: expect.stringContaining("another bot's variable"),
  });
  // The pure rules the cloud shares.
  expect(vaultProblem(team, undefined)).toBe("Its vault item was deleted: pick another.");
  expect(vaultValue("login", { password: "p" }, undefined, "Bearer ")).toBe("Bearer p");
  expect(vaultValue("env", { value: "v" })).toBe("v");
  expect(vaultValue("login", { username: "only" })).toBeUndefined();
});

test("a pasted header is kept in the team vault as a token, sealed to the machine, replaced in place, and never handed back", async () => {
  const logged: unknown[][] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a)));
  try {
    const out = await set({
      scope: team,
      name: "crm",
      transport: { type: "http", url: "http://127.0.0.1:9/mcp" },
      headers: [
        { kind: "paste", name: "Authorization", sealed: k.sealToHub({ value: " planted-paste-1\n" }), prefix: "Bearer " },
        { kind: "plain", name: "X-Org", value: "acme" },
      ],
    });
    // The machine got it with its prefix, and the server holds it as a vault value, as if the item had been picked.
    expect(held.get("crm/header/Authorization")).toBe("Bearer planted-paste-1");
    const [header] = out.server.headers!;
    expect(header).toMatchObject({ kind: "vault", name: "Authorization", prefix: "Bearer ", label: "crm Authorization" });
    const item = vault(k.hub).store.get(header!.itemId!)!;
    expect(item).toMatchObject({ kind: "login", scope: "hub", label: "crm Authorization" });
    expect(item.meta).toMatchObject({ sites: [], fields: ["password"] });
    expect(vault(k.hub).store.open(item)).toEqual({ password: "planted-paste-1" });

    // Pasted again (Replace): the same token takes the new value, and the machine gets it.
    const again = await set({
      scope: team,
      name: "crm",
      transport: { type: "http", url: "http://127.0.0.1:9/mcp" },
      headers: [{ kind: "paste", name: "Authorization", sealed: k.sealToHub({ value: "planted-paste-2" }), prefix: "Bearer " }],
    });
    expect(again.server.headers![0]!.itemId).toBe(header!.itemId);
    expect(vault(k.hub).store.open(vault(k.hub).store.get(header!.itemId!)!)).toEqual({ password: "planted-paste-2" });
    expect(held.get("crm/header/Authorization")).toBe("Bearer planted-paste-2");

    // No answer, row, list, audit row or log line holds either value.
    const answers = [
      out,
      again,
      await k.call(k.ownerDevice, "mcp_servers_get", {}),
      await k.call(k.ownerDevice, "vault_list", {}),
      await k.call(k.ownerDevice, "vault_get", { itemId: header!.itemId }),
      k.hub.db.all("SELECT data FROM mcp_servers"),
      k.hub.db.all("SELECT * FROM vault_audit"),
      logged,
    ];
    for (const a of answers) expect(JSON.stringify(a)).not.toContain("planted-paste");
  } finally {
    for (const s of spies) s.mockRestore();
  }
});

test("a pasted value is checked before it is kept, and named after its server and header", async () => {
  const paste = (value: string, sealed = k.sealToHub({ value })) =>
    set({ scope: team, name: "crm", transport: { type: "http", url: "http://127.0.0.1:9/mcp" }, headers: [{ kind: "paste", name: "Authorization", sealed }] });
  await expect(paste("  ")).rejects.toMatchObject({ message: "Authorization: paste its value." });
  await expect(paste("two\nlines")).rejects.toMatchObject({ message: "Authorization's value is one line." });
  await expect(paste("x".repeat(9000))).rejects.toMatchObject({ message: "Authorization's value is at most 8 KiB." });
  await expect(paste("x", k.sealToHub({ token: "x" }))).rejects.toMatchObject({ message: 'Authorization: the sealed value is { "value": "<token>" }.' });
  // Refused before anything was kept.
  expect(vault(k.hub).store.select("kind = 'login'", [])).toEqual([]);
  expect(pastedLabel({ kind: "project", ...PROJECT }, "crm", "X-Api-Key")).toBe(`crm X-Api-Key (${PROJECT.projectId})`);
  expect(pastedLabel(team, "a".repeat(64), "B".repeat(128))).toHaveLength(120);
});

test("syncAllVault seals each server's own vault item without mixing cached values", async () => {
  const first = await save({ kind: "login", label: "First", sites: [], sealed: k.sealToHub({ password: "secret-one" }) });
  const second = await save({ kind: "login", label: "Second", sites: [], sealed: k.sealToHub({ password: "secret-two" }) });
  await set({ scope: team, name: "svc-one", transport: { type: "http", url: "http://127.0.0.1:9/one" }, headers: [{ kind: "vault", name: "Authorization", itemId: first, prefix: "Bearer " }] });
  await set({ scope: team, name: "svc-two", transport: { type: "http", url: "http://127.0.0.1:9/two" }, headers: [{ kind: "vault", name: "Authorization", itemId: second, prefix: "Bearer " }] });
  // Rotate both items and run syncAllVault in one pass: each server must receive its own rotated secret.
  await k.call(k.ownerDevice, "vault_save", { itemId: first, sealed: k.sealToHub({ password: "rotated-one" }) });
  await k.call(k.ownerDevice, "vault_save", { itemId: second, sealed: k.sealToHub({ password: "rotated-two" }) });
  await syncAllVault(k.hub);
  expect(held.get("svc-one/header/Authorization")).toBe("Bearer rotated-one");
  expect(held.get("svc-two/header/Authorization")).toBe("Bearer rotated-two");
});

test("mcp_servers_get with allProjects batches readable unarchived bots and rejects project + allProjects", async () => {
  await set({ scope: team, name: "team-crm", transport: { type: "stdio", command: "crm-mcp" } });
  await set({ scope: { kind: "project", ...PROJECT }, name: "bot-a", transport: { type: "stdio", command: "a-mcp" } });
  await set({ scope: { kind: "project", ...OTHER }, name: "bot-b", transport: { type: "stdio", command: "b-mcp" } });

  const all = await k.call<{ global: McpServer[]; project: McpServer[]; projects?: McpServer[] }>(k.ownerDevice, "mcp_servers_get", { allProjects: true });
  expect(all.global.map((s) => s.name)).toEqual(["team-crm"]);
  expect(all.project).toEqual([]);
  expect(all.projects?.map((s) => s.name)).toEqual(["bot-a", "bot-b"]);

  // Archiving a bot omits its servers from allProjects.
  setArchived(k.hub.db.conn, OTHER, k.hub.clock.now());
  const afterArchive = await k.call<{ projects?: McpServer[] }>(k.ownerDevice, "mcp_servers_get", { allProjects: true });
  expect(afterArchive.projects?.map((s) => s.name)).toEqual(["bot-a"]);

  // A caller without read grant on the machine sees no servers for that machine's bots.
  const otherMachineKey = k.device([{ role: "read", machines: ["other-machine"] }], k.member.personId, "other-only");
  const scoped = await k.call<{ projects?: McpServer[] }>(otherMachineKey, "mcp_servers_get", { allProjects: true });
  expect(scoped.projects).toEqual([]);

  // A bot being deleted (project_erases) leaves allProjects immediately, matching projectsShown().
  markErasing(k.hub, PROJECT);
  const afterErase = await k.call<{ projects?: McpServer[] }>(k.ownerDevice, "mcp_servers_get", { allProjects: true });
  expect(afterErase.projects).toEqual([]);

  // Passing both project and allProjects is rejected.
  await expect(k.call(k.ownerDevice, "mcp_servers_get", { project: PROJECT, allProjects: true })).rejects.toMatchObject({ code: "invalid" });
});

/** A stand-in service that asks for a sign-in as MCP's authorization spec has it. */
function signsIn() {
  let base = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/mcp") return new Response("", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` } });
      if (path === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${base}/mcp`, authorization_servers: [`${base}/as`] });
      if (path === "/.well-known/oauth-authorization-server/as") {
        return Response.json({ issuer: `${base}/as`, authorization_endpoint: `${base}/as/authorize`, token_endpoint: `${base}/as/token`, registration_endpoint: `${base}/as/register`, code_challenge_methods_supported: ["S256"] });
      }
      return new Response("no", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  return { server, base };
}
const oauthService = signsIn();
afterAll(() => oauthService.server.stop(true));

