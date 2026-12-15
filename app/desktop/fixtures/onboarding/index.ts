import { PROTOCOL } from "../kit/fixture.ts";
import { defineGroup } from "../kit/group.ts";
import type { JsonObject } from "../kit/json.ts";

const healthz = (protocol = PROTOCOL): JsonObject => ({ ok: true, version: "0.5.0", protocol });

export default defineGroup({
  // The frame's banner names nodes older than the hub; it learns the hub's version from /healthz.
  extend: {
    "node-too-old": (f) => {
      f.pair = { healthz: healthz() };
    },
  },
});
