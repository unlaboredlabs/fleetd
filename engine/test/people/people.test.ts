// Keys, pairing and people across two instances: a code minted on one is redeemed on the other and its key works on
// both; wrong codes count on every instance; a removed person's or signed-out device's key stops on every instance at
// once; and nothing of one team's (keys, codes, people) works or shows on another.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AgentKeyInfo, Person } from "fleetd/contracts";
import type { Tx } from "../../src/db.ts";
import type { Instance } from "../../src/instance.ts";
import { createKey } from "../../src/keys/index.ts";
import { codeForPerson } from "../../src/pair/codes.ts";
import { addPerson } from "../../src/people/store.ts";
import { BASE_DOMAIN, CALLER_HEADER, database, instance, mcpClient, type TestDb, team, stopCluster } from "../harness.ts";

let now = Date.UTC(2026, 0, 5, 9);
const clock = { now: () => now };

let db: TestDb;
let one: Instance;
let two: Instance;
let a: string;
let b: string;
let owner: Person;
let ownerKey: string;

/** Work as the team, in the team's own transaction, as a sign-in does it. */
const asTeam = <T>(teamId: string, work: (tx: Tx) => Promise<T>) =>
  db.admin.begin(async (tx) => {
    await tx`select set_config('fleetd.team', ${teamId}, true)`;
    return await work(tx as unknown as Tx);
  }) as Promise<T>;

const pair = (port: number, teamName: string, body: unknown, address = "203.0.113.7") =>
  fetch(`http://127.0.0.1:${port}/pair`, {
    method: "POST",
    headers: { Host: `${teamName}.${BASE_DOMAIN}`, "content-type": "application/json", [CALLER_HEADER]: address },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** A device of `person`, paired on `on` with a code minted as a sign-in mints one. */
async function device(teamId: string, teamName: string, person: string, on: Instance, name = "laptop"): Promise<string> {
  const { code } = await asTeam(teamId, (tx) => codeForPerson(tx, person, now));
  const answer = (await (await pair(on.httpPort, teamName, { code, deviceName: name })).json()) as { key: string };
  return answer.key;
}

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  b = await team(db, "b");
  one = await instance(db, "one", { clock });
  two = await instance(db, "two", { clock });
  owner = await asTeam(a, (tx) => addPerson(tx, { name: "Ada", role: "owner", now }));
  ownerKey = (await asTeam(a, (tx) => createKey(tx, now, { name: "desktop", grants: [{ role: "admin", machines: "*" }], kind: "human", person: owner.personId }))).key;
});
afterAll(() => stopCluster(db, one, two));

test("a phone paired through one instance holds a key the other takes, and the code works once", async () => {
  const desk = await mcpClient([one.httpPort], "a", ownerKey);
  const minted = await desk.call<{ code: string; hubUrl: string; link: string }>("pair_code_create", { hubUrl: "http://127.0.0.1:1" });
  expect(minted.hubUrl).toBe(`https://a.${BASE_DOMAIN}`);
  expect(minted.link).toBe(`fleetd://pair?hub=https%3A%2F%2Fa.${BASE_DOMAIN}&code=${minted.code}`);

  now += 1000;
  const paired = await pair(two.httpPort, "a", { code: minted.code.toLowerCase(), deviceName: " Phone\u0007 " });
  const body = (await paired.json()) as { key: string; hubUrl: string; hubName: string };
  expect([paired.status, body.hubUrl, body.hubName]).toEqual([200, `https://a.${BASE_DOMAIN}`, "a"]);
  expect(body.key).toMatch(/^fld_[a-z2-7]{52}$/);
  // Stored as its hash only.
  const [stored] = await db.admin<{ hash: string; name: string; kind: string; person_id: string }[]>`select hash, name, kind, person_id from agent_keys where prefix = ${body.key.slice(0, 10)}`;
  expect(stored?.hash).toBe(new Bun.CryptoHasher("sha256").update(body.key).digest("hex"));
  expect([stored?.name, stored?.kind, stored?.person_id]).toEqual(["Phone", "human", owner.personId]);

  const phone = await mcpClient([one.httpPort, two.httpPort], "a", body.key);
  const listed = await phone.call<{ thisDevice: string; me: string; devices: AgentKeyInfo[] }>("people_list");
  expect(listed.me).toBe(owner.personId);
  expect(listed.devices.map((d) => d.name)).toEqual(["desktop", "Phone"]);
  expect(listed.devices.find((d) => d.keyId === listed.thisDevice)?.name).toBe("Phone");
  // Named by its people, the workspace is called that at the next pairing, never by its address.
  await db.admin`update teams set title = 'Acme Labs' where name = 'a'`;
  const titled = await desk.call<{ code: string }>("pair_code_create", { hubUrl: "http://127.0.0.1:1" });
  const named = (await (await pair(one.httpPort, "a", { code: titled.code, deviceName: "Tablet" })).json()) as { hubName: string };
  await db.admin`update teams set title = null where name = 'a'`;
  expect(named.hubName).toBe("Acme Labs");

  const again = await pair(one.httpPort, "a", { code: minted.code });
  expect([again.status, ((await again.json()) as { code: string }).code]).toEqual([401, "pair_code_invalid"]);
  const events = await db.admin<{ type: string }[]>`select type from events where team_id = ${a} and type = 'key.paired'`;
  expect(events.length).toBeGreaterThan(0);
});

