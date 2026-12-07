// The workspace's audit log (hub/audit): each kind lands with who did it, members and agent keys can't read it, the
// CLI's CSV is the app's for the same rows, and a page stays quick over a year of rows.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "../src/hub/audit/loops.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import type { RouteContext } from "../src/hub/http/route.ts";
import { pair } from "../src/hub/pair/http.ts";
import { people } from "../src/hub/people/store.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { AuditEvent, AuditListOutput, ProjectSummary } from "../src/shared/contracts.ts";
import { refusal, testHub } from "./people-kit.ts";

const URL_ = "http://devbox.example.ts.net:4790";
const BOT = { machineId: "lab-a", projectId: "p1" };

function rig() {
  // A home of its own: Updates' settings are a file in it, never in the tree the tests run from.
  const t = testHub({ url: URL_, home: mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "audit-")) });
  store(t.hub).projectsUpsertMany(BOT.machineId, [
    { ...BOT, title: "Shop", workspaceRoot: "/srv/shop", lastActivityAt: new Date(t.clock.ms).toISOString(), threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as unknown as ProjectSummary,
  ]);
  start(t.hub);
  const ownerId = people(t.hub).list(false)[0]!.personId;
  const owner = t.device(undefined, ownerId, "desk");
  const list = (input: Record<string, unknown> = {}) => t.call<AuditListOutput>(owner, "audit_list", input);
  return { ...t, ownerId, owner, list };
}

async function redeem(hub: Hub, code: string, deviceName: string) {
  const req = new Request(`${URL_}/pair`, { method: "POST", body: JSON.stringify({ code, deviceName }) });
  const res = (await pair(req, { hub, ip: "100.64.0.1", params: {} } as unknown as RouteContext)) as Response;
  const { key } = (await res.json()) as { key: string };
  return hub.auth.verify(key);
}

const brief = (e: AuditEvent) => [e.kind, e.actor.kind, e.actor.name, e.bot?.name ?? null, e.outcome, e.summary];

test("people, invites and devices land with whoever did them, newest first", async () => {
  const k = rig();
  const ownerName = people(k.hub).get(k.ownerId)!.name;
  const out = await k.call<{ code: string; person: { personId: string } }>(k.owner, "invite_create", { name: "Alice" });
  const alice = await redeem(k.hub, out.code, "Alice's laptop");
  const aliceId = alice.person!.personId;
  await k.call(k.owner, "person_set", { personId: aliceId, role: "admin" });
  const phone = k.device([{ role: "operate", machines: "*" }], aliceId, "Alice's phone");
  await k.call(alice, "device_revoke", { keyId: phone.keyId });
  await k.call(k.owner, "person_remove", { personId: aliceId });
  const { events: rows } = await k.list();
  expect(rows.map(brief).reverse()).toEqual([
    ["invite.created", "person", ownerName, null, "ok", "Invited Alice as member"],
    ["person.joined", "person", "Alice", null, "ok", "Alice joined the workspace on Alice's laptop"],
    ["device.added", "person", "Alice", null, "ok", "Added the device Alice's laptop"],
    ["person.role", "person", ownerName, null, "ok", "Changed Alice's role from member to admin"],
    ["device.revoked", "person", "Alice", null, "ok", "Signed out device Alice's phone"],
    ["person.removed", "person", ownerName, null, "ok", "Removed Alice from the workspace"],
  ]);
  expect(rows.every((r, i) => i === 0 || r.n < rows[i - 1]!.n)).toBe(true);
  expect(rows.find((r) => r.kind === "person.joined")?.actor.personId).toBe(aliceId);
  // A row keeps the name it had: Alice is gone, her rows still name her.
  expect(rows.filter((r) => r.actor.name === "Alice").length).toBe(3);
});

test("a bot's safety settings and the workspace's settings are rows on the bot by name; a member's refused change is one too", async () => {
  const k = rig();
  const ownerName = people(k.hub).get(k.ownerId)!.name;
  await k.call(k.owner, "cap_set", { project: { projectRef: BOT, maxAgents: 3 } });
  const bob = people(k.hub).create("Bob", "member");
  const bobDevice = k.device([{ role: "operate", machines: "*" }], bob.personId, "Bob's laptop");
  await refusal(k.call(bobDevice, "hub_update_settings", { auto: true }));
  await k.call(k.owner, "hub_update_settings", { auto: false });
  const { events: rows } = await k.list();
  expect(rows.map(brief).reverse()).toEqual([
    ["bot.settings", "person", ownerName, "Shop", "ok", "Set max agents to 3"],
    ["workspace.settings", "person", "Bob", null, "refused", "Tried to change how the workspace updates"],
    ["workspace.settings", "person", ownerName, null, "ok", "Changed how the workspace updates"],
  ]);
  expect(rows.find((r) => r.kind === "bot.settings")?.bot).toEqual({ ...BOT, name: "Shop" });
});

test("only an owner's or admin's own device reads the log: members and agent keys are refused", async () => {
  const k = rig();
  const bob = people(k.hub).create("Bob", "member");
  const member = k.device([{ role: "operate", machines: "*" }], bob.personId, "Bob's laptop");
  expect((await refusal(k.call(member, "audit_list"))).code).toBe("forbidden");
  expect((await refusal(k.call(k.agent(), "audit_list"))).code).toBe("forbidden");
  const admin = people(k.hub).create("Ann", "admin");
  expect((await k.call<AuditListOutput>(k.device(undefined, admin.personId, "Ann's laptop"), "audit_list")).events).toEqual([]);
});

