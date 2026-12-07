import { describe, expect, it } from "vitest";
import type { MachineHost } from "../../../shared/contracts";
import { hereLine, hereOf } from "./model";

const hub: MachineHost = { machineId: "devbox", source: "hub", joined: true };
const builder: MachineHost = { machineId: "builder-1", host: "builder-1", source: "ssh_config", joined: false };

describe("Add machine's model", () => {
  const FP = "a".repeat(64);

  it("takes the hub's own path only on the computer whose fingerprint the hub gives", () => {
    // Added with --machine-id devbox, renamed since, or its hub's data in a folder of its own: the same computer.
    for (const kind of ["hub", "node", "none"] as const) {
      const here = kind === "node" ? { kind, machineId: "devbox", hub: "http://devbox:4790", fingerprint: FP } : { kind, fingerprint: FP };
      expect(hereOf([hub, builder], FP, "studio-2", here, new Set())).toEqual({ kind: "hub", machineId: "devbox", joined: true });
    }
    // A hub on another computer, or a hub that doesn't say: this app's hub can't add it.
    for (const fp of ["b".repeat(64), undefined]) {
      const here = hereOf([hub, builder], fp, "studio-2", { kind: "hub", fingerprint: FP }, new Set());
      expect(here).toEqual({ kind: "other-hub" });
      expect(hereLine(here)).toBe("This computer runs a different workspace, so it can't be one of this workspace's machines.");
    }
    // A computer whose OS gives no id is never taken for the hub's.
    expect(hereOf([hub], undefined, "devbox", { kind: "none" }, new Set())?.kind).toBe("app");
  });

  it("never adds a computer whose node is enrolled already", () => {
    const node = { kind: "node", machineId: "studio", hub: "http://devbox:4790" } as const;
    expect(hereOf([hub], FP, "laptop", node, new Set(["studio"]))).toEqual({ kind: "node", machineId: "studio", hub: "http://devbox:4790", ours: true });
    expect(hereLine(hereOf([hub], FP, "laptop", node, new Set(["studio"])))).toBe("This computer is already part of the workspace as studio.");
    expect(hereLine(hereOf([hub], FP, "laptop", node, new Set()))).toBe("This computer is already part of another workspace (http://devbox:4790) as studio.");
  });
});
