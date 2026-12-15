// The New screen picker's model: which machines can host each kind, a project's browser only on its own machine, the
// machine it starts on, and each machine's slots in words, a full one offering to wait.
import { describe, expect, it } from "vitest";
import {
  adminNames,
} from "./pickScreen";

describe("why a kind can't open", () => {
  it("asks the hub's owners and admins, never members or people removed", () => {
    expect(
      adminNames([
        { name: "Ana", role: "owner" },
        { name: "Bo", role: "admin" },
        { name: "Cy", role: "member" },
        { name: "Di", role: "admin", removedAt: "2026-10-01T00:00:00.000Z" },
      ]),
    ).toEqual(["Ana", "Bo"]);
  });
});
