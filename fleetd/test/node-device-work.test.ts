// node/device/work.ts: what a screen hosted for another machine runs, and its folder (crates/fleetd/src/node/device/
// remote_tests.rs, the screen's node's half, ported). A shell script stands in for agent-device.
import { afterEach, expect, test } from "bun:test";
import { openCall, openDone, sealCall, sealDone } from "../src/node/device/work.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

test("a step opens only with its session's key, under its own count and way", () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const call = sealCall(key, 3, { step: "run", args: ["home"] });
  expect(JSON.stringify(call)).not.toContain("home");
  if (call.step !== "sealed") throw new Error("sealed");
  expect(openCall(key, 3, call.dataB64)).toEqual({ step: "run", args: ["home"] });
  expect(openCall(key, 4, call.dataB64)).toBeUndefined();
  expect(openCall(crypto.getRandomValues(new Uint8Array(32)), 3, call.dataB64)).toBeUndefined();
  // Sealed inside a seal is no step; an answer isn't a call.
  const nested = sealCall(key, 5, call);
  if (nested.step !== "sealed") throw new Error("sealed");
  expect(openCall(key, 5, nested.dataB64)).toBeUndefined();
  const done = sealDone(key, 3, { step: "put", bytes: 9 });
  expect(openDone(key, 3, done)).toEqual({ step: "put", bytes: 9 });
  if (done.step !== "sealed") throw new Error("sealed");
  expect(openCall(key, 3, done.dataB64)).toBeUndefined();
});
