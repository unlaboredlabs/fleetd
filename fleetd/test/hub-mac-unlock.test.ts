import { afterEach, expect, test } from "bun:test";
import { store } from "../src/hub/store/hub_store.ts";
import { publicKeyOf, seal } from "../src/shared/sealed_box.ts";
import type { MacUnlockInput } from "../src/shared/contracts.ts";
import { addMachine, caller, testHub } from "./screens_helpers.ts";

let context: ReturnType<typeof testHub>;
afterEach(() => context?.done());

const human = caller("admin", { kind: "human" });
const input = { machineId: "mac", peerId: "devbox" };
const address = { host: "192.168.10.2", user: "user", hostKey: "AAAAC3NzaC1lZDI1NTE5AAAAI" + "a".repeat(43) };
const key = Buffer.from(publicKeyOf(crypto.getRandomValues(new Uint8Array(32)))).toString("base64");

function setup(addresses = [address]) {
  context = testHub();
  const { hub, tools, link } = context;
  const frames: unknown[] = [];
  for (const id of ["devbox", "mac"]) {
    addMachine(hub, id, { agentsMac: id === "mac" });
    hub.db.conn.query("INSERT INTO node_keys (machine_id, pub_key) VALUES (?, ?)").run(id, `${id}-key`);
    link.link(id, ["mac_unlock"]);
  }
  link.answer = async (id, frame) => {
    frames.push({ id, frame });
    if (frame.t !== "node_action") throw new Error("unexpected frame");
    const { act, address: target } = frame.unlock as { act: string; address?: typeof address };
    const reply = act === "address" ? { state: "address", addresses } : target && target.host !== address.host ? { state: "unreachable" } : act === "pair" ? { state: "paired" } : act === "begin" ? { state: "locked", key } : { state: "accepted" };
    return { ok: true, message: JSON.stringify(reply) };
  };
  const call = (action: Partial<MacUnlockInput>, who = human) => tools.call(hub, who, "mac_unlock", { ...input, ...action });
  const offline = () => store(hub).machineSetStatus("mac", "offline", new Date(5000).toISOString());
  return { hub, call, frames, offline, link };
}

test("if only the second Mac interface is on the peer's LAN, only that verified address is kept for unlock", async () => {
  const first = { ...address, host: "10.0.0.2" };
  const { call, frames, offline } = setup([first, address]);
  expect(await call({ act: "pair" })).toEqual({ output: { state: "paired", peerId: "devbox" } });
  expect(frames[1]).toMatchObject({ frame: { unlock: { act: "pair", address: first } } });
  expect(frames[2]).toMatchObject({ frame: { unlock: { act: "pair", address } } });
  offline();
  expect(await call({ act: "begin" })).toEqual({ output: { state: "locked", peerId: "devbox", key } });
  expect(frames[3]).toMatchObject({ frame: { unlock: { act: "begin", address } } });
});

test("only human workspace admins can pair an enrolled peer; missing, offline and replaced nodes fail closed", async () => {
  const { call, hub, frames, offline, link } = setup();
  for (const who of [caller("admin"), caller("operate", { kind: "human" }), caller("admin", { kind: "human", machines: ["mac"] })]) {
    expect(await call({ act: "pair" }, who)).toHaveProperty("error");
  }
  expect(await call({ act: "pair", peerId: "elsewhere" })).toEqual({ output: { state: "unreachable" } });
  expect(frames).toHaveLength(0);
  expect(await call({ act: "pair" })).toEqual({ output: { state: "paired", peerId: "devbox" } });
  expect(await call({ act: "begin" })).toEqual({ output: { state: "unverified" } });
  offline();
  link.unlink("devbox");
  expect(await call({ act: "begin" })).toEqual({ output: { state: "unreachable" } });
  link.link("devbox", ["mac_unlock"]);
  hub.db.conn.query("UPDATE node_keys SET pub_key = 'another' WHERE machine_id = 'devbox'").run();
  expect(await call({ act: "begin" })).toEqual({ output: { state: "unverified" } });
  expect(frames).toHaveLength(2);
});

test("only the peer receives ciphertext; no password or sealed submission in events or the workspace database", async () => {
  const { call, hub, frames, offline } = setup();
  await call({ act: "pair" });
  offline();
  expect(await call({ act: "begin" })).toEqual({ output: { state: "locked", peerId: "devbox", key } });
  const value = "synthetic-password-never-record";
  const sealed = Buffer.from(seal(Buffer.from(key, "base64"), Buffer.from(value))).toString("base64");
  expect(await call({ act: "answer", key, sealed })).toEqual({ output: { state: "accepted", peerId: "devbox" } });
  expect(frames.at(-1)).toMatchObject({ id: "devbox", frame: { unlock: { sealed } } });
  expect(JSON.stringify(frames)).not.toContain(value);
  expect(await call({ act: "status" })).toEqual({ output: { state: "accepted", peerId: "devbox" } });
  const database = hub.db.conn.serialize();
  for (const forbidden of [value, key, sealed]) {
    expect(database.includes(Buffer.from(forbidden))).toBe(false);
    expect(JSON.stringify(context.events.appended)).not.toContain(forbidden);
  }
  store(hub).machineRemove("devbox");
  expect(await call({ act: "status" })).toEqual({ output: { state: "unpaired" } });
});
