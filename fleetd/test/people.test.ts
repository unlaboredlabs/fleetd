import { expect, test } from "bun:test";
import { allowsEverywhere } from "../src/hub/people/tools.ts";
import { INVITE_TTL_MS, pairCodes } from "../src/hub/pair/codes.ts";
import { pair } from "../src/hub/pair/http.ts";
import { People, people } from "../src/hub/people/store.ts";
import { onPersonRemoved } from "../src/hub/people/events.ts";
import type { Hub } from "../src/hub/api/hub.ts";
import type { Caller } from "../src/hub/api/registry.ts";
import type { RouteContext } from "../src/hub/http/route.ts";
import { HubDb } from "../src/hub/store/db.ts";
import { eventsOf, refusal, testHub } from "./people-kit.ts";

const URL_ = "http://devbox.example.ts.net:4790";

/** Redeems `code` at POST /pair as the app does; the key it gets, verified. */
async function redeem(hub: Hub, code: string, deviceName = "laptop"): Promise<{ caller: Caller; key: string } | number> {
  const req = new Request(`${URL_}/pair`, { method: "POST", body: JSON.stringify({ code, deviceName }) });
  const res = (await pair(req, { hub, ip: "100.64.0.1", params: {} } as unknown as RouteContext)) as Response;
  if (res.status !== 200) return res.status;
  const { key } = (await res.json()) as { key: string };
  return { caller: hub.auth.verify(key), key };
}

const ownerDevice = (hub: Hub, device: (g?: never, p?: string, n?: string) => Caller) =>
  device(undefined, people(hub).list(false)[0]?.personId, "desk");

test("an invite redeemed binds the device to its person, capped by their role, and the list shows both", async () => {
  const { hub, call, device } = testHub({ url: URL_ });
  const owner = ownerDevice(hub, device as never);
  const out = await call<{ code: string; link: string; invite: { state: string; person: { name: string }; createdAt: string; expiresAt: string } }>(
    owner,
    "invite_create",
    { name: "Alice" },
  );
  expect(out.invite.state).toBe("open");
  expect(out.invite.person.name).toBe("Alice");
  expect(out.link).toBe(`fleetd://pair?hub=http%3A%2F%2Fdevbox.example.ts.net%3A4790&code=${out.code}`);
  expect(Date.parse(out.invite.expiresAt) - Date.parse(out.invite.createdAt)).toBe(7 * 24 * 60 * 60_000);

  const paired = await redeem(hub, out.code);
  if (typeof paired === "number") throw new Error(`pair: ${paired}`);
  const laptop = paired.caller;
  expect(laptop.person?.name).toBe("Alice");
  expect(laptop.kind).toBe("human");
  // A member operates on every machine, and administers nothing.
  expect(allowsEverywhere(laptop, "operate")).toBe(true);
  expect(allowsEverywhere(laptop, "admin")).toBe(false);
  expect(await redeem(hub, out.code)).toBe(401);
  expect(eventsOf(hub, "people.changed").map((e) => e.summary)).toEqual([
    `${owner.person?.name} invited Alice as member`,
    "Alice joined the workspace on laptop",
  ]);

  const listed = await call<{ people: unknown[]; devices: { keyId: string }[]; invites: unknown[]; me: string; left: unknown[] }>(owner, "people_list");
  expect(listed.people.length).toBe(2);
  // The test clock pairs both in the same millisecond, so they list in key id order.
  expect(listed.devices.map((d) => d.keyId)).toEqual([owner.keyId, laptop.keyId].sort());
  expect(listed.invites).toEqual([]);
  expect(listed.me).toBe(owner.person?.personId as string);
  // A removed person's projects stay as they are (D491): no list of what they left.
  expect(listed.left).toBeUndefined();

  // Alice sees everyone, but only her own devices and no invites.
  const hers = await call<{ people: unknown[]; devices: unknown[]; invites: unknown[]; thisDevice: string; left?: unknown }>(laptop, "people_list");
  expect(hers.people.length).toBe(2);
  expect(hers.devices.length).toBe(1);
  expect(hers.thisDevice).toBe(laptop.keyId);
  expect(hers.left).toBeUndefined();
  // She can't sign out the owner's desk (not found to her), but signs out her own laptop.
  expect((await refusal(call(laptop, "device_revoke", { keyId: owner.keyId }))).code).toBe("not_found");
  const out2 = await call<{ device: { revokedAt?: string } }>(laptop, "device_revoke", { keyId: laptop.keyId });
  expect(out2.device.revokedAt).toBeDefined();
  expect(() => hub.auth.verify(paired.key)).toThrow();
});

