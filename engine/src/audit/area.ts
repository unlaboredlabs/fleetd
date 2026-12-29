// The workspace's audit log: who did what, when, on which bot or item (./record.ts writes a line, in the writer's
// own transaction; ./prune.ts keeps a year). The hub's audit_log; a plug may write kinds of its own beside the hub's
// with the same `audit`.
import type { Area } from "../area.ts";
import { observer } from "./calls.ts";
import { PRUNE_JOB, runPrune } from "./prune.ts";
import { auditList } from "./tools.ts";
import { each, everyBot } from "../seeing.ts";

export const area: Area = {
  name: "audit",
  // Every audited tool call's line, as it went through or was refused (./calls.ts).
  observe: observer,
  tools: { audit_list: auditList },
  jobs: each(everyBot("lines past a year go, whichever bot they are about"), { [PRUNE_JOB]: (run) => runPrune(run) }),
  // The hub's sweep of rows past a year.
  loops: ["audit"],
};
