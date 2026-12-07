import { afterAll, expect, test } from "bun:test";
import { doctor } from "../src/hub/doctor/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { build } from "../src/hub/serve/index.ts";
import { events, type NewEvent } from "../src/hub/store/events.ts";
import { PROTOCOL_VERSION } from "../src/shared/contracts.ts";
import { FakeApp } from "./fake-app.ts";
import { deflateBomb, hubHome, insertKey } from "./helpers.ts";

const home = hubHome();
const { hub, tools } = build(home.dir, { host: "127.0.0.1", port: 0 });
tools.add("fleetd_status", () => ({ machines: [], projects: [], attention: [], cursor: events(hub).head() }) as never);
// setup_list runs the doctor's first pass: its probes are stand-ins, so the answer never waits on the runner's own gh.
const probes = doctor(hub);
probes.health = async () => ({ ok: true });
probes.runCmd = async () => ({ ran: false, error: "ENOENT" });
const server = serve(hub, tools, 0);
const url = `ws://127.0.0.1:${server.port}/app`;
afterAll(async () => {
  hub.shutdown.abort();
  await stop(server);
  hub.db.close();
  home.done();
});

const all = [{ role: "admin" as const, machines: "*" as const }];
const append = (machineId: string | undefined, summary: string) =>
  events(hub).append({ at: new Date().toISOString(), type: "machine.online", ...(machineId ? { machineId } : {}), summary } as NewEvent);

async function authed(key: string, features?: string[]) {
  const app = new FakeApp(url);
  await app.send({ t: "auth", key, ...(features ? { features } : {}) });
  const ready = await app.tag("ready");
  return { app, ready };
}

test("a refused key gets the refusal, then the close as unauthorized", async () => {
  const app = new FakeApp(url);
  await app.send({ t: "auth", key: `fld_${"a".repeat(52)}` });
  expect(await app.tag("error")).toMatchObject({ code: "forbidden", message: "unknown agent key" });
  expect(await app.closed).toEqual({ code: 4401, reason: "unauthorized" });
});

test("auth, ready, snapshot and calls", async () => {
  const key = insertKey(hub.db, all, "desk");
  const { app, ready } = await authed(key);
  expect(ready).toMatchObject({ protocol: PROTOCOL_VERSION, version: "0.0.0" });
  expect(ready.features).toContain("deflate");
  await app.send({ t: "snapshot" });
  expect(await app.tag("snapshot")).toMatchObject({ machines: [], projects: [], attention: [] });
  await app.send({ t: "call", id: "1", tool: "no_such_tool", input: {} });
  expect(await app.tag("error")).toMatchObject({ id: "1", code: "not_found", message: "No tool no_such_tool." });
  await app.send({ t: "call", id: "2", tool: "fleetd_status", input: {} });
  expect(await app.tag("result")).toMatchObject({ id: "2", output: { machines: [] } });
  app.close();
});

test("events stream from the cursor, then as they happen, only for machines the key reads", async () => {
  const before = append("devbox", "before");
  append("secret-box", "not for this key");
  const key = insertKey(hub.db, [{ role: "read", machines: ["devbox"] }], "reader");
  const { app } = await authed(key);
  await app.send({ t: "events", cursor: before.seq - 1 });
  expect(await app.tag("event")).toMatchObject({ seq: before.seq, summary: "before", machineId: "devbox" });
  const hubWide = append(undefined, "the workspace's own");
  append("secret-box", "still not");
  const after = append("devbox", "after");
  expect(await app.tag("event")).toMatchObject({ seq: hubWide.seq });
  expect(await app.tag("event")).toMatchObject({ seq: after.seq, summary: "after" });
  expect(app.frames.filter((f) => f.t === "event").map((f) => f.summary)).toEqual(["before", "the workspace's own", "after"]);
  // A new `events` replaces the stream.
  await app.send({ t: "events", cursor: after.seq });
  const last = append("devbox", "last");
  expect(await app.tag("event")).toMatchObject({ seq: last.seq });
  app.close();
});

test("a compressed frame that inflates past the cap, or isn't DEFLATE, closes the connection as bad data", async () => {
  const key = insertKey(hub.db, all, "zip-bad");
  for (const frame of [await deflateBomb(65), new Uint8Array(16).fill(0xff)]) {
    const { app } = await authed(key, ["deflate"]);
    app.ws.send(frame);
    expect(await app.closed).toEqual({ code: 1007, reason: "a compressed frame does not inflate" });
  }
});

test("a key revoked on this workspace closes its connections as unauthorized", async () => {
  const key = insertKey(hub.db, all, "lost");
  const { app } = await authed(key);
  hub.db.conn.query("UPDATE agent_keys SET revoked_ms = 1 WHERE name = 'lost'").run();
  hub.auth.revokedSome();
  expect(await app.tag("error")).toMatchObject({ code: "forbidden" });
  expect(await app.closed).toEqual({ code: 4401, reason: "unauthorized" });
});

test("each frame runs on the key as it is now: a person lowered to member loses admin on their open connection", async () => {
  const key = insertKey(hub.db, all, "demoted");
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_demotedd', 'Dem', 'owner', 5)");
  hub.db.conn.run("UPDATE agent_keys SET kind = 'human', person_id = 'p_demotedd' WHERE name = 'demoted'");
  const { app } = await authed(key);
  // setup_list wants admin: an admin's call passes the role and is answered.
  await app.send({ t: "call", id: "a1", tool: "setup_list", input: {} });
  expect(await app.next((f) => f.id === "a1")).toMatchObject({ t: "result" });
  hub.db.conn.run("UPDATE people SET role = 'member' WHERE person_id = 'p_demotedd'");
  await app.send({ t: "call", id: "a2", tool: "setup_list", input: {} });
  expect(await app.next((f) => f.id === "a2")).toMatchObject({ t: "error", code: "forbidden" });
  app.close();
});