test("members can't administer, and a promotion reaches the device their invite paired", async () => {
  const { hub, call, device } = testHub({ url: URL_ });
  const owner = ownerDevice(hub, device as never);
  const { code } = await call<{ code: string }>(owner, "invite_create", { name: "Bob" });
  const paired = await redeem(hub, code);
  if (typeof paired === "number") throw new Error("pair");
  const bob = paired.caller;
  const refused = await refusal(call(bob, "invite_create", { name: "Eve" }));
  expect(refused.message).toBe("This key lacks the admin role.");
  await call(owner, "person_set", { personId: bob.person?.personId, role: "admin" });
  const promoted = hub.auth.verify(paired.key);
  expect(allowsEverywhere(promoted, "admin")).toBe(true);
  await call(promoted, "invite_create", { name: "Eve" });
  expect((await refusal(call(promoted, "invite_create", { name: "Mallory", role: "owner" }))).message).toBe(
    "Only an owner makes someone an owner.",
  );
  expect(eventsOf(hub, "people.changed").some((e) => e.summary === `${owner.person?.name} made Bob admin`)).toBe(true);
});

test("the workspace keeps its owners; removing a person signs out their devices; a revoked invite takes its person", async () => {
  const { hub, call, device } = testHub({ url: URL_ });
  const owner = ownerDevice(hub, device as never);
  const ownerId = owner.person?.personId as string;
  for (const input of [{ personId: ownerId, role: "admin" }]) {
    expect((await refusal(call(owner, "person_set", input))).message).toEndWith("is the workspace's only owner.");
  }
  expect((await refusal(call(owner, "person_remove", { personId: ownerId }))).message).toEndWith("is the workspace's only owner.");
  expect((await refusal(call(owner, "invite_create", { name: "  \u0007 " }))).message).toBe("A new person needs a name.");

  const admin = people(hub).create("Ada", "admin");
  const adminDevice = device(undefined, admin.personId, "ada");
  expect((await refusal(call(adminDevice, "person_remove", { personId: ownerId }))).message).toBe("Only an owner removes an owner.");
  expect((await refusal(call(adminDevice, "device_revoke", { keyId: owner.keyId }))).message).toBe(
    "Only an owner signs out an owner's device.",
  );

  const carol = people(hub).create("Carol", "member");
  const carolDevice = device(undefined, carol.personId, "carol");
  const forgotten: string[] = [];
  onPersonRemoved(hub, (id) => {
    forgotten.push(id);
  });
  const removed = await call<{ revoked: number; person: { removedAt?: string } }>(owner, "person_remove", { personId: carol.personId });
  expect(removed.revoked).toBe(1);
  expect(removed.person.removedAt).toBeDefined();
  expect(forgotten).toEqual([carol.personId]);
  expect(hub.auth.keys.get(carolDevice.keyId)?.revokedAt).toBeDefined();

  const dave = await call<{ invite: { inviteId: string }; code: string }>(owner, "invite_create", { name: "Dave" });
  const taken = await call<{ invite: { state: string } }>(owner, "invite_revoke", { inviteId: dave.invite.inviteId });
  expect(taken.invite.state).toBe("revoked");
  const said = eventsOf(hub, "people.changed").filter((e) => e.data?.change === "invite_revoked").length;
  await call(owner, "invite_revoke", { inviteId: dave.invite.inviteId });
  expect(eventsOf(hub, "people.changed").filter((e) => e.data?.change === "invite_revoked").length).toBe(said);
  expect(await redeem(hub, dave.code)).toBe(401);
  expect(people(hub).list(false).map((p) => p.name)).toEqual([owner.person?.name, "Ada"].map(String));
});

