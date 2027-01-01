import { afterAll, expect, test } from "bun:test";
import { doctor } from "../src/hub/doctor/index.ts";
import { serve, stop } from "../src/hub/http/index.ts";
import { build } from "../src/hub/serve/index.ts";
import { events, type NewEvent } from "../src/hub/store/events.ts";
import { write } from "../src/hub/time/store.ts";
import { PROTOCOL_VERSION } from "../src/shared/contracts.ts";
import { FakeApp } from "../fakes/app.ts";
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

test("ready names the member a device's key belongs to, and nobody for an agent key", async () => {
  const { key, info } = hub.auth.keys.createKeyFor("Ada's laptop", all, "human", undefined);
  const device = await authed(key);
  expect(info.person?.personId).toBeString();
  expect(device.ready.me).toBe(info.person!.personId);
  device.app.close();
  const agent = await authed(insertKey(hub.db, all, "no member"));
  expect(agent.ready.me).toBeUndefined();
  agent.app.close();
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

test("an app from before a review's time was split reads it whole, with the same sums and the same steps", async () => {
  const MIN = 60_000;
  const start = hub.clock.now() - 100 * MIN;
  hub.db.transaction((c) => {
    let at = start;
    for (const [kind, minutes] of [["change.review", 5], ["change.reviewing", 9], ["change.fixing", 30], ["change.reviewing", 6], ["change.ci", 12]] as const) {
      const endMs = at + minutes * MIN;
      write(c, { src: "h", srcKey: `change/X1/${at}`, lane: "change:X1", ids: { machineId: "devbox" }, kind, status: "ok", startMs: at, endMs });
      at = endMs;
    }
  });
  const read = async (name: string, features: string[]) => {
    const { app } = await authed(insertKey(hub.db, all, name), features);
    const scope = { kind: "machine", machineId: "devbox" };
    const since = new Date(start).toISOString();
    const call = async (id: string, tool: string, input: unknown) => {
      await app.send({ t: "call", id, tool, input });
      return (await app.next((f) => f.id === id, 8000)).output as never;
    };
    const total = await call("b", "time_breakdown", { scope, since, compare: { since, until: new Date(start + 50 * MIN).toISOString() } }) as
      { byCategory: { cat: string; ms: number; kinds: { kind: string; ms: number; n: number }[] }[]; compare: { byCategory: { kinds: { kind: string; ms: number }[] }[] } };
    const steps = await call("s", "time_spans", { scope, since, kinds: ["change.review"], limit: 50 }) as { spans: { kind: string }[] };
    app.close();
    const pipeline = total.byCategory.find((x) => x.cat === "pipeline")!;
    const minutes = (kinds: { kind: string; ms: number }[]) => Object.fromEntries(kinds.map((k) => [k.kind, k.ms / MIN]));
    return { minutes: pipeline.ms / MIN, kinds: minutes(pipeline.kinds), before: minutes(total.compare.byCategory.flatMap((x) => x.kinds)), steps: steps.spans.map((x) => x.kind) };
  };
  expect(await read("old-app", ["deflate"])).toEqual({
    minutes: 62, kinds: { "change.review": 50, "change.ci": 12 }, before: { "change.review": 50 }, steps: Array(4).fill("change.review"),
  });
  const split = { "change.review": 5, "change.reviewing": 15, "change.fixing": 30 };
  expect(await read("new-app", ["deflate", "review_split"])).toEqual({
    minutes: 62, kinds: { ...split, "change.ci": 12 }, before: split, steps: ["change.review"],
  });
}, 20_000);

test("an app without held_time folds change.held into change.queue, while an app with held_time keeps them apart", async () => {
  const MIN = 60_000;
  const start = hub.clock.now() - 100 * MIN;
  hub.db.transaction((c) => {
    let at = start;
    for (const [kind, minutes] of [["change.queue", 10], ["change.held", 35], ["change.ci", 12]] as const) {
      const endMs = at + minutes * MIN;
      write(c, { src: "h", srcKey: `change/H1/${at}`, lane: "change:H1", ids: { machineId: "devbox-held" }, kind, status: "ok", startMs: at, endMs });
      at = endMs;
    }
  });
  const read = async (name: string, features: string[]) => {
    const { app } = await authed(insertKey(hub.db, all, name), features);
    const scope = { kind: "machine", machineId: "devbox-held" };
    const since = new Date(start).toISOString();
    const call = async (id: string, tool: string, input: unknown) => {
      await app.send({ t: "call", id, tool, input });
      return (await app.next((f) => f.id === id)).output as never;
    };
    const total = await call("b", "time_breakdown", { scope, since, compare: { since, until: new Date(start + 45 * MIN).toISOString() } }) as
      { byCategory: { cat: string; ms: number; kinds: { kind: string; ms: number; n: number }[] }[]; compare: { byCategory: { kinds: { kind: string; ms: number }[] }[] } };
    const steps = await call("s", "time_spans", { scope, since, kinds: ["change.queue"], limit: 50 }) as { spans: { kind: string }[] };
    app.close();
    const pipeline = total.byCategory.find((x) => x.cat === "pipeline")!;
    const minutes = (kinds: { kind: string; ms: number }[]) => Object.fromEntries(kinds.map((k) => [k.kind, k.ms / MIN]));
    return { minutes: pipeline.ms / MIN, kinds: minutes(pipeline.kinds), before: minutes(total.compare.byCategory.flatMap((x) => x.kinds)), steps: steps.spans.map((x) => x.kind) };
  };
  expect(await read("pre-held-app", ["deflate", "review_split"])).toEqual({
    minutes: 57, kinds: { "change.queue": 45, "change.ci": 12 }, before: { "change.queue": 45 }, steps: ["change.queue", "change.queue"],
  });
  expect(await read("held-app", ["deflate", "review_split", "held_time"])).toEqual({
    minutes: 57, kinds: { "change.queue": 10, "change.held": 35, "change.ci": 12 }, before: { "change.queue": 10, "change.held": 35 }, steps: ["change.queue"],
  });
});

test("a key revoked on this workspace closes its connections as unauthorized", async () => {
  const key = insertKey(hub.db, all, "lost");
  const { app } = await authed(key);
  hub.db.conn.query("UPDATE agent_keys SET revoked_ms = 1 WHERE name = 'lost'").run();
  hub.auth.revokedSome();
  expect(await app.tag("error")).toMatchObject({ code: "forbidden" });
  expect(await app.closed).toEqual({ code: 4401, reason: "unauthorized" });
});

test("a removed person's devices read that they are no longer in the workspace and whom to ask, on the open link and on the next", async () => {
  const key = insertKey(hub.db, all, "carols");
  hub.db.conn.run("INSERT INTO people (person_id, name, role, created_ms) VALUES ('p_carolllll', 'Carol', 'member', 5)");
  hub.db.conn.run("UPDATE agent_keys SET kind = 'human', person_id = 'p_carolllll' WHERE name = 'carols'");
  const { app } = await authed(key);
  hub.db.conn.run("UPDATE agent_keys SET revoked_ms = 1 WHERE name = 'carols'");
  hub.db.conn.run("UPDATE people SET removed_ms = 1 WHERE person_id = 'p_carolllll'");
  hub.auth.revokedSome();
  const said = { code: "forbidden", message: "You're no longer in this workspace.", fix: "Ask its owner if that's a mistake." };
  const closed = { code: 4401, reason: "You're no longer in this workspace." };
  expect(await app.tag("error")).toMatchObject(said);
  expect(await app.closed).toEqual(closed);
  const again = new FakeApp(url);
  await again.send({ t: "auth", key });
  expect(await again.tag("error")).toMatchObject(said);
  expect(await again.closed).toEqual(closed);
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

