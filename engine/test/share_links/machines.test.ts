// Share links and a key's machines, as on the hub (hub/share_links/tools.ts): a key with operate on some machines
// makes, renews and stops only their links; a key for every machine does on each, a link on fleetd's computers too.
// A person opens, and lists, the links of the machines their device reads; Restart takes operate, as those do.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import type { Instance } from "../../src/instance.ts";
import { make } from "../../src/share_links/tools.ts";
import { database, instance, key, mcpClient, noExtraBot, personKey, team, type TestDb, stopCluster, whole } from "../harness.ts";

const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const clock = { now: () => NOW };

type Client = Awaited<ReturnType<typeof mcpClient>>;
type Made = { link: { name: string; machineId: string; expiresAt: string } };
type Refused = { refused: { code: string; message: string } };

let db: TestDb;
let one: Instance;
let a = "";
/** An agent's key for every machine, one for m1 alone; a person's device for every machine, one for m1 alone. */
let all: Client;
let onM1: Client;
let ada: Client;
let bo: Client;

const row = async (name: string) =>
  (await db.admin<{ expires_ms: string; revoked_ms: string | null }[]>`select expires_ms, revoked_ms from share_links where team_id = ${a} and name = ${name}`)[0];
const lines = async (name: string) =>
  (await db.admin<{ kind: string }[]>`select kind from audit_log where team_id = ${a} and target = ${name} order by kind`).map((l) => l.kind);
const noGrant = (machine: string, role = "operate") => ({ refused: expect.objectContaining({ code: "forbidden", message: `This key has no ${role} grant on machine ${machine}.` }) });

/** A link an agent made on `machineId`: a session's computer on fleetd's computers. With `command`, a Restart can start it. */
const agents = (machineId: string, port: number, command?: string) =>
  whole(one.service.db, a, (tx) =>
    make(one.service, tx, a, {
      machineId,
      port,
      ...(machineId === RUNNER_ID || command !== undefined ? { threadRef: { machineId, threadId: `th-${port}` } } : {}),
      ...(command !== undefined ? { command } : {}),
      by: { kind: "agent", name: "An agent" },
      actor: { kind: "agent", name: "An agent" },
    }),
  );

beforeAll(async () => {
  db = await database();
  a = await team(db, "a");
  one = await instance(db, "one", { clock, config: { previewDomain: "preview.test" } });
  await db.admin`insert into machines (team_id, machine_id, data) values (${a}, 'm1', '{}'), (${a}, 'm2', '{}')`;
  const at = [one.httpPort];
  all = await mcpClient(at, "a", await key(db, a, "all", { role: "operate" }));
  onM1 = await mcpClient(at, "a", await key(db, a, "m1", { role: "operate", machines: ["m1"] }));
  ada = await mcpClient(at, "a", await personKey(db, a, "Ada", "P-ada", { role: "member" }));
  bo = await mcpClient(at, "a", await personKey(db, a, "Bo", "P-bo", { role: "member", machines: ["m1"] }));
});
afterAll(() => stopCluster(db, one));

test("a person's device for one machine shares only its ports; one for every machine shares each", async () => {
  expect(await bo.call<Refused>("share_port", { machineId: "m2", port: 3000 })).toEqual(noGrant("m2"));
  expect(await db.admin`select 1 from share_links where team_id = ${a}`).toHaveLength(0);
  expect(await db.admin`select 1 from audit_log where team_id = ${a} and kind like 'share_link.%'`).toHaveLength(0);

  expect((await bo.call<Made>("share_port", { machineId: "m1", port: 3000 })).link.machineId).toBe("m1");
  expect((await ada.call<Made>("share_port", { machineId: "m1", port: 3001 })).link.machineId).toBe("m1");
  expect((await ada.call<Made>("share_port", { machineId: "m2", port: 3001 })).link.machineId).toBe("m2");
});

test("a key for one machine renews only its links; one for every machine renews each", async () => {
  const [mine, theirs] = [await agents("m1", 4000), await agents("m2", 4000)];
  expect(await onM1.call<Refused>("share_link_renew", { name: theirs.name, minutes: 600 })).toEqual(noGrant("m2"));
  expect(Number((await row(theirs.name))?.expires_ms)).toBe(theirs.expiresMs);
  expect(await lines(theirs.name)).toEqual(["share_link.create"]);

  expect((await onM1.call<Made>("share_link_renew", { name: mine.name, minutes: 600 })).link.expiresAt).toBe(new Date(NOW + 600 * 60_000).toISOString());
  for (const l of [mine, theirs]) {
    expect((await all.call<Made>("share_link_renew", { name: l.name, minutes: 700 })).link.expiresAt).toBe(new Date(NOW + 700 * 60_000).toISOString());
  }
});

