// Agents run on the team's own computers, directly, or on fleetd's cloud (D594): a self-hosted hub upgrades with its
// own sandbox keys, its Tailscale gateway's state and its hosted sandboxes' node gone, and nothing on disk deleted. A
// bot that had picked a Local VM or a hosted sandbox runs on its machine and says so once in its chat; a bot that lived
// in the hosted sandboxes keeps its files where they were, its chat says where once, and a message to it is answered at
// once with the same reason, never silence. The `hosted` id stays reserved.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS } from "../src/gen/migrations.ts";
import { Hub } from "../src/hub/api/hub.ts";
import { Registry } from "../src/hub/api/registry.ts";
import { registerAll } from "../src/hub/serve/areas.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { migrate } from "../src/hub/store/migrations.ts";
import { createEnrollToken } from "../src/cli/store.ts";
import { sha256 } from "../src/hub/auth/index.ts";
import { tempHome } from "./helpers.ts";
import { caller, TestClock, testHub } from "./screens_helpers.ts";

const admin = caller("admin", { kind: "human", name: "ana" });
const KEY = "a".repeat(43);
const tables = (conn: Database) => conn.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
const message = (out: unknown) => {
  const o = out as { error?: { kind: string; error: { message: string; fix?: string } } };
  return o.error?.kind === "tool" ? o.error.error : undefined;
};

/** A hub as main left it before the removal: three bots on devbox (a Local VM pick, a boat.dev pick, none), one in the
 * hosted sandboxes with its checkout under `<home>/runner`, a sandbox key, the Tailscale gateway's state. */
function upgraded() {
  const home = tempHome();
  const before = new Database(join(home.dir, "hub.sqlite"), { create: true, strict: true });
  const at = MIGRATIONS.findIndex((m) => m.name.endsWith("_own_machines_only"));
  expect(at).toBeGreaterThan(0);
  migrate(before, MIGRATIONS.slice(0, at));
  const files = join(home.dir, "runner", "projects", "notes");
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, "unpushed.md"), "work nobody pushed\n");
  const project = (m: string, p: string, root: string) =>
    before.run("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', '', ?)", [m, p, JSON.stringify({ machineId: m, projectId: p, title: p, workspaceRoot: root })]);
  before.run("INSERT INTO machines (machine_id, data) VALUES ('devbox', ?)", [JSON.stringify({ machineId: "devbox", name: "devbox", nodeVersion: "1.0.0", status: "online", lastSeenAt: new Date(0).toISOString() })]);
  before.run("INSERT INTO machines (machine_id, data) VALUES ('hosted', ?)", [JSON.stringify({ machineId: "hosted", name: "Hosted sandboxes", runner: true, nodeVersion: "1.0.0", status: "online", lastSeenAt: new Date(0).toISOString() })]);
  before.run("INSERT INTO node_keys (machine_id, pub_key) VALUES ('hosted', ?)", [KEY]);
  project("devbox", "shop", "/work/shop");
  project("devbox", "api", "/work/api");
  project("devbox", "plain", "/work/plain");
  project("hosted", "notes", files);
  before.run("INSERT INTO project_settings (machine_id, project_id, computer) VALUES ('devbox', 'shop', '{\"kind\":\"vm\",\"cpu\":2,\"memGb\":4}')");
  before.run("INSERT INTO project_settings (machine_id, project_id, computer) VALUES ('devbox', 'api', '{\"kind\":\"boat\",\"cpu\":4,\"memGb\":8}')");
  before.run("INSERT INTO sandbox_providers (provider, sealed, max_agents) VALUES ('boat', x'0102', 5)");
  before.run("INSERT INTO tailnet_gateway (id, sealed) VALUES (1, x'0304')");
  before.close();
  const db = HubDb.open(home.dir);
  const hub = new Hub({ home: home.dir, listen: { host: "127.0.0.1", port: 0 } }, db, new TestClock());
  const tools = new Registry();
  registerAll(tools);
  return { home: home.dir, db, hub, tools, files, done: () => (hub.shutdown.abort(), db.conn.close(), home.done()) };
}

test("a workspace upgrades with its sandbox keys, Tailscale state and hosted node gone, its bots and their files kept", () => {
  const t = upgraded();
  try {
    expect(t.db.drift).toEqual([]);
    for (const gone of ["sandbox_providers", "sandbox_settings", "providers_removed", "tailnet_gateway"]) expect(tables(t.db.conn)).not.toContain(gone);
    expect(t.db.conn.query("SELECT name FROM pragma_table_info('project_settings') WHERE name = 'computer'").get()).toBeNull();
    expect(t.db.conn.query("SELECT machine_id FROM machines").all()).toEqual([{ machine_id: "devbox" }]);
    expect(t.db.conn.query("SELECT machine_id FROM node_keys WHERE machine_id = 'hosted'").all()).toEqual([]);
    // Every bot stays, the hosted sandboxes' one too, and nothing of its files went.
    expect(t.db.conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM projects").get()!.n).toBe(4);
    expect(readFileSync(join(t.files, "unpushed.md"), "utf8")).toBe("work nobody pushed\n");
  } finally {
    t.done();
  }
}, 30_000);

test("hosted stays reserved: no code is made for it and no computer joins as it, an old code included", async () => {
  const t = testHub();
  const out = await t.tools.call(t.hub, admin, "machine_join", { machineId: "hosted", rejoin: true });
  expect(message(out)?.message).toBe('"hosted" was the workspace\'s hosted sandboxes, which fleetd no longer runs: nothing joins as it.');
  expect(() => t.hub.auth.nodes.createEnrollToken("hosted", "test")).toThrow("nothing joins as it");
  expect(() => createEnrollToken(t.hub.db, "hosted")).toThrow("nothing joins as it");
  const old = "fle_oldhostedcode";
  t.hub.db.conn.query("INSERT INTO enroll_tokens (hash, machine_id, expires_ms) VALUES (?, ?, ?)").run(sha256(old), "hosted", t.clock.now() + 60_000);
  expect(() => t.hub.auth.nodes.enrollNode(old, "hosted", KEY)).toThrow("hosted was the workspace's hosted sandboxes");
  expect(t.hub.auth.nodes.nodePubKey("hosted")).toBeUndefined();
  const code = t.hub.auth.nodes.createEnrollToken("devbox", "test").token;
  expect(t.hub.auth.nodes.enrollNode(code, "devbox", KEY)).toBe("devbox");
  t.done();
});