test("wrong codes from one address count on every instance, per team, and stop after five a minute", async () => {
  const address = "2001:db8:1:2:3:4:5:6";
  for (let i = 0; i < 5; i++) {
    const wrong = await pair(i % 2 === 0 ? one.httpPort : two.httpPort, "a", { code: "ZZZZ-ZZZZ" }, i % 2 === 0 ? address : "2001:db8:1:2::9");
    expect(wrong.status).toBe(401);
  }
  // Same /48, either instance: a short code is refused unread, even a good one.
  const { code } = await asTeam(a, (tx) => codeForPerson(tx, owner.personId, now));
  const limited = await pair(two.httpPort, "a", { code }, address);
  expect([limited.status, ((await limited.json()) as { code: string }).code]).toEqual([429, "pair_rate_limited"]);
  // Another address, another team: their own counts.
  expect((await pair(one.httpPort, "a", { code }, "192.0.2.1")).status).toBe(200);
  expect((await pair(one.httpPort, "b", { code: "ZZZZ-ZZZZ" }, address)).status).toBe(401);
  // A minute on, the address may try again.
  now += 61_000;
  expect((await pair(one.httpPort, "a", { code: "ZZZZ-ZZZZ" }, address)).status).toBe(401);
});

test("an invite made on one instance is redeemed on the other; a member reads less and changes nothing", async () => {
  const desk = await mcpClient([one.httpPort], "a", ownerKey);
  const made = await desk.call<{ code: string; invite: { inviteId: string; state: string; person: { personId: string } } }>("invite_create", { name: "Max", role: "member" });
  expect(made.invite.state).toBe("open");
  const paired = await pair(two.httpPort, "a", { code: made.code, deviceName: "max-laptop" }, "192.0.2.60");
  const maxKey = ((await paired.json()) as { key: string }).key;
  const [joined] = await db.admin<{ data: { change: string; inviteId: string } }[]>`select data from events where team_id = ${a} and type = 'people.changed' and data #>> '{data,change}' = 'joined'`;
  expect(joined?.data).toMatchObject({ data: { change: "joined", inviteId: made.invite.inviteId } });

  const max = await mcpClient([two.httpPort, one.httpPort], "a", maxKey);
  const view = await max.call<{ invites: unknown[]; devices: AgentKeyInfo[]; left?: unknown }>("people_list");
  expect(view.invites).toEqual([]);
  expect(view.left).toBeUndefined();
  expect(view.devices.map((d) => d.name)).toEqual(["max-laptop"]);
  // Their invite grant (admin) is capped by their role: a member's device operates.
  expect(view.devices[0]?.grants).toEqual([{ role: "operate", machines: "*" }]);
  expect(await max.call<unknown>("invite_create", { name: "Eve" })).toEqual({ refused: expect.objectContaining({ code: "forbidden" }) });
  expect(await max.call<unknown>("person_set", { personId: owner.personId, role: "member" })).toEqual({ refused: expect.objectContaining({ code: "forbidden" }) });
  // Their own name is theirs to change.
  const renamed = await max.call<{ person: Person }>("person_name_set", { name: "  Maxine " });
  expect(renamed.person.name).toBe("Maxine");
  // The owner's view: the used invite isn't open any more.
  const full = await desk.call<{ invites: unknown[]; people: Person[] }>("people_list");
  expect(full.invites).toEqual([]);
  expect(full.people.map((p) => [p.name, p.role])).toContainEqual(["Maxine", "member"]);
});