test("a key for one machine stops only its links; one for every machine stops each", async () => {
  const [mine, theirs, other] = [await agents("m1", 5000), await agents("m2", 5000), await agents("m1", 5001)];
  expect(await onM1.call<Refused>("share_link_revoke", { name: theirs.name })).toEqual(noGrant("m2"));
  expect((await row(theirs.name))?.revoked_ms).toBeNull();
  expect(await lines(theirs.name)).toEqual(["share_link.create"]);

  expect(await onM1.call("share_link_revoke", { name: mine.name })).toEqual({});
  expect(await all.call("share_link_revoke", { name: theirs.name })).toEqual({});
  expect(await all.call("share_link_revoke", { name: other.name })).toEqual({});
  for (const l of [mine, theirs, other]) expect(Number((await row(l.name))?.revoked_ms)).toBe(NOW);
});

test("a link on fleetd's computers is renewed and stopped by a key or a person for every machine, not by a key for one", async () => {
  // Its session is in no list, so the link is nobody's to see once a bot is limited.
  await noExtraBot(db, a);
  const l = await agents(RUNNER_ID, 6000);
  expect(await onM1.call<Refused>("share_link_renew", { name: l.name, minutes: 600 })).toEqual(noGrant(RUNNER_ID));
  expect(await onM1.call<Refused>("share_link_revoke", { name: l.name })).toEqual(noGrant(RUNNER_ID));
  expect(await row(l.name)).toEqual({ expires_ms: String(l.expiresMs), revoked_ms: null });

  expect((await all.call<Made>("share_link_renew", { name: l.name, minutes: 600 })).link.expiresAt).toBe(new Date(NOW + 600 * 60_000).toISOString());
  expect((await ada.call<Made>("share_link_renew", { name: l.name, minutes: 700 })).link.expiresAt).toBe(new Date(NOW + 700 * 60_000).toISOString());
  // A person's renew keeps the agent's computer up to the link's new end (src/share_links/kept.ts).
  expect(await db.admin`select 1 from share_link_keeps where team_id = ${a} and name = ${l.name} and until_ms = ${NOW + 700 * 60_000}`).toHaveLength(1);
  expect(await ada.call("share_link_revoke", { name: l.name })).toEqual({});
  expect(Number((await row(l.name))?.revoked_ms)).toBe(NOW);
});

test("a person opens the links of the machines their device reads, and one for every machine opens each", async () => {
  await noExtraBot(db, a);
  const [mine, theirs, hosted] = [await agents("m1", 7000), await agents("m2", 7000), await agents(RUNNER_ID, 7000)];
  const codes = async (name: string) => (await db.admin`select 1 from share_link_codes where team_id = ${a} and name = ${name}`).length;
  for (const l of [theirs, hosted]) {
    expect(await bo.call<Refused>("share_link_open", { name: l.name })).toEqual(noGrant(l.machineId, "read"));
    expect(await codes(l.name)).toBe(0);
  }
  expect((await bo.call<{ url: string }>("share_link_open", { name: mine.name })).url).toContain("/.fleetd/preview?code=");
  for (const l of [mine, theirs]) expect((await ada.call<{ url: string }>("share_link_open", { name: l.name })).url).toContain("/.fleetd/preview?code=");
  // Its session's computer isn't there in this test: the preview stopped, and that is said, not a refusal.
  expect(await ada.call<{ stopped?: boolean; restartable?: boolean }>("share_link_open", { name: hosted.name })).toEqual({ stopped: true, restartable: false });
});

test("restarting a shared preview needs operate on its machine; opening it needs read", async () => {
  await noExtraBot(db, a);
  const cy = await mcpClient([one.httpPort], "a", await personKey(db, a, "Cy", "P-cy", { role: "member", grant: "read" }));
  const [mine, theirs] = [await agents("m1", 7100, "bun dev"), await agents("m2", 7100, "bun dev")];
  for (const l of [mine, theirs]) {
    expect((await cy.call<{ url: string }>("share_link_open", { name: l.name })).url).toContain("/.fleetd/preview?code=");
    expect(await cy.call<Refused>("share_link_open", { name: l.name, restart: true })).toEqual(noGrant(l.machineId));
    expect((await ada.call<{ url: string }>("share_link_open", { name: l.name, restart: true })).url).toContain("/.fleetd/preview?code=");
  }
  expect(await bo.call<Refused>("share_link_open", { name: theirs.name, restart: true })).toEqual(noGrant("m2"));
  expect((await bo.call<{ url: string }>("share_link_open", { name: mine.name, restart: true })).url).toContain("/.fleetd/preview?code=");
});

test("the list has the links of the machines its reader reads", async () => {
  await noExtraBot(db, a);
  await agents(RUNNER_ID, 7200);
  await agents("m1", 7200);
  await agents("m2", 7200);
  const machines = async (client: Client) => [...new Set((await client.call<{ links: { machineId: string }[] }>("share_links_list")).links.map((l) => l.machineId))].sort();
  expect(await machines(onM1)).toEqual(["m1"]);
  expect(await machines(bo)).toEqual(["m1"]);
  expect(await machines(all)).toEqual([RUNNER_ID, "m1", "m2"].sort());
  expect(await machines(ada)).toEqual([RUNNER_ID, "m1", "m2"].sort());
});
