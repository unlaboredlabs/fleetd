// `fleetd machine add` refuses a machine this build doesn't run on, and names every machine fleetd has a build for.
import { expect, test } from "bun:test";
import { type Facts, type MachineAddInput, planMachineAdd } from "../../src/cli/setup/machine_plan.ts";
import { MACHINE_ADD_USAGE } from "../../src/cli/usages.ts";

test("fleetd runs on Linux and macOS, each on x64 and arm64: the refusal and the help say so", () => {
  const plan = () => planMachineAdd({ platform: "linux", arch: "arm64" } as Facts, { binaryTarget: ["linux", "x64"] } as unknown as MachineAddInput);
  expect(plan).toThrow("the machine is linux-arm64 and this fleetd is a linux-x64 build: fleetd has builds for Linux and macOS, each on x64 and arm64");
  expect(MACHINE_ADD_USAGE).toContain("Linux and macOS, x64 or arm64");
});