test("each person's answer about replays is their own, held on every instance and in this workspace alone", async () => {
  const desk = await mcpClient([one.httpPort], "a", ownerKey);
  const other = await mcpClient([two.httpPort], "a", await device(a, "a", owner.personId, two, "tablet"));
  const made = await desk.call<{ code: string }>("invite_create", { name: "Noor", role: "member" });
  const noor = await mcpClient([one.httpPort], "a", ((await (await pair(one.httpPort, "a", { code: made.code }, "192.0.2.90")).json()) as { key: string }).key);
  expect(await desk.call<unknown>("replay_answer_get", {})).toEqual({});
  expect(await desk.call<unknown>("replay_answer_set", { answer: "yes" })).toEqual({ answer: "yes" });
  expect(await other.call<unknown>("replay_answer_get", {})).toEqual({ answer: "yes" });
  expect(await noor.call<unknown>("replay_answer_get", {})).toEqual({});
  expect(await other.call<unknown>("replay_answer_set", { answer: "no" })).toEqual({ answer: "no" });
  expect(await desk.call<unknown>("replay_answer_get", {})).toEqual({ answer: "no" });
  expect(await desk.call<unknown>("replay_answer_set", { answer: "maybe" })).toEqual({ refused: expect.objectContaining({ code: "invalid" }) });
  expect((await db.admin`select 1 from people where team_id <> ${a} and replays is not null`).length).toBe(0);
  const { key } = await asTeam(a, (tx) => createKey(tx, now, { name: "helper", grants: [{ role: "operate", machines: "*" }], kind: "agent" }));
  const agent = await mcpClient([one.httpPort], "a", key);
  expect(await agent.call<unknown>("replay_answer_set", { answer: "yes" })).toEqual({ refused: expect.objectContaining({ code: "forbidden" }) });
});

test("a person leaves by themselves on one instance: their key stops on the other; the only owner can't, nor an agent", async () => {
  const desk = await mcpClient([one.httpPort], "a", ownerKey);
  expect(await desk.call<unknown>("person_leave", {})).toEqual({
    refused: expect.objectContaining({ code: "invalid", message: "You're the workspace's only owner.", fix: "Make someone else an owner first, or delete the workspace." }),
  });
  const made = await desk.call<{ code: string; invite: { person: { personId: string } } }>("invite_create", { name: "Erin", role: "member" });
  const erinKey = ((await (await pair(one.httpPort, "a", { code: made.code }, "192.0.2.80")).json()) as { key: string }).key;
  const erin = await mcpClient([one.httpPort], "a", erinKey);
  const left = await erin.call<{ person: Person; revoked: number }>("person_leave", {});
  expect([left.revoked, left.person.removedAt !== undefined]).toEqual([1, true]);
  const [told] = await db.admin<{ data: { summary: string; data: { change: string; by: { name: string } } } }[]>`select data from events where team_id = ${a} and type = 'people.changed' order by seq desc limit 1`;
  expect([told?.data.summary, told?.data.data.change, told?.data.data.by.name]).toEqual(["Erin left the workspace", "removed", "Erin"]);
  expect(await db.admin`select kind, actor_name, target, summary from audit_log where team_id = ${a} and kind = 'person.left'`).toEqual([
    { kind: "person.left", actor_name: "Erin", target: "Erin", summary: "Left the workspace" },
  ]);
  const after = await fetch(`http://127.0.0.1:${two.httpPort}/mcp`, { method: "POST", headers: { Host: `a.${BASE_DOMAIN}`, Authorization: `Bearer ${erinKey}`, "content-type": "application/json", accept: "*/*" }, body: "{}" });
  expect(after.status).toBe(401);
  expect((await desk.call<{ people: Person[] }>("people_list")).people.map((p) => p.name)).not.toContain("Erin");

  // A second owner may leave; then the first is the only one again.
  const fay = await asTeam(a, (tx) => addPerson(tx, { name: "Fay", role: "owner", now }));
  const fayKey = await device(a, "a", fay.personId, two, "fay-laptop");
  expect(((await (await mcpClient([two.httpPort], "a", fayKey)).call<{ person: Person }>("person_leave", {})).person.removedAt)).toBeDefined();
  expect(await desk.call<unknown>("person_leave", {})).toEqual({ refused: expect.objectContaining({ code: "invalid" }) });
  // An agent's key is nobody to leave.
  const agentKey = (await asTeam(a, (tx) => createKey(tx, now, { name: "bot", grants: [{ role: "operate", machines: "*" }], kind: "agent" }))).key;
  expect(await (await mcpClient([one.httpPort], "a", agentKey)).call<unknown>("person_leave", {})).toEqual({ refused: expect.objectContaining({ code: "forbidden" }) });
});

