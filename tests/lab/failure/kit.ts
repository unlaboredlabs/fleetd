// Shared pieces of the runner fixture recorder (recordFixtures.ts). Never used in CI.
import path from "node:path";
import { type ProcInfo, REPO, stillRuns } from "../harness.ts";

export const FIXTURES = path.join(REPO, "fleetd/test/fixtures/runner");

/** Kills recorded processes that still run (same pid and start time), so a failed check leaves nothing behind. */
export const killSurvivors = (procs: ReadonlyArray<ProcInfo>) => {
  const live = procs.filter(stillRuns);
  for (const p of live) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      // Gone between the check and the kill.
    }
  }
  return live;
};
