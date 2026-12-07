// The pure side of adding a project (mod.rs tests, fleetd-contracts
// projects.rs `github_repo`): GitHub's answers into an inspect, the lead's line, the best worker, events that fit.
import { expect, test } from "bun:test";
import { repoGate } from "../src/hub/projects/inspect.ts";

test("an old node is never sent repo calls", () => {
  expect(repoGate("buildbox", true, false)?.code).toBe("node_too_old");
  expect(repoGate("buildbox", false, false)?.code).toBe("machine_offline");
  expect(repoGate("buildbox", true, true)).toBeUndefined();
});