test("a removed person's open invites end with them, a demoted one's stay, and anyone else's still join", async () => {
  type Made = { code: string; invite: { inviteId: string; person: { personId: string } } };
  type View = { people: Person[]; invites: { inviteId: string }[] };
  const told = async (since: number) =>
    (await db.admin<{ data: { summary: string; data: { change: string; inviteId?: string; by?: { name: string } } } }[]>`
      select data from events where team_id = ${a} and type = 'people.changed' and seq > ${since} order by seq`).map((row) => [row.data.data.change, row.data.summary, row.data.data.by?.name, row.data.data.inviteId]);
  const last = async () => Number((await db.admin<{ seq: string }[]>`select coalesce(max(seq), 0) as seq from events where team_id = ${a}`)[0]?.seq);
  const desk = await mcpClient([one.httpPort], "a", ownerKey);
  const joins = async (name: string, address: string) => {
    const made = await desk.call<Made>("invite_create", { name, role: "admin" });
    const key = ((await (await pair(two.httpPort, "a", { code: made.code }, address)).json()) as { key: string }).key;
    return { personId: made.invite.person.personId, client: await mcpClient([two.httpPort, one.httpPort], "a", key) };
  };
  const gus = await joins("Gus", "192.0.2.90");
  const hal = await gus.client.call<Made>("invite_create", { name: "Hal", role: "member" });
  const ida = await gus.client.call<Made>("invite_create", { name: "Ida", role: "admin" });
  const theirs = await desk.call<Made>("invite_create", { name: "Kit", role: "member" });

  // Made a member, Gus sends no more invites; the ones he sent stay open.
  await desk.call("person_set", { personId: gus.personId, role: "member" });
  expect(await gus.client.call<unknown>("invite_create", { name: "Eve" })).toEqual({ refused: expect.objectContaining({ code: "forbidden" }) });
  expect((await desk.call<View>("people_list")).invites.map((i) => i.inviteId).sort()).toEqual([hal.invite.inviteId, ida.invite.inviteId, theirs.invite.inviteId].sort());

  // Removed, on the other instance: both of his end there and then, and the people they named, who never joined, go.
  const before = await last();
  now += 1000;
  expect((await (await mcpClient([two.httpPort], "a", ownerKey)).call<{ person: Person }>("person_remove", { personId: gus.personId })).person.removedAt).toBeDefined();
  for (const [made, port] of [[hal, one.httpPort], [ida, two.httpPort]] as const) {
    const refused = await pair(port, "a", { code: made.code }, "192.0.2.91");
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([401, "pair_code_invalid"]);
  }
  const view = await desk.call<View>("people_list");
  expect(view.invites.map((i) => i.inviteId)).toEqual([theirs.invite.inviteId]);
  expect(view.people.map((p) => p.name)).not.toContain("Hal");
  expect(view.people.map((p) => p.name)).not.toContain("Ida");
  expect(await db.admin`select 1 from agent_keys where team_id = ${a} and person_id in (${hal.invite.person.personId}, ${ida.invite.person.personId})`).toEqual([]);
  const events = await told(before);
  expect(events[0]).toEqual(["removed", "Ada removed Gus from the workspace", "Ada", undefined]);
  expect(events.slice(1).sort()).toEqual(
    [
      ["invite_revoked", "The invite for Hal ended: Ada removed Gus from the workspace", "Ada", hal.invite.inviteId],
      ["invite_revoked", "The invite for Ida ended: Ada removed Gus from the workspace", "Ada", ida.invite.inviteId],
    ].sort(),
  );
  // The owner's own invite is as it was.
  expect((await pair(one.httpPort, "a", { code: theirs.code, deviceName: "kit-phone" }, "192.0.2.92")).status).toBe(200);

  // Leaving is the same removal: what Jo sent ends when Jo goes, and one of Jo's already used stays a member.
  const jo = await joins("Jo", "192.0.2.93");
  const lee = await jo.client.call<Made>("invite_create", { name: "Lee", role: "member" });
  const mia = await jo.client.call<Made>("invite_create", { name: "Mia", role: "member" });
  expect((await pair(one.httpPort, "a", { code: lee.code, deviceName: "lee-phone" }, "192.0.2.94")).status).toBe(200);
  const then = await last();
  await jo.client.call("person_leave", {});
  expect((await pair(one.httpPort, "a", { code: mia.code }, "192.0.2.95")).status).toBe(401);
  expect(await told(then)).toEqual([
    ["removed", "Jo left the workspace", "Jo", undefined],
    ["invite_revoked", "The invite for Mia ended: Jo left the workspace", "Jo", mia.invite.inviteId],
  ]);
  const people = (await desk.call<View>("people_list")).people.map((p) => p.name);
  expect([people.includes("Lee"), people.includes("Mia"), people.includes("Kit")]).toEqual([true, false, true]);
});

