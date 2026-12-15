// The workspace's audit log (hub/audit): each kind lands with who did it, members and agent keys can't read it, the
// CLI's CSV is the app's for the same rows, and a page stays quick over a year of rows.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "../src/hub/audit/loops.ts";
import { people } from "../src/hub/people/store.ts";
import { store } from "../src/hub/store/hub_store.ts";
import type { AuditListOutput, ProjectSummary } from "../src/shared/contracts.ts";
import { refusal, testHub } from "./people-kit.ts";

const URL_ = "http://devbox.example.ts.net:4790";
const BOT = { machineId: "lab-a", projectId: "p1" };

function rig() {
  // A home of its own: Updates' settings are a file in it, never in the tree the tests run from.
  const t = testHub({ url: URL_, home: mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "audit-")) });
  store(t.hub).projectsUpsertMany(BOT.machineId, [
    { ...BOT, title: "Shop", workspaceRoot: "/srv/shop", lastActivityAt: new Date(t.clock.ms).toISOString(), threads: { failed: 0, idle: 0, running: 0, waiting: 0 } } as unknown as ProjectSummary,
  ]);
  start(t.hub);
  const ownerId = people(t.hub).list(false)[0]!.personId;
  const owner = t.device(undefined, ownerId, "desk");
  const list = (input: Record<string, unknown> = {}) => t.call<AuditListOutput>(owner, "audit_list", input);
  return { ...t, ownerId, owner, list };
}

test("only an owner's or admin's own device reads the log: members and agent keys are refused", async () => {
  const k = rig();
  const bob = people(k.hub).create("Bob", "member");
  const member = k.device([{ role: "operate", machines: "*" }], bob.personId, "Bob's laptop");
  expect((await refusal(k.call(member, "audit_list"))).code).toBe("forbidden");
  expect((await refusal(k.call(k.agent(), "audit_list"))).code).toBe("forbidden");
  const admin = people(k.hub).create("Ann", "admin");
  expect((await k.call<AuditListOutput>(k.device(undefined, admin.personId, "Ann's laptop"), "audit_list")).events).toEqual([]);
});

