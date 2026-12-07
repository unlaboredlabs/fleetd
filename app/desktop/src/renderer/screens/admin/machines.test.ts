import { describe, expect, it } from "vitest";
import type { MachineHost } from "../../../shared/contracts";
import { selectMachines } from "../../src/data/selectors";
import { repairOf } from "./machines";

const hosts: MachineHost[] = [
  { machineId: "devbox", source: "hub", joined: true },
  { machineId: "builder-1", host: "builder-1", source: "set_up", joined: true },
  { machineId: "mac-mini", host: "mac-mini", source: "tailnet", joined: false },
];

describe("Administration › Machines' model", () => {
  it("repairs over SSH where the hub reaches the machine, else with a line that enrolls it again", () => {
    expect(repairOf("builder-1", hosts)).toEqual({ kind: "plan", host: hosts[1] });
    expect(repairOf("devbox", hosts)).toEqual({ kind: "plan", host: hosts[0] });
    // Found on the tailnet: repaired as a machine, whatever the list said.
    expect(repairOf("mac-mini", hosts)).toEqual({ kind: "plan", host: { ...hosts[2], joined: true } });
    expect(repairOf("laptop", hosts)).toEqual({ kind: "line", machineId: "laptop", rejoin: true });
    expect(repairOf("laptop", undefined)).toEqual({ kind: "line", machineId: "laptop", rejoin: true });
    // The agents' Mac: its line, with --mac, even where the hub reaches it over SSH.
    expect(repairOf("mac-mini", hosts, true)).toEqual({ kind: "line", machineId: "mac-mini", rejoin: true, mac: true });
    expect(repairOf("mac", undefined, true)).toEqual({ kind: "line", machineId: "mac", rejoin: true, mac: true });
  });

  it("says a machine that dropped is offline since its last heartbeat, not since the list was read", () => {
    // The Nov 26 sweep: the list was read at 11:56, the machine's last heartbeat was 11:59:35, then it dropped.
    const row = { machineId: "box", name: "box", nodeVersion: "1", status: "online" as const, lastSeenAt: "2026-11-26T11:56:00.000Z" };
    const live = { machineId: "box", name: "box", running: 0, status: "offline" as const, asOf: "2026-11-26T11:59:35.000Z" };
    const [view] = selectMachines({ fresh: true, machines: { box: row }, live: { machines: { box: live } } } as never) ?? [];
    expect(view?.machine).toMatchObject({ status: "offline", lastSeenAt: "2026-11-26T11:59:35.000Z" });
  });
});
