import { expect, test } from "bun:test";
import { openDone, sealCall } from "../src/hub/machine_roles/device_steps.ts";
import { goneProof, hashToken, isToken } from "../src/hub/machine_roles/relay_rules.ts";


test("a relay token, what the hub keeps of it, and its gone proof", () => {
  const token = "a".repeat(64);
  expect(isToken(token)).toBe(true);
  expect(isToken("A".repeat(64))).toBe(false);
  expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
  expect(goneProof(hashToken(token))).not.toBe(hashToken(token));
});

test("a device step opens only with the screen's key, at its own count", () => {
  const key = new Uint8Array(32).fill(7);
  const sealed = sealCall(key, 3, { step: "tap", x: 1 });
  expect(sealed).toMatchObject({ step: "sealed", count: 3 });
  // The runner answers on its own way's key, so the hub's sealed call doesn't open as an answer.
  expect(openDone(key, 3, sealed)).toBeUndefined();
  expect(openDone(key, 3, { step: "done" })).toBeUndefined();
});
