// The hub's rules fleetd cloud had written again, as the package exports them: each module pure, and the rules split
// out of the hub's files for it (the rest is covered where the hub uses them).
import { expect, test } from "bun:test";
import { exported, findings, line, readRepo } from "./pkg/purity.ts";

const MODULES = [
  "agents/paging",
  "agents/sort",
  "approvals/purchase_rules",
  "auth/key_rules",
  "auth/node_rules",
  "executor/activity_tracker",
  "executor/rules",
  "issues/rules",
  "ledger/rules",
  "link/duration",
  "mcp/rpc",
  "outage/rules",
  "policy/file",
  "project_lead/purchase_rules",
  "prompts/disallowed",
  "tasks/ci_rules",
  "tasks/worktree_rules",
  "train/digest_lines",
  "vault/card_rules",
  "watchdog/rules",
  "watchers/rules",
];

test("each module the cloud copied from is the package's, with no workspace behind it", () => {
  for (const m of MODULES) {
    const path = `fleetd/src/hub/${m}.ts`;
    expect(exported()).toContainEqual({ name: `./hub/${m}`, path });
    expect(findings(path, readRepo).map(line)).toEqual([]);
  }
});

