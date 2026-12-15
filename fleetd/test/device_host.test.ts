// The Android box's supply chain (src/node/device): the holder's side spawns nothing itself, and the box fetches its
// tools by their pins and digests.
import { expect, test } from "bun:test";
import { findings, readRepo } from "./pkg/purity.ts";

test("the holder's side imports nothing that spawns, reads files or reaches past the box's own calls", () => {
  for (const entry of ["fleetd/src/node/device/devices.ts", "fleetd/src/node/place/box_emulator.ts"]) expect(findings(entry, readRepo, { allow: ["network"] })).toEqual([]);
});
