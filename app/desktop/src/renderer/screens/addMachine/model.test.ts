import { describe, expect, it } from "vitest";
import type { MachineHost } from "../../../shared/contracts";
import { hereLine, hereOf } from "./model";

const hub: MachineHost = { machineId: "devbox", source: "hub", joined: true };

describe("Add machine's model", () => {
  const FP = "a".repeat(64);

  it("never adds a computer whose node is enrolled already", () => {
    const node = { kind: "node", machineId: "studio", hub: "http://devbox:4790" } as const;
    expect(hereOf([hub], FP, "laptop", node, new Set(["studio"]))).toEqual({ kind: "node", machineId: "studio", hub: "http://devbox:4790", ours: true });
    expect(hereLine(hereOf([hub], FP, "laptop", node, new Set(["studio"])))).toBe("This computer is already part of the workspace as studio.");
    expect(hereLine(hereOf([hub], FP, "laptop", node, new Set()))).toBe("This computer is already part of another workspace (http://devbox:4790) as studio.");
  });
});