test("a person leaves by themselves: their devices go; the only owner can't, and an agent's key can't", async () => {
  const { hub, call, device, agent } = testHub({ url: URL_ });
  const owner = ownerDevice(hub, device as never);
  expect(await refusal(call(owner, "person_leave", {}))).toMatchObject({ message: "You're the workspace's only owner.", fix: "Make someone who has joined an owner first, or delete the workspace." });
  const erin = people(hub).create("Erin", "member");
  const erinDevice = device(undefined, erin.personId, "erin");
  const left = await call<{ revoked: number; person: { removedAt?: string } }>(erinDevice, "person_leave", {});
  expect([left.revoked, left.person.removedAt !== undefined]).toEqual([1, true]);
  expect(hub.auth.keys.get(erinDevice.keyId)?.revokedAt).toBeDefined();
  expect(eventsOf(hub, "people.changed").some((e) => e.summary === "Erin left the workspace")).toBe(true);
  // A second owner may leave; then the first is the only one again.
  const fay = people(hub).create("Fay", "owner");
  await call(device(undefined, fay.personId, "fay"), "person_leave", {});
  expect(people(hub).list(false).filter((p) => p.role === "owner").map((p) => p.personId)).toEqual([String(owner.person?.personId)]);
  expect((await refusal(call(agent(), "person_leave", {}))).code).toBe("forbidden");
});

// The rule: when a person goes, the open invites they made go with them; a change of role ends none.
test("a removed person's open invites end with them, and someone only such an invite brought in goes too; a demotion ends none", async () => {
  const { hub, call, device } = testHub({ url: URL_ });
  const owner = ownerDevice(hub, device as never);
  const ada = people(hub).create("Ada", "admin");
  const adaDevice = device(undefined, ada.personId, "ada");
  const bea = people(hub).create("Bea", "member");
  device(undefined, bea.personId, "bea");
  type Made = { code: string; invite: { inviteId: string; person: { personId: string } } };
  const invite = (by: Caller, input: Record<string, unknown>) => call<Made>(by, "invite_create", input);
  const cy = await invite(adaDevice, { name: "Cy" });
  const dee = await invite(adaDevice, { name: "Dee" });
  const deeAgain = await invite(owner, { personId: dee.invite.person.personId });
  const beaPhone = await invite(adaDevice, { personId: bea.personId });
  const eve = await invite(owner, { name: "Eve" });
  const open = () => (hub.db.all<{ invite_id: string }>("SELECT invite_id FROM pair_codes WHERE invite_id IS NOT NULL AND used_ms IS NULL AND revoked_ms IS NULL ORDER BY created_ms, rowid")).map((r) => r.invite_id);
  const all = [cy, dee, deeAgain, beaPhone, eve].map((i) => i.invite.inviteId);
  expect(open()).toEqual(all);

  // A demotion changes nothing.
  await call(owner, "person_set", { personId: ada.personId, role: "member" });
  expect(open()).toEqual(all);

  await call(owner, "person_remove", { personId: ada.personId });
  expect(open()).toEqual([deeAgain.invite.inviteId, eve.invite.inviteId]);
  for (const gone of [cy, dee, beaPhone]) expect(await redeem(hub, gone.code)).toBe(401);
  // Cy never joined and has no invite left; Dee still has the owner's; Bea was here before.
  const names = () => people(hub).list(false).map((p) => p.name);
  expect(names()).toEqual([String(owner.person?.name), "Bea", "Dee", "Eve"]);
  const said = eventsOf(hub, "people.changed").filter((e) => e.data?.change === "invite_revoked");
  const removal = `${owner.person?.name} removed Ada from the workspace`;
  expect(said.map((e) => [e.summary, e.data?.inviteId])).toEqual([
    [`The invite for Cy ended: ${removal}`, cy.invite.inviteId],
    [`The invite for Dee ended: ${removal}`, dee.invite.inviteId],
    [`The invite for Bea ended: ${removal}`, beaPhone.invite.inviteId],
  ]);
  // Invites of people still here join as before.
  const joined = await redeem(hub, eve.code);
  expect(typeof joined === "number" ? joined : joined.caller.person?.name).toBe("Eve");
  const deeJoined = await redeem(hub, deeAgain.code);
  expect(typeof deeJoined === "number" ? deeJoined : deeJoined.caller.person?.name).toBe("Dee");

  // The same when the person leaves by themselves.
  const fay = people(hub).create("Fay", "admin");
  const fayDevice = device(undefined, fay.personId, "fay");
  const gus = await invite(fayDevice, { name: "Gus" });
  await call(fayDevice, "person_leave", {});
  expect(await redeem(hub, gus.code)).toBe(401);
  expect(names()).not.toContain("Gus");
  expect(eventsOf(hub, "people.changed").at(-1)?.summary).toBe("The invite for Gus ended: Fay left the workspace");
});

