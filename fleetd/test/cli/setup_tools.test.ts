// What `fleetd init` says about the programs fleetd runs besides claude and gh: git, and on Linux xz and ip, which a
// minimal server image lacks, and Node.js 20 for agents' browsers (Ubuntu 24.04's is 18).
import { expect, test } from "bun:test";
import { Checklist } from "../../src/cli/setup/checklist.ts";
import { NODE_FLOOR, toolsCheck } from "../../src/cli/setup/hub_wizard.ts";

const quiet = () => {
  const list = new Checklist();
  list.rich = false;
  return list;
};

test("everything there, and a current Node.js: nothing to say", () => {
  const list = quiet();
  toolsCheck(list, () => true, () => 24);
  expect(list.items).toEqual([]);
});

test("a minimal server: git fails, the rest warn with their install lines", () => {
  const list = quiet();
  toolsCheck(list, () => false, () => undefined);
  const byTitle = Object.fromEntries(list.items.map((i) => [i.title, i]));
  expect(byTitle.git?.state).toBe("failed");
  expect(byTitle.node?.state).toBe("warn");
  expect(byTitle.node?.detail).toContain(`Node.js ${NODE_FLOOR} or newer`);
  if (process.platform === "linux") {
    expect(byTitle.tools?.state).toBe("warn");
    expect(byTitle.tools?.detail).toContain("xz (the node unpacks its tools with it) and ip");
  }
});

test("Node.js 18 is too old for agents' browsers", () => {
  const list = quiet();
  toolsCheck(list, () => true, () => 18);
  expect(list.items.map((i) => [i.title, i.state])).toEqual([["node", "warn"]]);
  expect(list.items[0]!.detail).toContain("Node.js 18 is too old");
});