test("an owner who was invited and hasn't joined isn't one yet: the only owner who can get in stays until they do", async () => {
  const desk = await mcpClient([one.httpPort], "a", ownerKey);
  const ned = await desk.call<{ code: string; invite: { person: { personId: string } } }>("invite_create", { name: "Ned", role: "owner" });
  expect(await desk.call<unknown>("person_leave", {})).toEqual({ refused: expect.objectContaining({ code: "invalid", message: "You're the workspace's only owner." }) });
  expect(await desk.call<unknown>("person_set", { personId: owner.personId, role: "admin" })).toEqual({
    refused: expect.objectContaining({ code: "invalid", message: "Ada is the workspace's only owner.", fix: "Make someone else an owner first." }),
  });
  expect(await desk.call<unknown>("person_remove", { personId: owner.personId })).toEqual({ refused: expect.objectContaining({ code: "invalid", message: "Ada is the workspace's only owner." }) });
  const ada = async () => (await db.admin<{ role: string; removed: boolean }[]>`select role, removed_ms is not null as removed from people where team_id = ${a} and person_id = ${owner.personId}`)[0];
  expect(await ada()).toEqual({ role: "owner", removed: false });

  // Ned joins with the invite, which stayed open: now there are two, and Ada may step down.
  const nedKey = ((await (await pair(one.httpPort, "a", { code: ned.code, deviceName: "ned-laptop" }, "192.0.2.96")).json()) as { key: string }).key;
  expect((await desk.call<{ person: Person }>("person_set", { personId: owner.personId, role: "admin" })).person.role).toBe("admin");
  // Ned, the only owner now, stays in turn; with Ada an owner again, Ned can be removed.
  const nedDesk = await mcpClient([two.httpPort], "a", nedKey);
  expect(await nedDesk.call<unknown>("person_leave", {})).toEqual({ refused: expect.objectContaining({ code: "invalid" }) });
  expect((await nedDesk.call<{ person: Person }>("person_set", { personId: owner.personId, role: "owner" })).person.role).toBe("owner");
  expect((await desk.call<{ person: Person }>("person_remove", { personId: ned.invite.person.personId })).person.removedAt).toBeDefined();
});

/**
 * `calls` made at once, each held at the row it changes until all of them wait, then let go together: the order two
 * changes to the same workspace's owners get under load, every time.
 */
