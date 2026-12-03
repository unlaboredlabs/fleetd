// A writer spawned without `repo` in a bot whose own folder holds no repo (a folder fleetd made, its repos added
// after) works in the bot's one repo, as the lead's prompt says; of several, the lead is told to name one; a folder
// with a commit keeps its writers, and a reader reads there. Drift's lead (2026-12-03) had its writer refused at
// launch with "no branch with a commit" while the bot's one repo had commits.
import { expect, test } from "bun:test";
import { reposBlock } from "../src/hub/leads/prompt.ts";
import * as repos from "../src/hub/repos/store.ts";
import type { ProjectRef } from "../src/shared/contracts.ts";
import { ToolError } from "../src/shared/errors.ts";
import { P, tasksKit } from "./tasks-kit.ts";
import { project } from "./work-kit.ts";

const DRIFT: ProjectRef = { machineId: "lab-a", projectId: "drift" };
const API: ProjectRef = { machineId: "lab-a", projectId: "api" };

/** The kit's bot, its folder with no commit until `folder.commits`, and `drift` added as its one repo. */
function bot() {
  const k = tasksKit();
  const folder = { commits: false };
  k.ports.defaultBranch = async (_m: string, cwd: string) => (cwd !== "/home/me/shop" || folder.commits ? "main" : undefined);
  const add = (r: ProjectRef) => {
    project(k.hub, r, { workspaceRoot: `/home/me/${r.projectId}` });
    return repos.attach(k.hub.db.conn, P, r.projectId, r).repoId;
  };
  return { ...k, folder, add };
}

test("a writer with no repo in a bot whose folder has no commit starts in the bot's one repo; of several it is told to name one", async () => {
  const k = bot();
  const drift = k.add(DRIFT);
  const writer = await k.spawn("Test the drift");
  expect(writer.state).toBe("running");
  expect(k.t.get(writer.taskId)?.repoId).toBe(drift);
  expect(k.ports.launches.at(-1)?.request.projectId).toBe("drift");

  // A reader still reads in the bot's folder.
  const reader = await k.spawn("Read the notes", "read");
  expect(k.t.get(reader.taskId)?.repoId).toBeUndefined();

  k.add(API);
  const refused = await k.spawn("Add a ledger").catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ToolError);
  expect([(refused as ToolError).message, (refused as ToolError).fix]).toEqual([
    "This bot's own folder has no commit for a writer's branch, and it has 2 repos: name the one this writer works in.",
    "Call again with repo: one of drift, api.",
  ]);
  const named = await k.spawn("Add a ledger", "write", { repo: "api" });
  expect(k.ports.launches.at(-1)?.request.projectId).toBe("api");
  expect(named.state).toBe("running");
});

test("a writer with no repo in a bot whose folder has a commit works there, as before", async () => {
  const k = bot();
  k.add(DRIFT);
  k.folder.commits = true;
  const writer = await k.spawn("Tidy the folder");
  expect(writer.state).toBe("running");
  expect(k.t.get(writer.taskId)?.repoId).toBeUndefined();
  expect(k.ports.launches.at(-1)?.request.projectId).toBe(P.projectId);
});

test("the lead is told where a writer with no repo works in a bot with no repo of its own", () => {
  const one = reposBlock(P, [{ repoId: "R1", name: "drift", checkout: DRIFT, path: "/home/me/drift" }]);
  expect(one).toContain("and any other in the bot's directory, except a writer while that directory has no commit: it works in `drift`.");
  const two = reposBlock(P, [
    { repoId: "R1", name: "drift", checkout: DRIFT },
    { repoId: "R2", name: "api", checkout: API },
  ]);
  expect(two).toContain("and any other in the bot's directory, where a writer needs a commit to branch from.");
});
