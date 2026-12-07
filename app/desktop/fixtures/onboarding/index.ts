
import { Fixture, HUB, PROTOCOL } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";

const healthz = (protocol = PROTOCOL): JsonObject => ({ ok: true, version: "0.5.0", protocol });
const refuse = (status: number, code: string, message: string, fix: string): JsonObject => ({ status, body: { code, message, fix } });
const NEW_CODE = "Run `fleetd pair` on the workspace for a new code.";

const unpaired = (name: string, note: string, pair?: JsonObject, stateNote?: string): Fixture => {
  const f = new Fixture(`onboarding-${name}`, note);
  f.state = stateNote === undefined ? { phase: "unpaired" } : { phase: "unpaired", note: stateNote };
  f.pair = pair;
  return f;
};

export default defineGroup({
  // The frame's banner names nodes older than the hub; it learns the hub's version from /healthz.
  extend: {
    "node-too-old": (f) => {
      f.pair = { healthz: healthz() };
    },
  },
  fixtures: () => [
    unpaired("code-refused", "First launch, no workspace on this computer; a workspace elsewhere refuses the typed code.", {
      redeem: refuse(401, "pair_code_invalid", "That pairing code is unknown or was already used.", NEW_CODE),
    }),
    (() => {
      const f = new Fixture("onboarding-app-too-old", "A workspace on a newer protocol than this app.");
      f.state = { phase: "live", hub: HUB, protocol: PROTOCOL + 1 };
      return f;
    })(),
    (() => {
      const f = new Fixture("onboarding-hub-too-old", "A workspace on an older protocol than this app.");
      f.state = { phase: "live", hub: HUB, protocol: PROTOCOL - 1 };
      return f;
    })(),
  ],
});