async function atOnce<T>(teamId: string, calls: (() => Promise<T>)[]): Promise<T[]> {
  let running: Promise<T[]> = Promise.resolve([]);
  await db.admin.begin(async (hold) => {
    await hold`select 1 from people where team_id = ${teamId} for no key update`;
    running = Promise.all(calls.map((call) => call()));
    for (let tries = 0; ; tries++) {
      const [waiting] = await db.admin<{ n: number }[]>`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
      if ((waiting?.n ?? 0) >= calls.length) return;
      if (tries === 1000) throw new Error("the calls never came to wait");
      await Bun.sleep(10);
    }
  });
  return await running;
}

test("two changes to a workspace's owners made at once happen one after the other: an owner always remains", async () => {
  type Answer = { person?: Person; refused?: { code: string; message: string } };
  /** Team b with only these owners, each on their own device. */
  const ownersOf = async (...names: string[]) => {
    await db.admin`update people set removed_ms = ${now} where team_id = ${b} and removed_ms is null`;
    const made: { personId: string; call: (name: string, args: unknown) => Promise<Answer> }[] = [];
    for (const name of names) {
      const person = await asTeam(b, (tx) => addPerson(tx, { name, role: "owner", now }));
      const client = await mcpClient([made.length % 2 === 0 ? one.httpPort : two.httpPort], "b", await device(b, "b", person.personId, one, `${name}-laptop`));
      made.push({ personId: person.personId, call: (tool, args) => client.call<Answer>(tool, args) });
    }
    return made;
  };
  const left = async () => (await db.admin<{ name: string }[]>`select name from people where team_id = ${b} and role = 'owner' and removed_ms is null order by name`).map((p) => p.name);
  const refusals = (answers: Answer[]) => answers.flatMap((answer) => (answer.refused ? [answer.refused.message] : []));

  // Each of two owners steps down: one does, and the other is told they're the only one left.
  let [bea, cal] = (await ownersOf("Bea", "Cal")) as [Awaited<ReturnType<typeof ownersOf>>[number], Awaited<ReturnType<typeof ownersOf>>[number]];
  let answers = await atOnce(b, [() => bea.call("person_set", { personId: bea.personId, role: "admin" }), () => cal.call("person_set", { personId: cal.personId, role: "member" })]);
  let owning = await left();
  expect(owning).toHaveLength(1);
  expect(refusals(answers)).toEqual([`${owning[0]} is the workspace's only owner.`]);

  // Each removes the other: one goes, and the one removed removes nobody.
  [bea, cal] = (await ownersOf("Bea", "Cal")) as [typeof bea, typeof cal];
  answers = await atOnce(b, [() => bea.call("person_remove", { personId: cal.personId }), () => cal.call("person_remove", { personId: bea.personId })]);
  expect(await left()).toHaveLength(1);
  expect(answers.filter((answer) => answer.refused).map((answer) => answer.refused?.code)).toEqual(["forbidden"]);

  // Both leave: one does.
  [bea, cal] = (await ownersOf("Bea", "Cal")) as [typeof bea, typeof cal];
  answers = await atOnce(b, [() => bea.call("person_leave", {}), () => cal.call("person_leave", {})]);
  expect(await left()).toHaveLength(1);
  expect(refusals(answers)).toEqual(["You're the workspace's only owner."]);

  // One leaves while the other makes them a member: whichever comes first, an owner is left.
  [bea, cal] = (await ownersOf("Bea", "Cal")) as [typeof bea, typeof cal];
  answers = await atOnce(b, [() => bea.call("person_leave", {}), () => cal.call("person_set", { personId: cal.personId, role: "member" })]);
  expect(await left()).toHaveLength(1);
  expect(refusals(answers)).toHaveLength(1);

  // With a third owner both go through, one after the other.
  [bea, cal] = (await ownersOf("Bea", "Cal", "Dee")) as [typeof bea, typeof cal];
  answers = await atOnce(b, [() => bea.call("person_set", { personId: bea.personId, role: "admin" }), () => cal.call("person_leave", {})]);
  expect([await left(), refusals(answers)]).toEqual([["Dee"], []]);
});

test("an expired code says so, a malformed body is invalid, and neither burns anything", async () => {
  const { code } = await asTeam(a, (tx) => codeForPerson(tx, owner.personId, now - 16 * 60_000));
  const expired = await pair(one.httpPort, "a", { code }, "198.51.100.1");
  expect([expired.status, ((await expired.json()) as { code: string }).code]).toEqual([401, "pair_code_expired"]);
  const bad = await pair(two.httpPort, "a", "{", "198.51.100.1");
  expect([bad.status, ((await bad.json()) as { code: string }).code]).toEqual([400, "invalid"]);
  const missing = await pair(two.httpPort, "a", { deviceName: "x" }, "198.51.100.1");
  expect(((await missing.json()) as { message: string }).message).toContain("missing field `code`");
});