// The rule: another owner counts once they can get in, with a device that still works.
test("the only owner who can get in can't leave, be removed or give up the role until another owner has joined", async () => {
  const { hub, clock, call, device } = testHub({ url: URL_ });
  const owner = ownerDevice(hub, device as never);
  const me = String(owner.person?.personId);
  type Made = { code: string; invite: { inviteId: string; person: { personId: string } } };
  const invite = (input: Record<string, unknown>) => call<Made>(owner, "invite_create", input);
  const stays = async () => {
    expect(await refusal(call(owner, "person_leave", {}))).toMatchObject({ message: "You're the workspace's only owner.", fix: "Make someone who has joined an owner first, or delete the workspace." });
    for (const tool of ["person_remove", "person_set"]) {
      expect(await refusal(call(owner, tool, { personId: me, role: "admin" }))).toMatchObject({ message: `${owner.person?.name} is the workspace's only owner.`, fix: "Make someone who has joined an owner first." });
    }
    expect(people(hub).get(me)).toMatchObject({ role: "owner" });
  };
  // Invited, with the invite open.
  const first = await invite({ name: "Hal", role: "owner" });
  const hal = first.invite.person.personId;
  await stays();
  expect(pairCodes(hub).invites(false).map((i) => i.inviteId)).toEqual([first.invite.inviteId]);
  // The invite revoked, or run out.
  await call(owner, "invite_revoke", { inviteId: first.invite.inviteId });
  expect(people(hub).get(hal)).toMatchObject({ role: "owner" });
  await stays();
  await invite({ personId: hal });
  clock.advance(INVITE_TTL_MS + 1000);
  await stays();
  // Joined, then signed out, with a new invite waiting.
  const joined = await redeem(hub, (await invite({ personId: hal })).code);
  if (typeof joined === "number") throw new Error(`pairing answered ${joined}`);
  await call(owner, "device_revoke", { keyId: joined.caller.keyId });
  const again = await invite({ personId: hal });
  await stays();
  // Back on a device: the first owner may give up the role and leave.
  expect(typeof (await redeem(hub, again.code))).toBe("object");
  await call(owner, "person_set", { personId: me, role: "admin" });
  await call(owner, "person_leave", {});
  expect(people(hub).list(false).map((p) => [p.name, p.role])).toEqual([["Hal", "owner"]]);
});

test("an older workspace's human keys all bind to one owner made from the machine's user", () => {
  const db = HubDb.memory();
  db.conn.run("INSERT INTO agent_keys (key_id, hash, prefix, name, grants, created_ms, kind) VALUES ('k1', 'h1', 'fld_a', 'a', '[]', 1, 'human')");
  db.conn.run("INSERT INTO agent_keys (key_id, hash, prefix, name, grants, created_ms, kind) VALUES ('k2', 'h2', 'fld_b', 'b', '[]', 1, 'agent')");
  const store = new People(db, () => 5);
  const owner = store.ensureOwner();
  expect(owner.role).toBe("owner");
  expect(store.ensureOwner().personId).toBe(owner.personId);
  expect(db.all("SELECT key_id, person_id FROM agent_keys ORDER BY key_id")).toEqual([
    { key_id: "k1", person_id: owner.personId },
    { key_id: "k2", person_id: null },
  ]);
});
